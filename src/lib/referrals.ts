import { prisma } from '@/lib/prisma'
import { Prisma } from '@prisma/client'
import {
  getSettings,
  settingFlag,
  settingNumber,
  type AdminSettings,
} from '@/lib/admin/settings'
import { writeAuditLog } from '@/lib/audit'

export interface ReferralCredit {
  /** The referrer that earned the reward, when one was found. */
  referrerId: string | null
  /** The customer whose purchase triggered the reward. */
  friendId: string
  /** The reward that was credited, in Naira. */
  amount: number
  /** True when the purchase was the friend's first. */
  firstPurchase: boolean
  /** True when the reward was skipped (disabled / not referred / capped). */
  skipped: boolean
}

const skippedCredit: ReferralCredit = {
  referrerId: null,
  friendId: '',
  amount: 0,
  firstPurchase: false,
  skipped: true,
}

/**
 * Credits the reward a referred customer has earned for their referrer.
 *
 * The rules come from the admin settings (see `src/lib/admin/settings.ts`):
 *
 *   - `referral.enabled` turns the program off without a code change.
 *   - `referral.firstBonus` is paid once, when the friend makes their first
 *     purchase.
 *   - `referral.commissionPct` is the percentage of the profit that is paid
 *     on every later purchase.
 *   - `referral.monthlyCap` is the maximum paid to one referrer per month.
 *   - `referral.whoCanEarn` limits the program to agents when set so.
 *
 * The caller passes the purchase amount and, when it is known, the provider
 * cost so the commission can be computed on the profit rather than the sale
 * price.
 */
export async function creditReferralForPurchase(input: {
  buyerId: string
  /** Unique reference of the completed purchase transaction. */
  transactionRef: string
  /** Price charged for the purchase, in Naira (positive). */
  amount: number
  /** Provider cost for the purchase, in Naira. Profit = amount - cost. */
  cost?: number | null
}): Promise<ReferralCredit> {
  const settings: AdminSettings = await getSettings()
  if (!settingFlag(settings, 'referral.enabled')) {
    return { ...skippedCredit, friendId: input.buyerId }
  }

  const buyer = await prisma.user.findUnique({
    where: { id: input.buyerId },
    select: { referredBy: true, fullName: true },
  })
  const referrerCode = buyer?.referredBy
  if (!referrerCode) {
    return { ...skippedCredit, friendId: input.buyerId }
  }

  const referrer = await prisma.user.findUnique({
    where: { referralCode: referrerCode },
    select: { id: true, fullName: true, role: true },
  })
  if (!referrer) {
    return { ...skippedCredit, friendId: input.buyerId }
  }

  // The program is audience gated: agents only means only agents earn.
  if (settings['referral.whoCanEarn'] === 'Agents only' && referrer.role !== 'Agent') {
    return { ...skippedCredit, friendId: input.buyerId }
  }

  const result = await prisma.$transaction(async (tx) => {
    // Serialize rewards for a referrer so the first-purchase bonus and
    // monthly cap are consistent across concurrent purchases.
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${referrer.id} FOR UPDATE`

    const alreadyRewarded = await tx.referralReward.findUnique({
      where: { transactionRef: input.transactionRef },
    })
    if (alreadyRewarded) {
      return {
        referrerId: referrer.id,
        friendId: input.buyerId,
        amount: 0,
        firstPurchase: alreadyRewarded.firstPurchase,
        skipped: true,
      }
    }

    const existing = await tx.referral.findFirst({
      where: { referrerId: referrer.id, friendId: input.buyerId },
    })
    const firstReward = await tx.referralReward.findFirst({
      where: {
        referrerId: referrer.id,
        friendId: input.buyerId,
        firstPurchase: true,
        reversedAt: null,
      },
    })
    const firstPurchase = !firstReward
    const profit = Math.max(0, input.amount - (input.cost ?? 0))
    const reward = firstPurchase
      ? Math.max(0, settingNumber(settings, 'referral.firstBonus'))
      : Math.max(
          0,
          Math.floor((profit * settingNumber(settings, 'referral.commissionPct')) / 100)
        )

    const monthStart = new Date()
    monthStart.setDate(1)
    monthStart.setHours(0, 0, 0, 0)
    const monthEarnings = await tx.referralReward.aggregate({
      where: {
        referrerId: referrer.id,
        reversedAt: null,
        createdAt: { gte: monthStart },
      },
      _sum: { amount: true },
    })
    const paidThisMonth = monthEarnings._sum?.amount ?? 0
    const cap = settingNumber(settings, 'referral.monthlyCap')
    const payout = Math.min(reward, Math.max(0, cap - paidThisMonth))

    await tx.referralReward.create({
      data: {
        transactionRef: input.transactionRef,
        referrerId: referrer.id,
        friendId: input.buyerId,
        amount: payout,
        firstPurchase,
      },
    })

    if (existing) {
      await tx.referral.update({
        where: { id: existing.id },
        data: { earned: { increment: payout }, friendStatus: 'Active' },
      })
    } else {
      await tx.referral.create({
        data: {
          referrerId: referrer.id,
          friendId: input.buyerId,
          friendName: buyer.fullName,
          friendStatus: 'Active',
          earned: payout,
        },
      })
    }

    if (payout > 0) {
      await tx.user.update({
        where: { id: referrer.id },
        // The bonus is immediately spendable: both the display counter and
        // the wallet balance move in the same transaction.
        data: {
          referralBonus: { increment: payout },
          balance: { increment: payout },
        },
      })
    }

    return {
      referrerId: referrer.id,
      friendId: input.buyerId,
      amount: payout,
      firstPurchase,
      skipped: payout <= 0,
    }
  })

  if (result.amount > 0) {
    await writeAuditLog({
      actorType: 'system',
      actorId: referrer.id,
      customerId: input.buyerId,
      transactionRef: input.transactionRef,
      eventType: 'referral.reward',
      outcome: 'success',
      metadata: {
        referrerId: referrer.id,
        payout: result.amount,
        firstPurchase: result.firstPurchase,
      },
    })
  }

  return result
}

/** Reverses any referral reward attached to a purchase in the refund transaction. */
export async function reverseReferralForPurchase(
  tx: Prisma.TransactionClient,
  transactionRef: string
): Promise<{ amount: number; referrerId: string; friendId: string } | null> {
  const reward = await tx.referralReward.findUnique({
    where: { transactionRef },
  })
  if (!reward || reward.reversedAt) return null

  const reversedAt = new Date()
  const update = await tx.referralReward.updateMany({
    where: { id: reward.id, reversedAt: null },
    data: { reversedAt },
  })
  if (update.count !== 1) return null

  if (reward.amount > 0) {
    await tx.user.update({
      where: { id: reward.referrerId },
      data: {
        referralBonus: { decrement: reward.amount },
        balance: { decrement: reward.amount },
      },
    })

    const referral = await tx.referral.findFirst({
      where: { referrerId: reward.referrerId, friendId: reward.friendId },
    })
    if (referral) {
      const remainingRewards = await tx.referralReward.count({
        where: {
          referrerId: reward.referrerId,
          friendId: reward.friendId,
          reversedAt: null,
        },
      })
      await tx.referral.update({
        where: { id: referral.id },
        data: {
          earned: { decrement: reward.amount },
          ...(remainingRewards === 0 ? { friendStatus: 'Pending' } : {}),
        },
      })
    }
  }

  return {
    amount: reward.amount,
    referrerId: reward.referrerId,
    friendId: reward.friendId,
  }
}
