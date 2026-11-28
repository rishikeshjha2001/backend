import prisma from '../lib/prisma';
import { PARTNER_COMMISSION_PERCENT } from '../services/pricing.service';
import { roundCurrency, toRupees } from '../utils/money';

export const PLATFORM_FEE_PERCENTAGE = PARTNER_COMMISSION_PERCENT; // 5% platform partner commission

/**
 * Atomic payment capture & partner payout allocation invoked by Razorpay webhook or payment reconciliation.
 */
export const processBookingPayment = async (
  bookingId: string,
  razorpayPaymentId: string,
  amountInPaise: number,
  razorpayOrderId?: string
) => {
  return await prisma.$transaction(async (tx) => {
    const existingCaptured = await tx.payment.findFirst({
      where: { razorpayPaymentId, status: 'CAPTURED' },
    });
    if (existingCaptured) {
      const existingBooking = await tx.booking.findUnique({ where: { id: bookingId }, include: { partner: true } });
      return { booking: existingBooking, payment: existingCaptured, payout: null, alreadyProcessed: true };
    }

    const booking = await tx.booking.findUnique({
      where: { id: bookingId },
      include: { partner: true },
    });

    if (!booking) throw new Error('Booking not found');

    const totalAmountRs = toRupees(amountInPaise);

    // Deduct pending wallet portion atomically if booking hasn't captured yet and walletDeducted > 0
    const pendingWallet = Number((booking as any).walletDeducted || 0);
    if (booking.paymentStatus !== 'CAPTURED' && pendingWallet > 0 && booking.userId) {
      const updatedUser = await tx.user.updateMany({
        where: { id: booking.userId, walletBalance: { gte: pendingWallet } },
        data: { walletBalance: { decrement: pendingWallet } },
      });
      if (updatedUser.count > 0) {
        const freshUser = await tx.user.findUnique({ where: { id: booking.userId }, select: { walletBalance: true } });
        await (tx as any).walletTransaction.create({
          data: {
            userId: booking.userId,
            type: 'DEBIT',
            amount: pendingWallet,
            balanceAfter: freshUser?.walletBalance ?? null,
            reason: `Wallet used for booking #${booking.ticketId || booking.id}`,
            referenceId: booking.id,
          },
        }).catch(() => {});
      }
    }

    const payment = await tx.payment.upsert({
      where: { razorpayPaymentId },
      create: {
        bookingId,
        amount: totalAmountRs,
        currency: 'INR',
        status: 'CAPTURED',
        ...(razorpayOrderId ? { razorpayOrderId } : {}),
        razorpayPaymentId,
        capturedAt: new Date(),
      },
      update: {
        bookingId,
        amount: totalAmountRs,
        status: 'CAPTURED',
        capturedAt: new Date(),
      },
    });

    const updatedBooking = await tx.booking.update({
      where: { id: bookingId },
      data: {
        status: booking.status === 'COMPLETED' ? 'COMPLETED' : 'CONFIRMED',
        paymentStatus: 'CAPTURED',
        razorpayPaymentId,
        ...(razorpayOrderId ? { razorpayOrderId } : {}),
        lockedUntil: null,
      },
      include: { partner: true },
    });

    await tx.bookingEvent.create({
      data: {
        bookingId,
        eventType: 'PAYMENT_CAPTURED',
        description: `Payment of ₹${totalAmountRs} captured successfully via Razorpay (${razorpayPaymentId})`,
      },
    });

    const grossValue = Number((booking as any).fullAmount || booking.baseAmount || totalAmountRs);
    const commissionFee = roundCurrency((grossValue * PLATFORM_FEE_PERCENTAGE) / 100);
    const partnerPayable = Math.max(0, roundCurrency(grossValue - commissionFee));

    await tx.financialLedger.create({
      data: {
        type: 'CREDIT',
        entityId: bookingId,
        entityType: 'BOOKING',
        amount: totalAmountRs,
        description: `Customer online payment captured for booking ${booking.ticketId || bookingId}`,
      },
    });

    return { booking: updatedBooking, payment, partnerPayable, commissionFee };
  });
};
