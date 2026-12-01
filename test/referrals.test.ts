import { prisma } from '@/lib/prisma'
import { creditReferralForPurchase } from '@/lib/referrals'
import { createUser, freshDatabase } from './helpers/db'

beforeEach(async () => {
  await freshDatabase()
})

test('a concurrent retry of one completed purchase pays referral reward once', async () => {
  const referrer = await createUser({ phone: '08011111111' })
  const buyer = await createUser({
    phone: '08022222222',
    referredBy: referrer.referralCode,
  })
  const ref = 'DN-REFERRAL-1'
  await prisma.transaction.create({
    data: {
      userId: buyer.id,
      title: 'Data Purchase',
      subtitle: 'MTN 1GB - 30 Days',
      amount: -300,
      status: 'Successful',
      phone: buyer.phone,
      ref,
      typeKey: 'd',
    },
  })

  const results = await Promise.all([
    creditReferralForPurchase({
      buyerId: buyer.id,
      transactionRef: ref,
      amount: 300,
      cost: 200,
    }),
    creditReferralForPurchase({
      buyerId: buyer.id,
      transactionRef: ref,
      amount: 300,
      cost: 200,
    }),
  ])

  expect(results.reduce((total, result) => total + result.amount, 0)).toBe(100)
  expect((await prisma.user.findUnique({ where: { id: referrer.id } }))?.referralBonus).toBe(100)
  expect(await prisma.referralReward.count({ where: { transactionRef: ref } })).toBe(1)
  expect((await prisma.referral.findFirst({ where: { friendId: buyer.id } }))?.earned).toBe(100)
})
