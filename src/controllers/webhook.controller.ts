import { Request, Response } from 'express';
import prisma from '../lib/prisma';
import { verifyRazorpaySignature } from '../services/razorpay.service';
import { processBookingPayment } from '../services/ledger.service';
import { toRupees } from '../utils/money';

export const handleRazorpayWebhook = async (req: Request, res: Response) => {
  try {
    const rawBuffer = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}));
    const rawBodyString = rawBuffer.toString('utf8');
    const signature = req.headers['x-razorpay-signature'] as string;

    const isValid = verifyRazorpaySignature(rawBodyString, signature);
    if (!isValid) {
      return res.status(400).json({ success: false, error: 'Invalid webhook signature' });
    }

    const rawBody = typeof req.body === 'object' && !Buffer.isBuffer(req.body)
      ? req.body
      : JSON.parse(rawBodyString);

    const { event, payload } = rawBody;
    const paymentEntity = payload?.payment?.entity;
    const paymentId: string | undefined = paymentEntity?.id;
    const orderId: string | undefined = paymentEntity?.order_id;
    const notes: Record<string, any> = paymentEntity?.notes || {};

    if (paymentId) {
      const existingEvent = await prisma.paymentEvent.findFirst({
        where: {
          payment: { razorpayPaymentId: paymentId },
          status: event,
        },
      });
      if (existingEvent) {
        return res.status(200).json({ success: true, message: 'Event already processed' });
      }
    }

    const purpose = String(notes.purpose || '').toUpperCase();
    const targetId = String(notes.targetId || notes.bookingId || '').trim();

    switch (event) {
      case 'payment.captured': {
        const amountRs = toRupees(Number(paymentEntity?.amount || 0));

        if ((purpose === 'BOOKING' || notes.bookingId) && (targetId || notes.bookingId)) {
          const bId = String(notes.bookingId || targetId);
          await processBookingPayment(bId, paymentId!, Number(paymentEntity.amount || 0), orderId);
        } else if (purpose === 'EVENT' && targetId) {
          await prisma.$transaction(async (tx) => {
            const eb = await tx.eventBooking.findUnique({ where: { id: targetId } });
            if (!eb || eb.status === 'CONFIRMED') return;
            await tx.payment.upsert({
              where: { razorpayPaymentId: paymentId! },
              create: {
                eventBookingId: eb.id,
                amount: amountRs,
                currency: 'INR',
                status: 'CAPTURED',
                razorpayOrderId: orderId || null,
                razorpayPaymentId: paymentId!,
                capturedAt: new Date(),
              },
              update: {
                eventBookingId: eb.id,
                status: 'CAPTURED',
                amount: amountRs,
                capturedAt: new Date(),
              },
            });
            await tx.eventBooking.update({
              where: { id: eb.id },
              data: { status: 'CONFIRMED', paymentId: paymentId! },
            });
            await tx.upcomingEvent.update({
              where: { id: eb.eventId },
              data: { ticketsSold: { increment: eb.ticketsCount } },
            });
          });
        } else if (purpose === 'SECTION' && targetId) {
          const bookingRow = await prisma.booking.findUnique({ where: { id: targetId } });
          if (bookingRow) {
            await processBookingPayment(targetId, paymentId!, Number(paymentEntity.amount || 0), orderId);
          } else {
            await prisma.$transaction(async (tx) => {
              const sb = await (tx as any).customSectionBooking.findUnique({ where: { id: targetId } });
              if (sb && sb.status !== 'CONFIRMED') {
                await tx.payment.upsert({
                  where: { razorpayPaymentId: paymentId! },
                  create: {
                    sectionBookingId: sb.id,
                    amount: amountRs,
                    currency: 'INR',
                    status: 'CAPTURED',
                    razorpayOrderId: orderId || null,
                    razorpayPaymentId: paymentId!,
                    capturedAt: new Date(),
                  },
                  update: {
                    sectionBookingId: sb.id,
                    status: 'CAPTURED',
                    amount: amountRs,
                    capturedAt: new Date(),
                  },
                });
                await (tx as any).customSectionBooking.update({
                  where: { id: sb.id },
                  data: { status: 'CONFIRMED', paymentStatus: 'PAID', lockedUntil: null },
                });
                await (tx as any).customSectionItem.update({
                  where: { id: sb.itemId },
                  data: { bookedSlots: { increment: Math.max(1, Number(sb.quantity || 1)) } },
                });
              }
            });
          }
        } else if (notes.subscriptionForPartnerId || (notes.partnerId && String(notes.purpose || '').includes('Server'))) {
          const pId = String(notes.subscriptionForPartnerId || notes.partnerId);
          const oneMonth = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
          await prisma.partnerSubscription.updateMany({
            where: { partnerId: pId, status: 'PENDING' },
            data: {
              status: 'ACTIVE',
              razorpayPaymentId: paymentId || null,
              startDate: new Date(),
              endDate: oneMonth,
            },
          });
          await prisma.partner.update({
            where: { id: pId },
            data: { subscriptionStatus: 'ACTIVE', subscriptionEnd: oneMonth },
          }).catch(() => {});
        }
        break;
      }

      case 'payment.failed': {
        const bId = String(notes.bookingId || (purpose === 'BOOKING' ? targetId : '') || '').trim();
        if (bId) {
          // Only mark FAILED if not already confirmed by an earlier successful payment
          await prisma.booking.updateMany({
            where: { id: bId, status: 'PENDING', paymentStatus: 'PENDING' },
            data: { status: 'CANCELLED', paymentStatus: 'FAILED', lockedUntil: null },
          });
        } else if (notes.subscriptionForPartnerId) {
          await prisma.partnerSubscription.updateMany({
            where: { partnerId: String(notes.subscriptionForPartnerId), status: 'PENDING' },
            data: { status: 'FAILED' },
          });
        }
        break;
      }

      case 'refund.processed': {
        const refundId = payload.refund?.entity?.id;
        if (refundId) {
          await prisma.refund.updateMany({
            where: { razorpayRefundId: refundId },
            data: { status: 'PROCESSED' },
          });
        }
        break;
      }

      default:
        console.log(`Unhandled webhook event: ${event}`);
    }

    if (paymentId) {
      const dbPayment = await prisma.payment.findUnique({ where: { razorpayPaymentId: paymentId } });
      if (dbPayment) {
        await prisma.paymentEvent.create({
          data: {
            paymentId: dbPayment.id,
            status: event,
            payload: rawBody,
          },
        }).catch(() => {});
      }
    }

    res.status(200).json({ success: true });
  } catch (error: any) {
    console.error('Webhook error:', error);
    res.status(500).json({ success: false, error: 'Webhook processing failed' });
  }
};
