import { Request, Response } from 'express';
import prisma from '../lib/prisma';
import {
  calculateCancellationRefund,
  calculateEntityQuote,
  calculatePayableBreakdown,
  EntityKind,
  PARTNER_COMMISSION_PERCENT,
} from '../services/pricing.service';
import { roundCurrency } from '../utils/money';
import { sendSafeError } from '../utils/prismaErrors';

/**
 * Helper: Attach resolved PartnerService metadata cleanly to booking records that reference `serviceId`.
 */
async function attachServiceMetadata<T extends { serviceId?: string | null; venue?: any }>(rows: T[]) {
  const serviceIds = Array.from(new Set(rows.map((r) => r.serviceId).filter(Boolean) as string[]));
  const serviceMap = new Map<string, any>();
  if (serviceIds.length > 0) {
    const services = await prisma.partnerService.findMany({
      where: { id: { in: serviceIds } },
      select: {
        id: true,
        name: true,
        city: true,
        location: true,
        category: true,
        subCategory: true,
        images: true,
        cancellationPolicy: true,
        pricing: true,
        pricingUnit: true,
      },
    });
    services.forEach((s) => serviceMap.set(s.id, s));
  }

  return rows.map((row: any) => {
    const svc = row.serviceId ? serviceMap.get(row.serviceId) : null;
    const displayName = row.venue?.name || svc?.name || 'Celebration Service';
    const displayCity = row.venue?.city || svc?.city || '';
    return {
      ...row,
      service: svc || null,
      serviceName: displayName,
      listing: row.listing || { name: displayName, city: displayCity },
      cancellationPolicy: svc?.cancellationPolicy || row.cancellationPolicy || 'FLEXIBLE',
    };
  });
}

export const createBooking = async (req: Request, res: Response) => {
  try {
    const {
      venueId,
      partnerId,
      date,
      referralCode,
      guestsCount,
      guestCount,
      platesCount,
      quantity,
      menuType,
      selectedAddOns,
    } = req.body;

    if (!venueId || !date) {
      return res.status(400).json({ success: false, error: 'Venue/Service and event date are required' });
    }

    const bookingDateObj = new Date(date);
    if (isNaN(bookingDateObj.getTime())) {
      return res.status(400).json({ success: false, error: 'Invalid event date provided' });
    }

    const userId = req.user!.id;
    const cleanDateStr = bookingDateObj.toISOString().split('T')[0];

    // 1. Resolve entity across Venue, PartnerService, and CustomSectionItem
    const [venue, pService, sectionItem] = await Promise.all([
      prisma.venue.findUnique({ where: { id: String(venueId) } }).catch(() => null),
      prisma.partnerService.findUnique({ where: { id: String(venueId) } }).catch(() => null),
      prisma.customSectionItem.findUnique({ where: { id: String(venueId) } }).catch(() => null),
    ]);

    const entity = venue || pService || sectionItem;
    if (!entity) {
      return res.status(404).json({ success: false, error: 'Requested venue or celebration service was not found.' });
    }

    if (pService && (pService.availability === 'UNAVAILABLE' || pService.isActive === false)) {
      return res.status(400).json({
        success: false,
        error: `"${pService.name}" is currently marked as unavailable by the partner. Please select another date or service.`,
      });
    }

    if (pService && Array.isArray(pService.blackoutDates) && pService.blackoutDates.includes(cleanDateStr)) {
      return res.status(400).json({
        success: false,
        error: `The celebration date ${cleanDateStr} is unavailable on this partner's calendar.`,
      });
    }
    if (sectionItem && Array.isArray(sectionItem.blackoutDates) && sectionItem.blackoutDates.includes(cleanDateStr)) {
      return res.status(400).json({
        success: false,
        error: `The celebration date ${cleanDateStr} is blocked or fully booked.`,
      });
    }

    const entityKind: EntityKind = venue ? 'VENUE' : pService ? 'PARTNER_SERVICE' : 'CUSTOM_SECTION_ITEM';
    const resolvedPartnerId = (venue?.partnerId || pService?.partnerId || sectionItem?.partnerId || partnerId || '').trim();
    if (!resolvedPartnerId && entityKind !== 'CUSTOM_SECTION_ITEM') {
      return res.status(400).json({ success: false, error: 'Could not resolve the service partner.' });
    }

    // 2. Server-authoritative Quote Calculation (zero trust in client totals)
    const quoteResult = calculateEntityQuote(entity, entityKind, {
      bookingOption: req.body.bookingOption,
      bookingDays: req.body.bookingDays,
      guestsCount,
      guestCount,
      quantity,
      platesCount,
      vegPlatesCount: req.body.vegPlatesCount,
      nonVegPlatesCount: req.body.nonVegPlatesCount,
      menuType,
      celebrationType: req.body.celebrationType,
      selectedPackageId: req.body.selectedPackageId,
      selectedPackageName: req.body.selectedPackageName,
      selectedAddOns,
      paymentMode: req.body.paymentMode,
    });

    if (quoteResult.error || !quoteResult.quote) {
      return res.status(400).json({ success: false, error: quoteResult.error || 'Invalid booking configuration.' });
    }
    const quote = quoteResult.quote;

    // 3. Referral code validation
    let referralDiscount = 0;
    let validatedReferralCode: string | null = null;
    let referrerPartner: { id: string } | null = null;

    if (referralCode && typeof referralCode === 'string' && referralCode.trim().length > 0) {
      const cleanCode = referralCode.trim().toUpperCase();
      referrerPartner = await prisma.partner.findFirst({
        where: { OR: [{ referralCode: cleanCode }, { hlpId: cleanCode }] },
        select: { id: true },
      });
      const referrerUser = !referrerPartner
        ? await prisma.user.findFirst({ where: { referralCode: cleanCode }, select: { id: true } })
        : null;

      if (referrerPartner || referrerUser || cleanCode.startsWith('LOKAM')) {
        validatedReferralCode = cleanCode;
        referralDiscount = Math.min(100, Math.round(quote.serviceBaseAmount * 0.5));
      }
    }

    const requestedWallet =
      req.body.walletAmount !== undefined || req.body.walletDiscount !== undefined || req.body.walletDeducted !== undefined
        ? Math.max(0, Number(req.body.walletAmount || req.body.walletDiscount || req.body.walletDeducted || 0))
        : req.body.useWallet
          ? Number.MAX_SAFE_INTEGER
          : 0;

    // 4. Atomic Transaction: Multi-day conflict check + Wallet check + Booking creation
    const startOfSpan = new Date(bookingDateObj);
    startOfSpan.setHours(0, 0, 0, 0);
    const endOfSpan = new Date(bookingDateObj);
    endOfSpan.setDate(endOfSpan.getDate() + Math.max(0, quote.resolvedDays - 1));
    endOfSpan.setHours(23, 59, 59, 999);

    const txResult = await prisma.$transaction(async (tx) => {
      const conflictScope: any[] = [];
      if (venue) conflictScope.push({ venueId: venue.id });
      if (pService) conflictScope.push({ serviceId: pService.id });
      if (conflictScope.length > 0) {
        const now = new Date();
        const existingConflict = await tx.booking.findFirst({
          where: {
            OR: conflictScope,
            date: { gte: startOfSpan, lte: endOfSpan },
            AND: [
              {
                OR: [
                  { status: { in: ['CONFIRMED', 'CHECKED_IN'] } },
                  { status: 'PENDING', lockedUntil: { gt: now } },
                ],
              },
            ],
          },
        });
        if (existingConflict) {
          return { conflict: true as const };
        }
      }

      let eligibleWallet = 0;
      if (requestedWallet > 0 && userId) {
        const userRec = await tx.user.findUnique({ where: { id: userId }, select: { walletBalance: true } });
        eligibleWallet = Math.min(requestedWallet, Math.max(0, userRec?.walletBalance || 0));
      }

      const breakdown = calculatePayableBreakdown({
        serviceBaseAmount: quote.serviceBaseAmount,
        discountAmount: referralDiscount,
        walletDeducted: eligibleWallet,
        paymentMode: req.body.paymentMode,
      });

      // Only deduct wallet immediately if wallet covers 100% of payableNow; otherwise atomic deduction happens inside verifyPayment
      const paymentConfirmed = breakdown.payableNow === 0;
      if (paymentConfirmed && breakdown.walletDeducted > 0) {
        const walletDebit = await tx.user.updateMany({
          where: { id: userId, walletBalance: { gte: breakdown.walletDeducted } },
          data: { walletBalance: { decrement: breakdown.walletDeducted } },
        });
        if (walletDebit.count === 0) {
          return { walletInsufficient: true as const };
        }
        const freshUser = await tx.user.findUnique({ where: { id: userId }, select: { walletBalance: true } });
        await tx.walletTransaction.create({
          data: {
            userId,
            type: 'DEBIT',
            amount: breakdown.walletDeducted,
            balanceAfter: freshUser?.walletBalance ?? null,
            reason: `100% Wallet payment for ${venue?.name || pService?.name || 'Celebration'}`,
          },
        }).catch(() => { });
      }

      const dateObj = new Date();
      const dateStr = dateObj.toISOString().split('T')[0].replace(/-/g, '');
      const timeStr = dateObj.toTimeString().split(' ')[0].replace(/:/g, '');
      const ticketId = `hlc${dateStr}${timeStr}${Math.floor(10 + Math.random() * 90)}`;
      const checkInOtp = Math.floor(1000 + Math.random() * 9000).toString();
      const completionOtp = Math.floor(1000 + Math.random() * 9000).toString();

      const created = await tx.booking.create({
        data: {
          userId,
          venueId: venue ? venue.id : null,
          serviceId: pService ? pService.id : null,
          partnerId: resolvedPartnerId,
          date: bookingDateObj,
          baseAmount: breakdown.serviceBaseAmount,
          platformFee: breakdown.platformFee,
          taxAmount: breakdown.gatewayFeeWithGst,
          discountAmount: breakdown.discountAmount,
          walletDeducted: breakdown.walletDeducted,
          fullAmount: breakdown.fullEventPayable,
          totalAmount: breakdown.payableNow,
          paymentMode: breakdown.paymentMode,
          bookingOption: quote.bookingOption,
          hallIncluded: quote.hallIncluded,
          balanceDue: breakdown.balanceDue,
          notes: req.body.specialRequests || req.body.notes || null,
          referralCodeUsed: validatedReferralCode,
          ticketId,
          bookingTime: req.body.bookingTime ? String(req.body.bookingTime).trim() : null,
          bookingDays: quote.resolvedDays,
          guestCount: quote.resolvedGuests,
          platesCount: quote.resolvedTotalPlates,
          vegPlatesCount: quote.resolvedVegPlates,
          nonVegPlatesCount: quote.resolvedNonVegPlates,
          menuType: quote.resolvedMenuType,
          selectedAddOns: quote.verifiedAddOns.length > 0 ? quote.verifiedAddOns : undefined,
          celebrationType: req.body.celebrationType ? String(req.body.celebrationType).trim() : null,
          checkInOtp,
          completionOtp,
          status: paymentConfirmed ? 'CONFIRMED' : 'PENDING',
          paymentStatus: paymentConfirmed ? 'CAPTURED' : 'PENDING',
          checkInStatus: paymentConfirmed ? 'CONFIRMED' : 'PENDING',
          lockedUntil: paymentConfirmed ? null : new Date(Date.now() + 10 * 60 * 1000),
        },
        include: {
          venue: true,
          partner: { select: { id: true, businessName: true, name: true, hlpId: true } },
        },
      });

      return { created, breakdown, ticketId, paymentConfirmed };
    });

    if ('conflict' in txResult) {
      return res.status(409).json({
        success: false,
        error: `This venue/service is already reserved or locked for checkout on ${bookingDateObj.toLocaleDateString('en-IN')}. Please select another date.`,
      });
    }
    if ('walletInsufficient' in txResult) {
      return res.status(409).json({
        success: false,
        error: 'Your wallet balance changed during checkout. Please refresh and try again.',
      });
    }

    const { created: newBooking, breakdown, ticketId, paymentConfirmed } = txResult;

    await prisma.bookingEvent.create({
      data: {
        bookingId: newBooking.id,
        eventType: paymentConfirmed ? 'CONFIRMED' : 'CREATED',
        description: `Booking ${paymentConfirmed ? 'confirmed via Wallet' : 'initiated'} for ${bookingDateObj.toLocaleDateString('en-IN')}. Ticket ID: ${ticketId}`,
      },
    }).catch(() => { });

    if (referrerPartner && resolvedPartnerId) {
      prisma.notification.create({
        data: {
          title: '📢 Booking Initiated with your Referral Code',
          message: `A booking was initiated using code ${validatedReferralCode}. Your ₹150 bonus unlocks once payment is captured.`,
          targetRole: 'PARTNER',
          type: 'IN_APP',
        },
      }).then(async (notif) => {
        await prisma.partnerNotification.create({
          data: { partnerId: referrerPartner!.id, notificationId: notif.id, isRead: false },
        }).catch(() => { });
      }).catch(() => { });
    }

    if (resolvedPartnerId) {
      prisma.notification.create({
        data: {
          title: paymentConfirmed ? '💰 Confirmed Booking Received!' : '🎉 New Event Booking Request!',
          message: `Booking (${ticketId}) for ${bookingDateObj.toLocaleDateString('en-IN')} (${quote.bookingOption === 'FULL_VENUE' ? 'Full Venue' : quote.bookingOption === 'PER_PLATE' ? `${quote.resolvedTotalPlates} Plates` : 'Standard'}). Payable Value: ₹${breakdown.fullEventPayable.toLocaleString('en-IN')}.`,
          targetRole: 'PARTNER',
          type: 'BOOKING',
        },
      }).then(async (notif) => {
        await prisma.partnerNotification.create({
          data: { partnerId: resolvedPartnerId, notificationId: notif.id, isRead: false },
        }).catch(() => { });
      }).catch(() => { });
    }

    const [enriched] = await attachServiceMetadata([newBooking]);
    res.status(201).json({ success: true, data: enriched, breakdown });
  } catch (error) {
    console.error('Create booking error:', error);
    return sendSafeError(res, error, 'Failed to create booking.');
  }
};

export const getBookingById = async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const booking = await prisma.booking.findUnique({
      where: { id },
      include: {
        venue: true,
        partner: { select: { id: true, businessName: true, name: true, hlpId: true, location: true } },
        user: { select: { id: true, name: true, email: true, phone: true } },
      },
    });

    if (!booking) {
      return res.status(404).json({ success: false, error: 'Booking not found' });
    }

    const callerId = req.user!.id;
    const callerRole = req.user!.role;
    const isAdmin = callerRole === 'ADMIN' || callerRole === 'SUPER_ADMIN';
    const isCustomer = callerId === booking.userId;
    const isPartner = callerId === booking.partnerId || callerId === booking.venue?.partnerId;

    if (!isCustomer && !isPartner && !isAdmin) {
      return res.status(403).json({ success: false, error: 'Unauthorized to view this booking' });
    }

    const [enriched] = await attachServiceMetadata([booking]);
    const sanitized = { ...enriched } as any;

    if (isPartner && !isAdmin && !isCustomer) {
      delete sanitized.checkInOtp;
      delete sanitized.completionOtp;
      if (sanitized.user) {
        sanitized.user = { id: sanitized.user.id, name: sanitized.user.name };
      }
      sanitized.customerPhone = 'Protected (Admin View Only)';
      sanitized.customerEmail = 'Protected (Admin View Only)';
    }

    res.status(200).json({ success: true, booking: sanitized, data: sanitized });
  } catch (error) {
    return sendSafeError(res, error, 'Failed to load booking details.');
  }
};

export const getUserBookings = async (req: Request, res: Response) => {
  try {
    const bookings = await prisma.booking.findMany({
      where: { userId: req.user!.id },
      include: {
        venue: true,
        partner: { select: { id: true, businessName: true, name: true, location: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    const enriched = await attachServiceMetadata(bookings);
    res.status(200).json({ success: true, data: enriched });
  } catch (error) {
    return sendSafeError(res, error, 'Failed to fetch user bookings.');
  }
};

export const getPartnerBookings = async (req: Request, res: Response) => {
  try {
    const partnerId = String(req.params.partnerId);

    if (req.user!.role !== 'SUPER_ADMIN' && req.user!.role !== 'ADMIN' && req.user!.id !== partnerId) {
      return res.status(403).json({ success: false, error: 'Unauthorized access to partner bookings' });
    }

    const bookings = await prisma.booking.findMany({
      where: {
        OR: [{ partnerId }, { venue: { partnerId } }],
      },
      include: {
        venue: true,
        user: { select: { name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const enrichedBookings = (await attachServiceMetadata(bookings)).map((b: any) => {
      const copy = { ...b };
      delete copy.checkInOtp;
      delete copy.completionOtp;
      return copy;
    });

    const sectionBookings = await prisma.customSectionBooking.findMany({
      where: {
        OR: [{ partnerId }, { item: { partnerId } }],
      },
      include: {
        item: {
          select: {
            id: true,
            title: true,
            location: true,
            image: true,
            itemType: true,
            price: true,
            badge: true,
            partnerId: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    }).catch(() => []);

    const formattedSectionBookings = sectionBookings.map((sb: any) => ({
      id: sb.id,
      ticketId: sb.ticketCode,
      user: { name: sb.userName },
      venue: {
        name: sb.item?.title || 'Celebration Service',
        address: sb.item?.location || 'Direct Venue Access',
      },
      serviceName: sb.item?.title || 'Celebration Service',
      serviceType: sb.item?.itemType || 'SERVICE',
      bookingOption: sb.bookingOption || 'DEFAULT',
      hallIncluded: Boolean(sb.hallIncluded),
      guestCount: sb.guestCount || sb.quantity || 1,
      platesCount: sb.platesCount || 0,
      vegPlatesCount: sb.vegPlatesCount || 0,
      nonVegPlatesCount: sb.nonVegPlatesCount || 0,
      menuType: sb.menuType || 'VEG',
      celebrationType: sb.celebrationType || 'Celebration',
      bookingDays: sb.bookingDays || 1,
      date: sb.bookingDate,
      bookingDate: sb.bookingDate,
      bookingTime: sb.bookingTime,
      baseAmount: sb.baseAmount || sb.totalAmount,
      fullAmount: sb.fullAmount || sb.totalAmount,
      totalAmount: sb.totalAmount,
      paymentMode: sb.paymentMode || 'FULL',
      balanceDue: sb.balanceDue || 0,
      status: sb.status || 'CONFIRMED',
      paymentStatus: sb.paymentStatus || 'PAID',
      checkInStatus: sb.checkInStatus || 'PENDING',
      createdAt: sb.createdAt,
      source: 'SECTION_BOOKING',
    }));

    const combinedBookings = [...enrichedBookings, ...formattedSectionBookings].sort(
      (a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );

    res.status(200).json({ success: true, data: combinedBookings });
  } catch (error) {
    return sendSafeError(res, error, 'Failed to fetch partner bookings.');
  }
};

export const updateBookingStatus = async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const status = String(req.body?.status || '').trim().toUpperCase();
    const allowed = ['CONFIRMED', 'CHECKED_IN', 'CANCELLED'];

    if (!allowed.includes(status)) {
      if (status === 'COMPLETED') {
        return res.status(400).json({
          success: false,
          error: 'Please use the Completion OTP verification endpoint to complete bookings and unlock partner payouts.',
        });
      }
      return res.status(400).json({ success: false, error: 'Status must be CONFIRMED, CHECKED_IN, or CANCELLED.' });
    }

    const booking = await prisma.booking.findUnique({ where: { id }, include: { venue: true } });
    if (!booking) {
      return res.status(404).json({ success: false, error: 'Booking not found' });
    }

    const isAdmin = req.user!.role === 'SUPER_ADMIN' || req.user!.role === 'ADMIN';
    const isPartner = req.user!.id === booking.partnerId || req.user!.id === booking.venue?.partnerId;
    if (!isAdmin && !isPartner) {
      return res.status(403).json({ success: false, error: 'Unauthorized to update this booking' });
    }

    if (status === 'CANCELLED') {
      req.body.reason = req.body.reason || (isAdmin ? 'Cancelled by Admin' : 'Cancelled by Partner');
      return await cancelBooking(req, res);
    }

    if (status === 'CHECKED_IN' && booking.checkInOtp && !isAdmin) {
      const otpInput = String(req.body.otp || req.body.checkInOtp || '').trim();
      if (!otpInput || otpInput !== booking.checkInOtp) {
        return res.status(400).json({ success: false, error: 'Valid 4-digit Check-In OTP is required from customer.' });
      }
    }

    const updated = await prisma.booking.update({
      where: { id },
      data: {
        status,
        checkInStatus: status === 'CHECKED_IN' ? 'CHECKED_IN' : booking.checkInStatus,
        checkedInAt: status === 'CHECKED_IN' ? new Date() : booking.checkedInAt,
      },
    });

    await prisma.bookingEvent.create({
      data: {
        bookingId: updated.id,
        eventType: status === 'CONFIRMED' ? 'CONFIRMED' : 'CHECKED_IN',
        description: `Booking status updated to ${status}`,
      },
    }).catch(() => { });

    if (booking.userId) {
      const notifTitle = status === 'CONFIRMED' ? '🎉 Booking Confirmed!' : '✅ Guest Arrival Checked In';
      const notifMsg =
        status === 'CONFIRMED'
          ? `Your booking has been accepted and confirmed. Ticket ID: ${booking.ticketId || booking.id}.`
          : `Your arrival has been verified. Check-in confirmed!`;

      prisma.notification.create({
        data: { title: notifTitle, message: notifMsg, targetRole: 'USER', type: 'BOOKING' },
      }).then(async (notif) => {
        await prisma.userNotification.create({
          data: { userId: booking.userId, notificationId: notif.id, isRead: false },
        }).catch(() => { });
      }).catch(() => { });
    }

    const sanitized = { ...updated } as any;
    if (!isAdmin) {
      delete sanitized.checkInOtp;
      delete sanitized.completionOtp;
    }

    res.status(200).json({ success: true, data: sanitized });
  } catch (error) {
    return sendSafeError(res, error, 'Failed to update booking status.');
  }
};

/**
 * POST /api/v1/bookings/verify-completion-otp or POST /api/v1/partners/bookings/verify-completion-otp
 * Verifies customer Completion OTP, marks booking COMPLETED atomically, unlocks payout and logs ledger/wallet.
 */
export const verifyCompletionOtp = async (req: Request, res: Response) => {
  try {
    const bookingId = String(req.params.id || req.body.bookingId || req.body.id || '').trim();
    const otp = String(req.body.completionOtp || req.body.otp || '').trim();

    if (!bookingId || !otp) {
      return res.status(400).json({ success: false, error: 'Booking ID and 4-digit Completion OTP are required' });
    }

    const callerId = req.user!.id;
    const callerRole = req.user!.role;
    const isAdmin = callerRole === 'SUPER_ADMIN' || callerRole === 'ADMIN';

    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: { venue: true, partner: true, user: true },
    });

    if (booking) {
      const isAuthorized = isAdmin || booking.partnerId === callerId || booking.venue?.partnerId === callerId;
      if (!isAuthorized) {
        return res.status(403).json({
          success: false,
          error: 'Unauthorized: Only the assigned partner or admin can verify completion.',
        });
      }
      if (booking.isCompleted || booking.status === 'COMPLETED') {
        return res.status(400).json({ success: false, error: 'This celebration is already marked completed.' });
      }
      if (booking.status === 'CANCELLED') {
        return res.status(400).json({ success: false, error: 'Cannot complete a cancelled booking.' });
      }
      if (booking.completionOtp !== otp) {
        return res.status(400).json({
          success: false,
          error: 'Invalid Completion OTP. Ask the customer for the 4-digit OTP in their app.',
        });
      }

      const grossValue = Number(booking.baseAmount || booking.fullAmount || booking.totalAmount || 0);
      const commissionFee = roundCurrency((grossValue * PARTNER_COMMISSION_PERCENT) / 100);
      const netPayout = Math.max(1, roundCurrency(grossValue - commissionFee));

      const txRes = await prisma.$transaction(async (tx) => {
        const updatedBooking = await tx.booking.update({
          where: { id: bookingId },
          data: {
            status: 'COMPLETED',
            checkInStatus: 'COMPLETED',
            isCompleted: true,
            completedAt: new Date(),
          },
        });

        await tx.financialLedger.create({
          data: {
            type: 'CREDIT',
            entityId: booking.id,
            entityType: 'BOOKING',
            amount: netPayout,
            description: `Completion payout unlocked for Ticket ${booking.ticketId || booking.id} (Gross ₹${grossValue}, Commission ₹${commissionFee})`,
          },
        });

        let payoutRecord = null;
        if (booking.partnerId) {
          const updatedPartner = await tx.partner.update({
            where: { id: booking.partnerId },
            data: { walletBalance: { increment: netPayout } },
            select: { walletBalance: true },
          });

          payoutRecord = await tx.payout.create({
            data: {
              partnerId: booking.partnerId,
              bookingId: booking.id,
              grossAmount: grossValue,
              commissionFee,
              amount: netPayout,
              status: 'PENDING',
              referenceId: booking.id,
            },
          });

          await tx.walletTransaction.create({
            data: {
              partnerId: booking.partnerId,
              type: 'CREDIT',
              amount: netPayout,
              balanceAfter: updatedPartner.walletBalance,
              reason: `Completed booking #${booking.ticketId || booking.id} payout (after ${PARTNER_COMMISSION_PERCENT}% commission)`,
              referenceId: booking.id,
            },
          });
        }

        await tx.bookingEvent.create({
          data: {
            bookingId: booking.id,
            eventType: 'COMPLETED',
            description: `Completion OTP verified. Partner net payout ₹${netPayout} credited (${PARTNER_COMMISSION_PERCENT}% commission ₹${commissionFee}).`,
          },
        });

        return { updatedBooking, payoutRecord };
      });

      if (booking.userId) {
        prisma.notification.create({
          data: {
            title: '🎉 Celebration Successfully Completed!',
            message: `Your celebration at ${booking.venue?.name || booking.partner?.businessName || 'the venue'} has concluded. Thank you for choosing HappyLokam!`,
            targetRole: 'USER',
            type: 'BOOKING',
          },
        }).then(async (notif) => {
          await prisma.userNotification.create({
            data: { userId: booking.userId, notificationId: notif.id, isRead: false },
          }).catch(() => { });
        }).catch(() => { });
      }

      return res.status(200).json({
        success: true,
        message: 'Celebration verified successfully! Marked as COMPLETED and payout unlocked.',
        data: txRes.updatedBooking,
        payoutAmount: netPayout,
        commissionFee,
        grossAmount: grossValue,
      });
    }

    // Check CustomSectionBooking
    const customBooking = await prisma.customSectionBooking.findUnique({
      where: { id: bookingId },
      include: { item: true },
    });

    if (customBooking) {
      const targetPartnerId = customBooking.partnerId || customBooking.item?.partnerId;
      const isAuthorized = isAdmin || (targetPartnerId && targetPartnerId === callerId);
      if (!isAuthorized) {
        return res.status(403).json({
          success: false,
          error: 'Unauthorized: Only the assigned partner or admin can verify completion.',
        });
      }
      if (customBooking.isCompleted || customBooking.status === 'COMPLETED') {
        return res.status(400).json({ success: false, error: 'This celebration booking is already completed.' });
      }
      if (customBooking.status === 'CANCELLED') {
        return res.status(400).json({ success: false, error: 'Cannot complete a cancelled booking.' });
      }
      if (customBooking.completionOtp !== otp) {
        return res.status(400).json({
          success: false,
          error: 'Invalid Completion OTP. Ask the customer for the 4-digit OTP shown in their app.',
        });
      }

      const grossValue = Number(customBooking.baseAmount || customBooking.fullAmount || customBooking.totalAmount || 0);
      const commissionFee = roundCurrency((grossValue * PARTNER_COMMISSION_PERCENT) / 100);
      const netPayout = Math.max(1, roundCurrency(grossValue - commissionFee));

      const updatedCustom = await prisma.$transaction(async (tx) => {
        const up = await tx.customSectionBooking.update({
          where: { id: bookingId },
          data: {
            status: 'COMPLETED',
            checkInStatus: 'COMPLETED',
            isCompleted: true,
            completedAt: new Date(),
          },
        });

        if (targetPartnerId) {
          await tx.financialLedger.create({
            data: {
              type: 'CREDIT',
              entityId: customBooking.id,
              entityType: 'BOOKING',
              amount: netPayout,
              description: `Completion payout unlocked for Ticket ${customBooking.ticketCode || customBooking.id}`,
            },
          });

          const updatedPartner = await tx.partner.update({
            where: { id: targetPartnerId },
            data: { walletBalance: { increment: netPayout } },
            select: { walletBalance: true },
          });

          await tx.payout.create({
            data: {
              partnerId: targetPartnerId,
              sectionBookingId: customBooking.id,
              grossAmount: grossValue,
              commissionFee,
              amount: netPayout,
              status: 'PENDING',
              referenceId: customBooking.id,
            },
          });

          await tx.walletTransaction.create({
            data: {
              partnerId: targetPartnerId,
              type: 'CREDIT',
              amount: netPayout,
              balanceAfter: updatedPartner.walletBalance,
              reason: `Completed section booking #${customBooking.ticketCode} payout`,
              referenceId: customBooking.id,
            },
          });
        }

        return up;
      });

      return res.status(200).json({
        success: true,
        message: 'Celebration verified successfully! Status marked COMPLETED and payout unlocked.',
        data: updatedCustom,
        payoutAmount: netPayout,
        commissionFee,
        grossAmount: grossValue,
      });
    }

    return res.status(404).json({ success: false, error: 'Booking not found' });
  } catch (error) {
    console.error('verifyCompletionOtp error:', error);
    return sendSafeError(res, error, 'Failed to verify completion OTP.');
  }
};

/**
 * POST /api/v1/bookings/:id/cancel (also mounted at /api/v1/sections/bookings/:id/cancel)
 * Handles Customer, Partner, or Admin cancellations across Booking, CustomSectionBooking, and EventBooking
 * with policy-compliant atomic wallet refund & slot release.
 */
export const cancelBooking = async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const reason = String(req.body?.reason || req.body?.cancellationReason || 'Cancelled by user').trim();
    const callerId = req.user!.id;
    const callerRole = String(req.user!.role || '').toUpperCase();
    const isAdmin = callerRole === 'ADMIN' || callerRole === 'SUPER_ADMIN';

    // 1. Standard Booking
    const booking = await prisma.booking.findUnique({ where: { id }, include: { venue: true } });
    if (booking) {
      const isPartner = booking.partnerId === callerId || booking.venue?.partnerId === callerId;
      const isOwner = booking.userId === callerId;
      if (!isAdmin && !isPartner && !isOwner) {
        return res.status(403).json({ success: false, error: 'Unauthorized to cancel this booking.' });
      }
      if (booking.status === 'CANCELLED') {
        return res.status(400).json({ success: false, error: 'This booking is already cancelled.' });
      }
      if (booking.isCompleted || booking.status === 'COMPLETED') {
        return res.status(400).json({ success: false, error: 'Completed bookings cannot be cancelled.' });
      }

      const svc = booking.serviceId
        ? await prisma.partnerService.findUnique({ where: { id: booking.serviceId }, select: { cancellationPolicy: true } })
        : null;

      const isPaid = booking.paymentStatus === 'CAPTURED' || booking.paymentStatus === 'PAID' || booking.status === 'CONFIRMED';
      const cancelledBy: 'USER' | 'PARTNER' | 'ADMIN' = isAdmin ? 'ADMIN' : isPartner ? 'PARTNER' : 'USER';
      const refundCalc = isPaid
        ? calculateCancellationRefund({
          paidAmount: Number(booking.totalAmount || 0),
          walletUsed: Number(booking.walletDeducted || 0),
          eventDate: booking.date,
          cancellationPolicy: svc?.cancellationPolicy || 'FLEXIBLE',
          cancelledBy,
        })
        : { refundPercent: 0, refundAmount: 0, policyApplied: 'UNPAID_PENDING' };

      const updated = await prisma.$transaction(async (tx) => {
        const up = await tx.booking.update({
          where: { id: booking.id },
          data: {
            status: 'CANCELLED',
            paymentStatus: refundCalc.refundAmount > 0 ? 'REFUNDED' : booking.paymentStatus,
            refundedAmount: refundCalc.refundAmount,
            cancellationReason: reason,
            cancelledBy,
            cancelledAt: new Date(),
            lockedUntil: null,
          },
        });

        if (refundCalc.refundAmount > 0 && booking.userId) {
          const userUp = await tx.user.update({
            where: { id: booking.userId },
            data: { walletBalance: { increment: refundCalc.refundAmount } },
            select: { walletBalance: true },
          });
          await tx.walletTransaction.create({
            data: {
              userId: booking.userId,
              type: 'CREDIT',
              amount: refundCalc.refundAmount,
              balanceAfter: userUp.walletBalance,
              reason: `Cancellation refund (${refundCalc.refundPercent}%) for booking #${booking.ticketId || booking.id}`,
              referenceId: booking.id,
            },
          });
        }

        await tx.bookingEvent.create({
          data: {
            bookingId: booking.id,
            eventType: 'CANCELLED',
            description: `Cancelled by ${cancelledBy}. Reason: ${reason}. Wallet refund: ₹${refundCalc.refundAmount}`,
          },
        });

        return up;
      });

      if (booking.userId) {
        prisma.notification.create({
          data: {
            title: '⚠️ Booking Cancelled',
            message:
              refundCalc.refundAmount > 0
                ? `Booking #${booking.ticketId || booking.id} was cancelled. ₹${refundCalc.refundAmount.toLocaleString('en-IN')} (${refundCalc.refundPercent}%) has been credited to your HappyLokam Wallet.`
                : `Booking #${booking.ticketId || booking.id} has been cancelled.`,
            targetRole: 'USER',
            type: 'BOOKING',
          },
        }).then(async (notif) => {
          await prisma.userNotification.create({
            data: { userId: booking.userId, notificationId: notif.id, isRead: false },
          }).catch(() => { });
        }).catch(() => { });
      }

      return res.status(200).json({
        success: true,
        message:
          refundCalc.refundAmount > 0
            ? `Booking cancelled. ₹${refundCalc.refundAmount} credited to your HappyLokam wallet.`
            : 'Booking cancelled successfully.',
        data: updated,
        refund: refundCalc,
      });
    }

    // 2. CustomSectionBooking
    const sb = await prisma.customSectionBooking.findUnique({ where: { id }, include: { item: true } });
    if (sb) {
      const isPartner = (sb.partnerId || sb.item?.partnerId) === callerId;
      const isOwner = sb.userId === callerId;
      if (!isAdmin && !isPartner && !isOwner) {
        return res.status(403).json({ success: false, error: 'Unauthorized to cancel this reservation.' });
      }
      if (sb.status === 'CANCELLED') {
        return res.status(400).json({ success: false, error: 'This reservation is already cancelled.' });
      }
      if (sb.isCompleted || sb.status === 'COMPLETED') {
        return res.status(400).json({ success: false, error: 'Completed reservations cannot be cancelled.' });
      }

      const isPaid = sb.paymentStatus === 'PAID' || sb.paymentStatus === 'CAPTURED' || sb.status === 'CONFIRMED';
      const cancelledBy: 'USER' | 'PARTNER' | 'ADMIN' = isAdmin ? 'ADMIN' : isPartner ? 'PARTNER' : 'USER';
      const refundCalc = isPaid
        ? calculateCancellationRefund({
          paidAmount: Number(sb.totalAmount || 0),
          walletUsed: Number(sb.walletDeducted || 0),
          eventDate: sb.bookingDate,
          cancellationPolicy: 'FLEXIBLE',
          cancelledBy,
        })
        : { refundPercent: 0, refundAmount: 0, policyApplied: 'UNPAID_PENDING' };

      const updatedSb = await prisma.$transaction(async (tx) => {
        const up = await tx.customSectionBooking.update({
          where: { id: sb.id },
          data: {
            status: 'CANCELLED',
            paymentStatus: refundCalc.refundAmount > 0 ? 'REFUNDED' : sb.paymentStatus,
            refundedAmount: refundCalc.refundAmount,
            cancellationReason: reason,
            cancelledAt: new Date(),
            lockedUntil: null,
          },
        });

        if (isPaid && sb.itemId) {
          const releaseQty = Math.max(1, Number(sb.quantity || 1));
          const currentItem = await tx.customSectionItem.findUnique({ where: { id: sb.itemId }, select: { bookedSlots: true } });
          if (currentItem && currentItem.bookedSlots > 0) {
            await tx.customSectionItem.update({
              where: { id: sb.itemId },
              data: { bookedSlots: Math.max(0, currentItem.bookedSlots - releaseQty) },
            });
          }
        }

        if (refundCalc.refundAmount > 0 && sb.userId) {
          const userUp = await tx.user.update({
            where: { id: sb.userId },
            data: { walletBalance: { increment: refundCalc.refundAmount } },
            select: { walletBalance: true },
          });
          await tx.walletTransaction.create({
            data: {
              userId: sb.userId,
              type: 'CREDIT',
              amount: refundCalc.refundAmount,
              balanceAfter: userUp.walletBalance,
              reason: `Cancellation refund (${refundCalc.refundPercent}%) for pass #${sb.ticketCode}`,
              referenceId: sb.id,
            },
          });
        }

        return up;
      });

      return res.status(200).json({
        success: true,
        message:
          refundCalc.refundAmount > 0
            ? `Reservation cancelled. ₹${refundCalc.refundAmount} credited to wallet.`
            : 'Reservation cancelled successfully.',
        data: updatedSb,
        refund: refundCalc,
      });
    }

    // 3. EventBooking
    const eb = await prisma.eventBooking.findUnique({ where: { id }, include: { event: true } });
    if (eb) {
      if (!isAdmin && eb.userId !== callerId) {
        return res.status(403).json({ success: false, error: 'Unauthorized to cancel this ticket pass.' });
      }
      if (eb.status === 'CANCELLED') {
        return res.status(400).json({ success: false, error: 'This event ticket is already cancelled.' });
      }

      const isPaid = eb.status === 'CONFIRMED';
      const refundCalc = isPaid
        ? calculateCancellationRefund({
          paidAmount: Number(eb.totalAmount || 0),
          walletUsed: 0,
          eventDate: eb.event?.date || new Date(),
          cancellationPolicy: 'MODERATE',
          cancelledBy: isAdmin ? 'ADMIN' : 'USER',
        })
        : { refundPercent: 0, refundAmount: 0, policyApplied: 'UNPAID_PENDING' };

      const updatedEb = await prisma.$transaction(async (tx) => {
        const up = await tx.eventBooking.update({
          where: { id: eb.id },
          data: { status: 'CANCELLED' },
        });
        if (isPaid && eb.event) {
          await tx.upcomingEvent.update({
            where: { id: eb.eventId },
            data: { ticketsSold: Math.max(0, eb.event.ticketsSold - eb.ticketsCount) },
          });
        }
        if (refundCalc.refundAmount > 0) {
          const userUp = await tx.user.update({
            where: { id: eb.userId },
            data: { walletBalance: { increment: refundCalc.refundAmount } },
            select: { walletBalance: true },
          });
          await tx.walletTransaction.create({
            data: {
              userId: eb.userId,
              type: 'CREDIT',
              amount: refundCalc.refundAmount,
              balanceAfter: userUp.walletBalance,
              reason: `Event ticket cancellation refund (${refundCalc.refundPercent}%) for #${eb.id}`,
              referenceId: eb.id,
            },
          });
        }
        return up;
      });

      return res.status(200).json({
        success: true,
        message:
          refundCalc.refundAmount > 0
            ? `Event pass cancelled. ₹${refundCalc.refundAmount} credited to wallet.`
            : 'Event pass cancelled.',
        data: updatedEb,
        refund: refundCalc,
      });
    }

    return res.status(404).json({ success: false, error: 'Booking not found.' });
  } catch (error) {
    console.error('cancelBooking error:', error);
    return sendSafeError(res, error, 'Failed to cancel booking.');
  }
};
