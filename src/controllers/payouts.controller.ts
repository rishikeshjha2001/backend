import { Request, Response } from 'express';
import prisma from '../lib/prisma';
import { sendSafeError } from '../utils/prismaErrors';

export const getAllPayouts = async (_req: Request, res: Response) => {
  try {
    const payouts = await prisma.payout.findMany({
      include: {
        partner: {
          select: {
            id: true,
            hlpId: true,
            name: true,
            businessName: true,
            phone: true,
            email: true,
            bankAccount: true,
            bankIfsc: true,
            referralCode: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    const formatted = payouts.map((p) => ({
      ...p,
      partnerName: p.partner?.businessName || p.partner?.name || 'Partner',
      partnerHlpId: p.partner?.hlpId || null,
    }));

    res.json({ success: true, data: formatted, payouts: formatted });
  } catch (error) {
    console.error('Error fetching payouts:', error);
    return sendSafeError(res, error, 'Failed to fetch payouts.');
  }
};

export const processPayout = async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const referenceId = req.body?.referenceId ? String(req.body.referenceId).trim() : undefined;
  try {
    const result = await prisma.$transaction(async (tx) => {
      const existing = await tx.payout.findUnique({ where: { id } });
      if (!existing) {
        return { notFound: true as const };
      }
      if (existing.status === 'PROCESSED') {
        return { alreadyProcessed: true as const, payout: existing };
      }

      const updated = await tx.payout.update({
        where: { id },
        data: {
          status: 'PROCESSED',
          settlementDate: new Date(),
          ...(referenceId ? { referenceId } : {}),
        },
      });

      // Debit partner withdrawable walletBalance upon payout settlement when balance permits
      const partnerUpdate = await tx.partner.updateMany({
        where: { id: existing.partnerId, walletBalance: { gte: existing.amount } },
        data: { walletBalance: { decrement: existing.amount } },
      });

      if (partnerUpdate.count > 0) {
        const partnerAfter = await tx.partner.findUnique({
          where: { id: existing.partnerId },
          select: { walletBalance: true },
        });
        await (tx as any).walletTransaction.create({
          data: {
            partnerId: existing.partnerId,
            type: 'DEBIT',
            amount: existing.amount,
            balanceAfter: partnerAfter?.walletBalance ?? null,
            reason: `Bank settlement processed (${referenceId || existing.id})`,
            referenceId: existing.id,
          },
        }).catch(() => {});
      }

      await tx.financialLedger.create({
        data: {
          type: 'DEBIT',
          entityId: existing.id,
          entityType: 'PAYOUT',
          amount: existing.amount,
          description: `Partner bank payout settled (${referenceId || existing.id})`,
        },
      });

      return { payout: updated };
    });

    if ('notFound' in result) {
      return res.status(404).json({ success: false, error: 'Payout record not found.' });
    }
    if ('alreadyProcessed' in result) {
      return res.status(409).json({ success: false, error: 'This payout has already been processed.', payout: result.payout });
    }

    res.json({ success: true, message: 'Payout processed successfully.', payout: result.payout, data: result.payout });
  } catch (error) {
    console.error('Error processing payout:', error);
    return sendSafeError(res, error, 'Failed to process payout.');
  }
};
