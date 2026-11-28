import { Request, Response } from 'express';
import prisma from '../lib/prisma';
import { razorpayClient, verifyPaymentSignature } from '../services/razorpay.service';
import { logAdminActivity } from './adminActivity.controller';
import { toPaise, toRupees, roundCurrency, isEqualAmount } from '../utils/money';
import { sendSafeError } from '../utils/prismaErrors';

// ==========================================
// USER: Create Razorpay Order
// ==========================================
export const createOrder = async (req: Request, res: Response) => {
  try {
    const {
      amount,
      currency = 'INR',
      receipt = `hl_${Date.now()}`,
      purpose,
      bookingId,
      eventBookingId,
      sectionBookingId,
      lokSafariBookingId,
    } = req.body;

    let targetAmount = 0;
    let targetPurpose = String(purpose || 'GENERAL').toUpperCase();
    let targetId = '';
    let linkedBookingId: string | null = null;
    let linkedEventBookingId: string | null = null;
    let linkedSectionBookingId: string | null = null;
    let linkedSafariBookingId: string | null = null;
    const callerId = req.user?.id || '';
    const isAdmin = req.user?.role === 'ADMIN' || req.user?.role === 'SUPER_ADMIN';

    if (bookingId) {
      const bkg = await prisma.booking.findUnique({ where: { id: String(bookingId) } });
      if (!bkg) {
        return res.status(404).json({ success: false, error: 'Target booking not found.' });
      }
      if (callerId && !isAdmin && bkg.userId && bkg.userId !== callerId) {
        return res.status(403).json({ success: false, error: 'Unauthorized payment order request for this booking.' });
      }
      targetAmount = bkg.totalAmount;
      targetPurpose = 'BOOKING';
      targetId = bkg.id;
      linkedBookingId = bkg.id;
    } else if (eventBookingId) {
      const eb = await prisma.eventBooking.findUnique({ where: { id: String(eventBookingId) } });
      if (!eb) {
        return res.status(404).json({ success: false, error: 'Target event booking not found.' });
      }
      if (callerId && !isAdmin && eb.userId && eb.userId !== callerId) {
        return res.status(403).json({ success: false, error: 'Unauthorized payment order request for this event pass.' });
      }
      targetAmount = eb.totalAmount;
      targetPurpose = 'EVENT';
      targetId = eb.id;
      linkedEventBookingId = eb.id;
    } else if (lokSafariBookingId) {
      const saf = await prisma.lokSafariBooking.findUnique({ where: { id: String(lokSafariBookingId) } });
      if (!saf) {
        return res.status(404).json({ success: false, error: 'Target LokSafari booking not found.' });
      }
      targetAmount = saf.totalAmount;
      targetPurpose = 'SECTION';
      targetId = saf.id;
      linkedSafariBookingId = saf.id;
    } else if (sectionBookingId) {
      const sId = String(sectionBookingId);
      const sb = await prisma.customSectionBooking.findUnique({ where: { id: sId } });
      if (sb) {
        if (callerId && !isAdmin && sb.userId && sb.userId !== callerId) {
          return res.status(403).json({ success: false, error: 'Unauthorized payment order request.' });
        }
        targetAmount = sb.totalAmount;
        targetPurpose = 'SECTION';
        targetId = sb.id;
        linkedSectionBookingId = sb.id;
      } else {
        const mb = await prisma.booking.findUnique({ where: { id: sId } });
        if (mb) {
          if (callerId && !isAdmin && mb.userId && mb.userId !== callerId) {
            return res.status(403).json({ success: false, error: 'Unauthorized payment order request.' });
          }
          targetAmount = mb.totalAmount;
          targetPurpose = 'SECTION';
          targetId = mb.id;
          linkedBookingId = mb.id;
        } else {
          const eb = await prisma.eventBooking.findUnique({ where: { id: sId } });
          if (eb) {
            targetAmount = eb.totalAmount;
            targetPurpose = 'SECTION';
            targetId = eb.id;
            linkedEventBookingId = eb.id;
          } else {
            const saf = await prisma.lokSafariBooking.findUnique({ where: { id: sId } });
            if (!saf) {
              return res.status(404).json({ success: false, error: 'Target reservation not found.' });
            }
            targetAmount = saf.totalAmount;
            targetPurpose = 'SECTION';
            targetId = saf.id;
            linkedSafariBookingId = saf.id;
          }
        }
      }
    } else if (targetPurpose === 'WALLET_TOPUP' || req.body.isWalletTopUp) {
      return res.status(403).json({
        success: false,
        error: 'Wallet top-ups are disabled. Wallet credit is issued only by authorised admin actions or eligible refunds.',
      });
    } else {
      if (!req.user) {
        return res.status(401).json({ success: false, error: 'Authentication required for general payment orders.' });
      }
      const numAmount = parseFloat(String(amount || '0'));
      if (!numAmount || numAmount <= 0) {
        return res.status(400).json({ success: false, error: 'Valid positive payment amount is required.' });
      }
      targetAmount = roundCurrency(numAmount);
    }

    if (targetAmount <= 0) {
      return res.status(400).json({ success: false, error: 'Order amount must be greater than ₹0.' });
    }

    const amountInPaise = toPaise(targetAmount);

    let order;
    try {
      order = await razorpayClient.orders.create({
        amount: amountInPaise,
        currency,
        receipt,
        notes: {
          purpose: targetPurpose,
          targetId,
          ...(linkedBookingId ? { bookingId: linkedBookingId } : {}),
          userId: callerId,
          amountInRupees: String(targetAmount),
        },
      });
    } catch (err: any) {
      console.warn('Razorpay SDK order creation notice:', err?.message);
      if (process.env.NODE_ENV === 'test' && process.env.ALLOW_MOCK_PAYMENT === 'true') {
        order = {
          id: `order_mock_${Date.now()}`,
          amount: amountInPaise,
          currency,
          receipt,
          status: 'created',
          notes: {
            purpose: targetPurpose,
            targetId,
            ...(linkedBookingId ? { bookingId: linkedBookingId } : {}),
            userId: callerId,
            amountInRupees: String(targetAmount),
          },
        };
      } else {
        return res.status(502).json({
          success: false,
          error: 'Payment gateway could not initialize the order. Please try again.',
        });
      }
    }

    await prisma.payment.create({
      data: {
        bookingId: linkedBookingId,
        eventBookingId: linkedEventBookingId,
        sectionBookingId: linkedSectionBookingId,
        lokSafariBookingId: linkedSafariBookingId,
        amount: targetAmount,
        currency,
        status: 'CREATED',
        razorpayOrderId: order.id,
      },
    }).catch((e) => console.error('Failed to persist Payment order row:', e));

    res.status(200).json({ success: true, data: order });
  } catch (error) {
    console.error('Error creating Razorpay order:', error);
    return sendSafeError(res, error, 'Payment order creation failed.');
  }
};

// ==========================================
// USER: Verify Razorpay Payment Signature
// ==========================================
export const verifyPayment = async (req: Request, res: Response) => {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      bookingId,
      eventBookingId,
      sectionBookingId,
      lokSafariBookingId,
      amount,
    } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id) {
      return res.status(400).json({ success: false, error: 'Missing payment verification details.' });
    }

    const isValid = verifyPaymentSignature(razorpay_order_id, razorpay_payment_id, razorpay_signature || '');
    if (!isValid) {
      return res.status(400).json({ success: false, error: 'Invalid payment signature. Transaction rejected.' });
    }

    // Fetch authoritative payment + order details from Razorpay API
    let verifiedPaidAmount = 0;
    let paymentNotes: Record<string, any> = {};
    let orderNotes: Record<string, any> = {};

    try {
      const rzpPayment: any = await razorpayClient.payments.fetch(razorpay_payment_id);
      if (rzpPayment) {
        if (rzpPayment.order_id && rzpPayment.order_id !== razorpay_order_id) {
          return res.status(400).json({ success: false, error: 'Payment record does not match the specified order ID.' });
        }
        // Only captured payments count as paid — uncaptured authorized holds auto-void
        if (rzpPayment.status !== 'captured') {
          return res.status(400).json({
            success: false,
            error: `Payment status is "${rzpPayment.status}". Payment must be captured to confirm your booking.`,
          });
        }
        verifiedPaidAmount = toRupees(rzpPayment.amount);
        paymentNotes = rzpPayment.notes || {};
      }
      try {
        const rzpOrder: any = await razorpayClient.orders.fetch(razorpay_order_id);
        if (rzpOrder?.notes) orderNotes = rzpOrder.notes;
      } catch { }
    } catch (fetchErr: any) {
      if (process.env.NODE_ENV === 'test' && process.env.ALLOW_MOCK_PAYMENT === 'true') {
        verifiedPaidAmount = roundCurrency(amount || 0);
      } else {
        console.error('Razorpay payment fetch error:', fetchErr?.message);
        return res.status(400).json({
          success: false,
          error: 'Could not verify payment authenticity with payment gateway.',
        });
      }
    }

    const localOrder = await prisma.payment.findUnique({
      where: { razorpayOrderId: razorpay_order_id },
    }).catch(() => null);

    const combinedNotes = { ...paymentNotes, ...orderNotes };
    const authoritativePurpose = String(
      combinedNotes.purpose ||
      (localOrder?.bookingId
        ? 'BOOKING'
        : localOrder?.eventBookingId
          ? 'EVENT'
          : localOrder?.sectionBookingId || localOrder?.lokSafariBookingId
            ? 'SECTION'
            : '')
    ).toUpperCase();
    const authoritativeTargetId = String(
      combinedNotes.targetId ||
      localOrder?.bookingId ||
      localOrder?.eventBookingId ||
      localOrder?.sectionBookingId ||
      localOrder?.lokSafariBookingId ||
      ''
    ).trim();

    if (authoritativePurpose === 'WALLET_TOPUP' || req.body.isWalletTopUp || req.body.purpose === 'WALLET_TOPUP') {
      return res.status(403).json({
        success: false,
        error: 'Wallet top-ups are disabled. This payment cannot credit a wallet.',
      });
    }

    // Helper: Atomically consume pending booking walletDeducted inside verify transaction
    const consumePendingWalletTx = async (tx: any, userId: string | null | undefined, walletAmount: number, reason: string, refId: string) => {
      if (!userId || !walletAmount || walletAmount <= 0) return;
      const debited = await tx.user.updateMany({
        where: { id: userId, walletBalance: { gte: walletAmount } },
        data: { walletBalance: { decrement: walletAmount } },
      });
      if (debited.count === 0) {
        throw new Error('WALLET_INSUFFICIENT_AT_CAPTURE');
      }
      const userAfter = await tx.user.findUnique({ where: { id: userId }, select: { walletBalance: true } });
      await tx.walletTransaction.create({
        data: {
          userId,
          type: 'DEBIT',
          amount: walletAmount,
          balanceAfter: userAfter?.walletBalance ?? null,
          reason,
          referenceId: refId,
        },
      }).catch(() => { });
    };

    const confirmStandardBooking = async (targetBookingId: string) => {
      const txOut = await prisma.$transaction(async (tx) => {
        const dup = await tx.payment.findFirst({ where: { razorpayPaymentId: razorpay_payment_id, status: 'CAPTURED' } });
        if (dup) return { duplicate: true as const };

        const foundBooking = await tx.booking.findUnique({ where: { id: targetBookingId } });
        if (!foundBooking) return { notFound: true as const };

        if (!isEqualAmount(verifiedPaidAmount, foundBooking.totalAmount, 1.0)) {
          return { mismatch: `Paid ₹${verifiedPaidAmount}, but booking requires ₹${foundBooking.totalAmount}.` };
        }

        if (foundBooking.paymentStatus !== 'CAPTURED' && Number(foundBooking.walletDeducted || 0) > 0) {
          await consumePendingWalletTx(
            tx,
            foundBooking.userId,
            Number(foundBooking.walletDeducted),
            `Wallet used for booking #${foundBooking.ticketId || foundBooking.id}`,
            foundBooking.id
          );
        }

        const payment = await tx.payment.upsert({
          where: { razorpayPaymentId: razorpay_payment_id },
          create: {
            bookingId: foundBooking.id,
            amount: verifiedPaidAmount,
            currency: 'INR',
            status: 'CAPTURED',
            razorpayOrderId: razorpay_order_id,
            razorpayPaymentId: razorpay_payment_id,
            razorpaySignature: razorpay_signature || null,
            capturedAt: new Date(),
          },
          update: {
            status: 'CAPTURED',
            amount: verifiedPaidAmount,
            bookingId: foundBooking.id,
            capturedAt: new Date(),
          },
        });

        const updatedBooking = await tx.booking.update({
          where: { id: foundBooking.id },
          data: {
            status: 'CONFIRMED',
            paymentStatus: 'CAPTURED',
            checkInStatus: 'CONFIRMED',
            razorpayOrderId: razorpay_order_id,
            razorpayPaymentId: razorpay_payment_id,
            lockedUntil: null,
          },
        });

        // Credit referral bonus once
        if (updatedBooking.referralCodeUsed) {
          const referrer = await tx.partner.findFirst({
            where: { OR: [{ referralCode: updatedBooking.referralCodeUsed }, { hlpId: updatedBooking.referralCodeUsed }] },
          });
          if (referrer) {
            const partnerUp = await tx.partner.update({
              where: { id: referrer.id },
              data: { walletBalance: { increment: 150 } },
              select: { walletBalance: true },
            });
            await tx.walletTransaction.create({
              data: {
                partnerId: referrer.id,
                type: 'CREDIT',
                amount: 150,
                balanceAfter: partnerUp.walletBalance,
                reason: `Referral commission for booking #${updatedBooking.ticketId || updatedBooking.id}`,
                referenceId: updatedBooking.id,
              },
            }).catch(() => { });
          }
        }

        await tx.bookingEvent.create({
          data: {
            bookingId: updatedBooking.id,
            eventType: 'PAYMENT_CAPTURED',
            description: `Online payment ₹${verifiedPaidAmount} captured (${razorpay_payment_id}). Booking confirmed.`,
          },
        }).catch(() => { });

        return { payment, updatedBooking };
      });

      if ('duplicate' in txOut) return res.status(400).json({ success: false, error: 'Duplicate payment processing rejected.' });
      if ('notFound' in txOut) return res.status(404).json({ success: false, error: 'Associated booking not found.' });
      if ('mismatch' in txOut) return res.status(400).json({ success: false, error: `Payment amount mismatch: ${txOut.mismatch}` });

      const { payment, updatedBooking } = txOut;

      try {
        const bookingDetail = await prisma.booking.findUnique({
          where: { id: updatedBooking.id },
          include: {
            user: { select: { id: true, name: true, phone: true, email: true } },
            venue: { select: { id: true, name: true, partnerId: true } },
          },
        });
        const custName = bookingDetail?.user?.name || 'Customer';
        const bkgDateStr = updatedBooking.date ? new Date(updatedBooking.date).toLocaleDateString('en-IN') : 'upcoming date';
        const resolvedPartnerId = updatedBooking.partnerId || bookingDetail?.venue?.partnerId;

        if (updatedBooking.userId) {
          prisma.notification.create({
            data: {
              title: '🎟️ Celebration Booking Confirmed!',
              message: `Your booking #${updatedBooking.ticketId} is confirmed! Paid: ₹${verifiedPaidAmount.toLocaleString('en-IN')}.${updatedBooking.completionOtp ? ` Completion OTP: ${updatedBooking.completionOtp}` : ''}`,
              targetRole: 'USER',
              type: 'BOOKING',
            },
          }).then(async (notif) => {
            await prisma.userNotification.create({ data: { userId: updatedBooking.userId, notificationId: notif.id, isRead: false } }).catch(() => { });
          }).catch(() => { });
        }
        if (resolvedPartnerId) {
          prisma.notification.create({
            data: {
              title: '💰 Booking Confirmed & Paid!',
              message: `Booking #${updatedBooking.ticketId} for ${custName} on ${bkgDateStr} is confirmed. Paid Online: ₹${verifiedPaidAmount.toLocaleString('en-IN')}.`,
              targetRole: 'PARTNER',
              type: 'IN_APP',
            },
          }).then(async (notif) => {
            await prisma.partnerNotification.create({ data: { partnerId: resolvedPartnerId, notificationId: notif.id, isRead: false } }).catch(() => { });
          }).catch(() => { });
        }
      } catch { }

      logAdminActivity(
        'PAYMENT_RECEIVED',
        `💳 Booking Payment Captured: ₹${verifiedPaidAmount.toLocaleString('en-IN')}`,
        `Payment verified for Ticket ID: ${updatedBooking.ticketId}`,
        { paymentId: razorpay_payment_id, bookingId: updatedBooking.id, amount: verifiedPaidAmount },
        'SUCCESS'
      ).catch(() => { });

      return res.status(200).json({
        success: true,
        message: 'Payment verified and booking confirmed successfully.',
        data: payment,
        booking: updatedBooking,
      });
    };

    // 1. Direct Booking verification
    if (bookingId || authoritativePurpose === 'BOOKING') {
      const targetBookingId = String(authoritativeTargetId || bookingId || '');
      if (authoritativeTargetId && bookingId && authoritativeTargetId !== bookingId) {
        return res.status(400).json({ success: false, error: 'Fraud alert: Booking ID does not match payment order.' });
      }
      if (authoritativePurpose && authoritativePurpose !== 'BOOKING' && authoritativePurpose !== 'GENERAL') {
        return res.status(400).json({ success: false, error: 'Payment order was not created for booking confirmation.' });
      }
      return await confirmStandardBooking(targetBookingId);
    }

    // 2. Event Pass verification
    if (eventBookingId || authoritativePurpose === 'EVENT') {
      const targetEventId = String(authoritativeTargetId || eventBookingId || '');
      if (authoritativeTargetId && eventBookingId && authoritativeTargetId !== eventBookingId) {
        return res.status(400).json({ success: false, error: 'Fraud alert: Event booking ID does not match payment order.' });
      }

      const txOut = await prisma.$transaction(async (tx) => {
        const dup = await tx.payment.findFirst({ where: { razorpayPaymentId: razorpay_payment_id, status: 'CAPTURED' } });
        if (dup) return { duplicate: true as const };

        const eventBooking = await tx.eventBooking.findUnique({ where: { id: targetEventId } });
        if (!eventBooking) return { notFound: true as const };

        if (!isEqualAmount(verifiedPaidAmount, eventBooking.totalAmount, 1.0)) {
          return { mismatch: `Paid ₹${verifiedPaidAmount}, but pass requires ₹${eventBooking.totalAmount}.` };
        }

        const payment = await tx.payment.upsert({
          where: { razorpayPaymentId: razorpay_payment_id },
          create: {
            eventBookingId: eventBooking.id,
            amount: verifiedPaidAmount,
            currency: 'INR',
            status: 'CAPTURED',
            razorpayOrderId: razorpay_order_id,
            razorpayPaymentId: razorpay_payment_id,
            razorpaySignature: razorpay_signature || null,
            capturedAt: new Date(),
          },
          update: {
            eventBookingId: eventBooking.id,
            status: 'CAPTURED',
            amount: verifiedPaidAmount,
            capturedAt: new Date(),
          },
        });

        const updatedEventBooking = await tx.eventBooking.update({
          where: { id: targetEventId },
          data: { status: 'CONFIRMED', paymentId: razorpay_payment_id },
        });

        if (eventBooking.status !== 'CONFIRMED') {
          const evUp = await tx.upcomingEvent.update({
            where: { id: eventBooking.eventId },
            data: { ticketsSold: { increment: eventBooking.ticketsCount } },
          });
          if (evUp.ticketsSold > evUp.totalTickets) {
            throw new Error('EVENT_SOLD_OUT');
          }
        }

        return { payment, updatedEventBooking };
      });

      if ('duplicate' in txOut) return res.status(400).json({ success: false, error: 'Duplicate payment rejected.' });
      if ('notFound' in txOut) return res.status(404).json({ success: false, error: 'Associated event pass not found.' });
      if ('mismatch' in txOut) return res.status(400).json({ success: false, error: `Payment amount mismatch: ${txOut.mismatch}` });

      return res.status(200).json({
        success: true,
        message: 'Event pass payment verified and confirmed.',
        data: txOut.payment,
        booking: txOut.updatedEventBooking,
      });
    }

    // 3. Dynamic Section / Service / LokSafari / Event Fallback verification
    if (sectionBookingId || lokSafariBookingId || authoritativePurpose === 'SECTION') {
      const targetId = String(authoritativeTargetId || sectionBookingId || lokSafariBookingId || '');
      if (authoritativeTargetId && sectionBookingId && authoritativeTargetId !== sectionBookingId) {
        return res.status(400).json({ success: false, error: 'Fraud alert: Reservation ID does not match payment order.' });
      }

      // Check CustomSectionBooking first
      const sbRow = await prisma.customSectionBooking.findUnique({ where: { id: targetId } });
      if (sbRow) {
        const txOut = await prisma.$transaction(async (tx) => {
          const dup = await tx.payment.findFirst({ where: { razorpayPaymentId: razorpay_payment_id, status: 'CAPTURED' } });
          if (dup) return { duplicate: true as const };

          const sb = await tx.customSectionBooking.findUnique({ where: { id: targetId } });
          if (!sb) return { notFound: true as const };
          if (!isEqualAmount(verifiedPaidAmount, sb.totalAmount, 1.0)) {
            return { mismatch: `Paid ₹${verifiedPaidAmount}, but booking requires ₹${sb.totalAmount}.` };
          }

          if (sb.paymentStatus !== 'PAID' && Number(sb.walletDeducted || 0) > 0) {
            await consumePendingWalletTx(tx, sb.userId, Number(sb.walletDeducted), `Wallet used for pass #${sb.ticketCode}`, sb.id);
          }

          const payment = await tx.payment.upsert({
            where: { razorpayPaymentId: razorpay_payment_id },
            create: {
              sectionBookingId: sb.id,
              amount: verifiedPaidAmount,
              currency: 'INR',
              status: 'CAPTURED',
              razorpayOrderId: razorpay_order_id,
              razorpayPaymentId: razorpay_payment_id,
              razorpaySignature: razorpay_signature || null,
              capturedAt: new Date(),
            },
            update: { sectionBookingId: sb.id, status: 'CAPTURED', amount: verifiedPaidAmount, capturedAt: new Date() },
          });

          const wasPending = sb.status !== 'CONFIRMED';
          const updatedSb = await tx.customSectionBooking.update({
            where: { id: sb.id },
            data: { status: 'CONFIRMED', paymentStatus: 'PAID', checkInStatus: 'CONFIRMED', lockedUntil: null },
          });

          if (wasPending && sb.itemId) {
            const qty = Math.max(1, Number(sb.quantity || 1));
            const updatedItem = await tx.customSectionItem.update({
              where: { id: sb.itemId },
              data: { bookedSlots: { increment: qty } },
            });
            if (updatedItem.totalSlots && updatedItem.bookedSlots > updatedItem.totalSlots) {
              throw new Error('SECTION_SLOTS_EXCEEDED');
            }
          }

          return { payment, updatedSb };
        });

        if ('duplicate' in txOut) return res.status(400).json({ success: false, error: 'Duplicate payment rejected.' });
        if ('notFound' in txOut) return res.status(404).json({ success: false, error: 'Section booking not found.' });
        if ('mismatch' in txOut) return res.status(400).json({ success: false, error: `Payment amount mismatch: ${txOut.mismatch}` });

        const { payment, updatedSb } = txOut;
        if (updatedSb.userId) {
          prisma.notification.create({
            data: {
              title: '🎟️ Celebration Booking Confirmed!',
              message: `Pass #${updatedSb.ticketCode} confirmed! Paid: ₹${verifiedPaidAmount.toLocaleString('en-IN')}.${updatedSb.completionOtp ? ` Completion OTP: ${updatedSb.completionOtp}` : ''}`,
              targetRole: 'USER',
              type: 'BOOKING',
            },
          }).then(async (notif) => {
            await prisma.userNotification.create({ data: { userId: updatedSb.userId!, notificationId: notif.id, isRead: false } }).catch(() => { });
          }).catch(() => { });
        }
        if (updatedSb.partnerId) {
          prisma.notification.create({
            data: {
              title: '💰 Booking Confirmed & Paid!',
              message: `Pass #${updatedSb.ticketCode} for ${updatedSb.userName} on ${updatedSb.bookingDate} confirmed. Paid: ₹${verifiedPaidAmount.toLocaleString('en-IN')}.`,
              targetRole: 'PARTNER',
              type: 'IN_APP',
            },
          }).then(async (notif) => {
            await prisma.partnerNotification.create({ data: { partnerId: updatedSb.partnerId!, notificationId: notif.id, isRead: false } }).catch(() => { });
          }).catch(() => { });
        }

        return res.status(200).json({
          success: true,
          message: 'Section reservation payment verified and confirmed.',
          data: payment,
          booking: updatedSb,
        });
      }

      // Check standard Booking (partner venues & services created via bookSectionItem)
      const bkgRow = await prisma.booking.findUnique({ where: { id: targetId } });
      if (bkgRow) {
        return await confirmStandardBooking(bkgRow.id);
      }

      // Check LokSafariBooking
      const safRow = await prisma.lokSafariBooking.findUnique({ where: { id: targetId } });
      if (safRow) {
        const txOut = await prisma.$transaction(async (tx) => {
          const dup = await tx.payment.findFirst({ where: { razorpayPaymentId: razorpay_payment_id, status: 'CAPTURED' } });
          if (dup) return { duplicate: true as const };

          const saf = await tx.lokSafariBooking.findUnique({ where: { id: targetId } });
          if (!saf) return { notFound: true as const };
          if (!isEqualAmount(verifiedPaidAmount, saf.totalAmount, 1.0)) {
            return { mismatch: `Paid ₹${verifiedPaidAmount}, but expedition requires ₹${saf.totalAmount}.` };
          }
          if (saf.paymentStatus !== 'PAID' && Number(saf.walletDeducted || 0) > 0) {
            await consumePendingWalletTx(tx, saf.userId, Number(saf.walletDeducted), `Wallet used for LokSafari #${saf.ticketCode}`, saf.id);
          }
          const payment = await tx.payment.upsert({
            where: { razorpayPaymentId: razorpay_payment_id },
            create: {
              lokSafariBookingId: saf.id,
              amount: verifiedPaidAmount,
              currency: 'INR',
              status: 'CAPTURED',
              razorpayOrderId: razorpay_order_id,
              razorpayPaymentId: razorpay_payment_id,
              razorpaySignature: razorpay_signature || null,
              capturedAt: new Date(),
            },
            update: { lokSafariBookingId: saf.id, status: 'CAPTURED', amount: verifiedPaidAmount, capturedAt: new Date() },
          });
          const updatedSaf = await tx.lokSafariBooking.update({
            where: { id: saf.id },
            data: { status: 'CONFIRMED', paymentStatus: 'PAID' },
          });
          return { payment, updatedSaf };
        });

        if ('duplicate' in txOut) return res.status(400).json({ success: false, error: 'Duplicate payment rejected.' });
        if ('notFound' in txOut) return res.status(404).json({ success: false, error: 'LokSafari booking not found.' });
        if ('mismatch' in txOut) return res.status(400).json({ success: false, error: `Payment amount mismatch: ${txOut.mismatch}` });

        return res.status(200).json({
          success: true,
          message: 'LokSafari expedition payment verified and confirmed.',
          data: txOut.payment,
          booking: txOut.updatedSaf,
        });
      }

      // Check EventBooking
      const evRow = await prisma.eventBooking.findUnique({ where: { id: targetId } });
      if (evRow) {
        const txOut = await prisma.$transaction(async (tx) => {
          const dup = await tx.payment.findFirst({ where: { razorpayPaymentId: razorpay_payment_id, status: 'CAPTURED' } });
          if (dup) return { duplicate: true as const };

          if (!isEqualAmount(verifiedPaidAmount, evRow.totalAmount, 1.0)) {
            return { mismatch: `Paid ₹${verifiedPaidAmount}, but pass requires ₹${evRow.totalAmount}.` };
          }
          const payment = await tx.payment.upsert({
            where: { razorpayPaymentId: razorpay_payment_id },
            create: {
              eventBookingId: evRow.id,
              amount: verifiedPaidAmount,
              currency: 'INR',
              status: 'CAPTURED',
              razorpayOrderId: razorpay_order_id,
              razorpayPaymentId: razorpay_payment_id,
              razorpaySignature: razorpay_signature || null,
              capturedAt: new Date(),
            },
            update: { eventBookingId: evRow.id, status: 'CAPTURED', amount: verifiedPaidAmount, capturedAt: new Date() },
          });
          const updatedEv = await tx.eventBooking.update({
            where: { id: evRow.id },
            data: { status: 'CONFIRMED', paymentId: razorpay_payment_id },
          });
          if (evRow.status !== 'CONFIRMED') {
            const up = await tx.upcomingEvent.update({ where: { id: evRow.eventId }, data: { ticketsSold: { increment: evRow.ticketsCount } } });
            if (up.ticketsSold > up.totalTickets) throw new Error('EVENT_SOLD_OUT');
          }
          return { payment, updatedEv };
        });

        if ('duplicate' in txOut) return res.status(400).json({ success: false, error: 'Duplicate payment rejected.' });
        if ('mismatch' in txOut) return res.status(400).json({ success: false, error: `Payment amount mismatch: ${txOut.mismatch}` });
        return res.status(200).json({ success: true, message: 'Event pass payment verified.', data: txOut.payment, booking: txOut.updatedEv });
      }

      return res.status(404).json({ success: false, error: 'Associated booking not found.' });
    }

    // Generic payment verification fallback (authenticated only)
    const txGeneric = await prisma.$transaction(async (tx) => {
      const dup = await tx.payment.findFirst({ where: { razorpayPaymentId: razorpay_payment_id, status: 'CAPTURED' } });
      if (dup) return { duplicate: true as const };
      const payment = await tx.payment.upsert({
        where: { razorpayPaymentId: razorpay_payment_id },
        create: {
          amount: verifiedPaidAmount,
          currency: 'INR',
          status: 'CAPTURED',
          razorpayOrderId: razorpay_order_id,
          razorpayPaymentId: razorpay_payment_id,
          razorpaySignature: razorpay_signature || null,
          capturedAt: new Date(),
        },
        update: { status: 'CAPTURED', amount: verifiedPaidAmount, capturedAt: new Date() },
      });
      return { payment };
    });

    if ('duplicate' in txGeneric) return res.status(400).json({ success: false, error: 'Duplicate payment rejected.' });

    res.status(200).json({
      success: true,
      message: 'Payment verified and captured successfully.',
      data: txGeneric.payment,
    });
  } catch (error: any) {
    if (error?.message === 'WALLET_INSUFFICIENT_AT_CAPTURE') {
      return res.status(409).json({
        success: false,
        error: 'Wallet balance was used elsewhere before payment capture. Please contact support for assistance.',
      });
    }
    if (error?.message === 'EVENT_SOLD_OUT' || error?.message === 'SECTION_SLOTS_EXCEEDED') {
      return res.status(409).json({
        success: false,
        error: 'Selected tickets or slots sold out just before verification. Please contact support for refund.',
      });
    }
    console.error('Error verifying payment:', error);
    return sendSafeError(res, error, 'Payment verification failed.');
  }
};

// ==========================================
// ADMIN: Get All Payments (deduplicated)
// ==========================================
export const getAllPayments = async (_req: Request, res: Response) => {
  try {
    const [payments, sectionBookings] = await Promise.all([
      prisma.payment.findMany({
        include: {
          booking: {
            include: {
              user: { select: { name: true, email: true, phone: true } },
              venue: { select: { name: true } },
            },
          },
          events: true,
        },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.customSectionBooking.findMany({
        orderBy: { createdAt: 'desc' },
        include: {
          item: { select: { title: true, itemType: true } },
        },
      }).catch(() => []),
    ]);

    const linkedSectionIds = new Set(
      payments.map((p) => p.sectionBookingId).filter(Boolean) as string[]
    );

    const formattedPayments = payments.map((p) => ({
      id: p.id,
      razorpayId: p.razorpayPaymentId || p.razorpayOrderId || p.id,
      amount: p.amount > 0 ? p.amount : p.booking?.totalAmount || 0,
      status: p.status,
      capturedAt: p.capturedAt || p.createdAt,
      customerName: p.booking?.user?.name || 'Customer',
      customerPhone: p.booking?.user?.phone || 'N/A',
      customerEmail: p.booking?.user?.email || 'N/A',
      serviceName: p.booking?.venue?.name || (p.eventBookingId ? 'Event Pass' : p.sectionBookingId ? 'Celebration Package' : 'Venue Reservation'),
      bookingType: p.eventBookingId ? 'Event Pass' : p.sectionBookingId ? 'Section Booking' : 'Venue / Service',
      booking: p.booking,
      events: p.events,
    }));

    // Only emit legacy CustomSectionBooking rows that do NOT already have a Payment row
    const unlinkedSectionPayments = (sectionBookings || [])
      .filter((sb: any) => !linkedSectionIds.has(sb.id))
      .map((sb: any) => ({
        id: `sec_pay_${sb.id}`,
        razorpayId: sb.ticketCode || `pay_sec_${sb.id.slice(-6)}`,
        amount: sb.totalAmount || 0,
        status: sb.paymentStatus === 'PAID' ? 'CAPTURED' : sb.paymentStatus || 'CAPTURED',
        capturedAt: sb.createdAt,
        customerName: sb.userName || 'Guest',
        customerPhone: sb.userPhone || 'N/A',
        customerEmail: sb.userEmail || 'N/A',
        serviceName: sb.item?.title || 'Celebration Booking',
        bookingType: sb.itemType === 'TICKET' ? 'Ticket Pass' : 'Section Booking',
        booking: null,
        events: [],
      }));

    const allPayments = [...formattedPayments, ...unlinkedSectionPayments].sort(
      (a, b) => new Date(b.capturedAt).getTime() - new Date(a.capturedAt).getTime()
    );

    const isSuccess = (st: string) => {
      const s = String(st || '').toUpperCase();
      return s === 'CAPTURED' || s === 'SUCCESS' || s === 'PAID';
    };

    const successfulPayments = allPayments.filter((p) => isSuccess(p.status));
    const totalSuccessfulRevenue = successfulPayments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
    const refundedPayments = allPayments.filter((p) => String(p.status).toUpperCase() === 'REFUNDED');
    const totalRefundedAmount = refundedPayments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
    const createdCount = allPayments.filter((p) => ['CREATED', 'PENDING'].includes(String(p.status).toUpperCase())).length;

    res.status(200).json({
      success: true,
      data: allPayments,
      payments: allPayments,
      stats: {
        totalRevenue: totalSuccessfulRevenue,
        totalSuccessfulRevenue,
        successfulCount: successfulPayments.length,
        refundedCount: refundedPayments.length,
        totalRefundedAmount,
        createdCount,
        totalTransactions: allPayments.length,
      },
    });
  } catch (error) {
    console.error('Error fetching payments:', error);
    return sendSafeError(res, error, 'Failed to load payment records.');
  }
};

// ==========================================
// ADMIN: Reset & Prune Incomplete/Created Orders
// ==========================================
export const resetCreatedPayments = async (_req: Request, res: Response) => {
  try {
    const deletedPayments = await prisma.payment.deleteMany({
      where: { status: 'CREATED' },
    });

    const deletedBookings = await prisma.booking.deleteMany({
      where: {
        status: 'PENDING',
        paymentStatus: 'PENDING',
      },
    });

    res.status(200).json({
      success: true,
      message: `Successfully cleared ${deletedPayments.count} abandoned orders and ${deletedBookings.count} pending bookings.`,
      deletedPaymentsCount: deletedPayments.count,
      deletedBookingsCount: deletedBookings.count,
    });
  } catch (error) {
    console.error('Error resetting created payments:', error);
    return sendSafeError(res, error, 'Failed to clean incomplete orders.');
  }
};

// ==========================================
// ADMIN: Initiate Refund
// ==========================================
export const initiateRefund = async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const { amount, reason, gatewayRefund } = req.body;
  try {
    // Support synthetic section booking IDs (`sec_pay_<sbId>`) as well as Payment IDs
    const isSyntheticSection = id.startsWith('sec_pay_');
    let payment = !isSyntheticSection ? await prisma.payment.findUnique({ where: { id } }) : null;
    const sectionDirectId = isSyntheticSection ? id.replace(/^sec_pay_/, '') : payment?.sectionBookingId;

    if (!payment && !isSyntheticSection) {
      return res.status(404).json({ success: false, error: 'Payment not found' });
    }

    if (payment) {
      if (payment.status === 'REFUNDED') {
        return res.status(400).json({ success: false, error: 'This payment has already been refunded.' });
      }
      if (payment.status === 'CREATED' || payment.status === 'FAILED') {
        return res.status(400).json({ success: false, error: `Cannot refund a payment with status ${payment.status}.` });
      }
    }

    const maxAmount = payment ? payment.amount : 0;
    const refundAmount = amount !== undefined && amount !== '' ? roundCurrency(Number(amount)) : roundCurrency(maxAmount);
    if (!refundAmount || refundAmount <= 0 || (payment && refundAmount > payment.amount + 0.01)) {
      return res.status(400).json({
        success: false,
        error: `Refund amount must be between ₹1 and ₹${payment?.amount || 'total paid'}.`,
      });
    }

    let razorpayRefundId: string | undefined;
    if (gatewayRefund && payment?.razorpayPaymentId && process.env.NODE_ENV !== 'test') {
      try {
        const rzpRefund: any = await razorpayClient.payments.refund(payment.razorpayPaymentId, {
          amount: toPaise(refundAmount),
          notes: { reason: reason || 'Admin initiated refund' },
        });
        razorpayRefundId = rzpRefund?.id;
      } catch (rzpErr: any) {
        return res.status(502).json({
          success: false,
          error: `Razorpay refund failed: ${rzpErr?.message || 'Gateway error'}`,
        });
      }
    }

    const result = await prisma.$transaction(async (tx) => {
      let refund = null;
      if (payment) {
        refund = await tx.refund.create({
          data: {
            paymentId: payment.id,
            amount: refundAmount,
            reason: reason || 'Admin requested refund',
            status: 'PROCESSED',
            ...(razorpayRefundId ? { razorpayRefundId } : {}),
          },
        });
        await tx.payment.update({
          where: { id: payment.id },
          data: { status: 'REFUNDED' },
        });
      }

      if (payment?.bookingId) {
        const booking = await tx.booking.findUnique({ where: { id: payment.bookingId } });
        if (booking) {
          await tx.booking.update({
            where: { id: booking.id },
            data: {
              status: 'CANCELLED',
              paymentStatus: 'REFUNDED',
              refundedAmount: refundAmount,
              cancellationReason: reason || 'Admin Refund',
              cancelledBy: 'ADMIN',
              cancelledAt: new Date(),
              lockedUntil: null,
            },
          });
          if (!gatewayRefund && booking.userId) {
            const u = await tx.user.update({
              where: { id: booking.userId },
              data: { walletBalance: { increment: refundAmount } },
              select: { walletBalance: true },
            });
            await tx.walletTransaction.create({
              data: {
                userId: booking.userId,
                type: 'CREDIT',
                amount: refundAmount,
                balanceAfter: u.walletBalance,
                reason: `Admin refund for booking #${booking.ticketId || booking.id}`,
                referenceId: booking.id,
              },
            });
          }
        }
      }

      if (sectionDirectId) {
        const sb = await tx.customSectionBooking.findUnique({ where: { id: sectionDirectId } });
        if (sb) {
          await tx.customSectionBooking.update({
            where: { id: sb.id },
            data: {
              status: 'CANCELLED',
              paymentStatus: 'REFUNDED',
              refundedAmount: refundAmount,
              cancellationReason: reason || 'Admin Refund',
              cancelledAt: new Date(),
            },
          });
          if (sb.itemId) {
            const it = await tx.customSectionItem.findUnique({ where: { id: sb.itemId }, select: { bookedSlots: true } });
            if (it && it.bookedSlots > 0) {
              await tx.customSectionItem.update({
                where: { id: sb.itemId },
                data: { bookedSlots: Math.max(0, it.bookedSlots - Math.max(1, sb.quantity || 1)) },
              });
            }
          }
          if (!gatewayRefund && sb.userId) {
            const u = await tx.user.update({
              where: { id: sb.userId },
              data: { walletBalance: { increment: refundAmount } },
              select: { walletBalance: true },
            });
            await tx.walletTransaction.create({
              data: {
                userId: sb.userId,
                type: 'CREDIT',
                amount: refundAmount,
                balanceAfter: u.walletBalance,
                reason: `Admin refund for section pass #${sb.ticketCode}`,
                referenceId: sb.id,
              },
            });
          }
        }
      }

      await tx.financialLedger.create({
        data: {
          type: 'DEBIT',
          entityId: payment?.id || sectionDirectId || id,
          entityType: 'REFUND',
          amount: refundAmount,
          description: `Refund processed (₹${refundAmount}). Reason: ${reason || 'Requested'}`,
        },
      });

      return { refund };
    });

    logAdminActivity(
      'REFUND_INITIATED',
      `Refund Processed: ₹${refundAmount}`,
      `Admin initiated refund of ₹${refundAmount} for payment ${id}. Reason: ${reason || 'Customer requested refund'}`,
      { paymentId: id, amount: refundAmount, reason, razorpayRefundId },
      'INFO'
    ).catch(() => { });

    res.status(200).json({ success: true, message: 'Refund processed successfully', refund: result.refund });
  } catch (error) {
    console.error('Error initiating refund:', error);
    return sendSafeError(res, error, 'Refund processing failed.');
  }
};
