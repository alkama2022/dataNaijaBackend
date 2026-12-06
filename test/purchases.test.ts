// Tests for buying a data bundle.
//
// These cover the three money bugs that were found before release:
// the client could choose the price, the wallet could go negative when
// two purchases arrived together, and two purchases in the same
// millisecond could collide on the reference.

import { prisma } from '@/lib/prisma'
import {
  PurchaseError,
  generateReference,
  purchaseDataBundle,
  resolveBundle,
  type PurchaseInput,
} from '@/lib/purchases'
import { createCustomerPriceQuote, PricingError } from '@/lib/pricing'
import type { DataProvider } from '@/lib/auto_buy/provider'
import { POST as purchase } from '@/app/api/purchase/route'
import { POST as reconcilePurchase } from '@/app/api/purchase/reconcile/route'
import { authHeader, jsonRequest } from './helpers/request'
import { createUser, freshDatabase } from './helpers/db'
import { refundHeldOrder } from '@/lib/admin/orders'

const BASE = 'http://localhost:3000'

beforeEach(async () => {
  await freshDatabase()
  process.env.DATA_PROVIDER_NAME = 'test-supplier'
  const provider = await prisma.provider.create({
    data: {
      name: process.env.DATA_PROVIDER_NAME,
      adapterKey: 'generic-http-v1',
      isActive: true,
      baseUrl: 'http://provider.test',
      apiKeyEnv: 'DATA_PROVIDER_API_KEY',
    },
  })
  await prisma.pricingRule.create({
    data: {
      scope: 'GLOBAL',
      scopeKey: 'global',
      fixedProfit: 30,
      minimumProfit: 30,
    },
  })
  const plans = await prisma.dataPlan.findMany()
  for (const plan of plans) {
    await prisma.providerPlanCost.create({
      data: {
        providerId: provider.id,
        planId: plan.id,
        cost: plan.price - 30,
        fee: 0,
        source: 'live',
        availability: 'available',
        lastVerifiedAt: new Date(),
      },
    })
  }
})

async function purchaseWithQuote(
  input: Omit<PurchaseInput, 'quoteId' | 'priceResolver'>
) {
  const plans = await prisma.dataPlan.findMany({
    where: { network: { name: input.network } },
    include: { network: true },
  })
  const wanted = input.type.trim().toLowerCase()
  const plan =
    (input.planId
      ? plans.find((candidate) => candidate.id === input.planId)
      : plans.find(
          (candidate) =>
            (!input.dataType ||
              candidate.type.toLowerCase() ===
                input.dataType.trim().toLowerCase()) &&
            [
              candidate.gb.toLowerCase(),
              `${candidate.gb} - ${candidate.days}`.toLowerCase(),
              `${candidate.type} ${candidate.gb} - ${candidate.days}`.toLowerCase(),
            ].includes(wanted)
        )) ?? plans[0]
  if (!plan) throw new Error('Purchase test plan was not seeded.')

  const { quote } = await createCustomerPriceQuote({
    userId: input.userId,
    planId: plan.id,
  })
  await prisma.user.update({
    where: { id: input.userId },
    data: { kycVerified: true },
  })

  return await purchaseDataBundle({
    ...input,
    quoteId: quote.id,
    priceResolver: async (bundle) => {
      const current = await prisma.providerPlanCost.findUnique({
        where: {
          providerId_planId: {
            providerId: quote.providerId,
            planId: bundle.planId!,
          },
        },
      })
      if (!current) throw new Error('Purchase test provider cost is missing.')
      return {
        available: true,
        providerCost: current.cost,
        fee: current.fee,
        currency: 'NGN',
        planId: bundle.planId!,
        verifiedAt: new Date(),
        responseMs: 1,
        error: null,
      }
    },
  })
}

describe('quotes determine the purchase price', () => {
  test('the price the client sends is ignored', async () => {
    const user = await createUser({ balance: 5000 })

    await purchaseWithQuote({
      userId: user.id,
      network: 'MTN',
      type: '1GB - 30 Days',
      dataType: 'SME',
      // A client that tries to pay a naira for a three hundred naira bundle.
      price: 1,
      phone: '08012345678',
    } as never)

    const updated = await prisma.user.findUnique({ where: { id: user.id } })
    expect(updated?.balance).toBe(4700)

    const transactions = await prisma.transaction.findMany({
      where: { userId: user.id },
    })
    expect(transactions).toHaveLength(1)
    expect(transactions[0].amount).toBe(-300)
  })

  test('the route ignores the price the client sends too', async () => {
    const user = await createUser({ balance: 5000 })
    const headers = await authHeader(user.id)

    const response = await purchase(
      jsonRequest(
        'POST',
        `${BASE}/api/purchase`,
        { network: 'MTN', type: '1GB - 30 Days', dataType: 'SME', price: 1, phone: '08012345678' },
        headers
      )
    )

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.details.quoteId).toBeDefined()
    expect((await prisma.user.findUnique({ where: { id: user.id } }))?.balance).toBe(5000)
  })

  test('a bundle that is not in the catalogue is refused', async () => {
    const user = await createUser({ balance: 5000 })

    await expect(
      purchaseWithQuote({
        userId: user.id,
        network: 'MTN',
        type: '99GB',
        phone: '08012345678',
      })
    ).rejects.toThrow(PurchaseError)

    const updated = await prisma.user.findUnique({ where: { id: user.id } })
    expect(updated?.balance).toBe(5000)
  })

  test('a disabled plan is refused', async () => {
    const plan = await prisma.dataPlan.findFirst({ where: { gb: '1GB' } })
    await prisma.dataPlan.update({
      where: { id: plan!.id },
      data: { isActive: false },
    })

    const user = await createUser({ balance: 5000 })
    await expect(
      purchaseWithQuote({
        userId: user.id,
        network: 'MTN',
        type: '1GB - 30 Days',
        dataType: 'SME',
        phone: '08012345678',
      })
    ).rejects.toThrow(PricingError)

    const updated = await prisma.user.findUnique({ where: { id: user.id } })
    expect(updated?.balance).toBe(5000)
  })

  test('a bundle is found by its plan id as well', async () => {
    const plan = await prisma.dataPlan.findFirst({
      where: { gb: '2GB' },
    })
    const resolved = await resolveBundle({
      network: 'MTN',
      type: 'anything',
      dataType: 'SME',
      planId: plan!.id,
    })
    expect(resolved?.id).toBe(plan!.id)
  })
})

describe('the wallet never goes negative', () => {
  test('two purchases at the same time cannot overdraw the wallet', async () => {
    // Enough for one bundle, not two.
    const user = await createUser({ balance: 500 })

    const results = await Promise.allSettled([
      purchaseWithQuote({
        userId: user.id,
        network: 'MTN',
        type: '1GB - 30 Days',
        dataType: 'SME',
        phone: '08012345678',
      }),
      purchaseWithQuote({
        userId: user.id,
        network: 'MTN',
        type: '1GB - 30 Days',
        dataType: 'SME',
        phone: '08012345678',
      }),
    ])

    const fulfilled = results.filter((result) => result.status === 'fulfilled')
    const rejected = results.filter((result) => result.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)

    const updated = await prisma.user.findUnique({ where: { id: user.id } })
    expect(updated!.balance).toBe(200)
    expect(updated!.balance).toBeGreaterThanOrEqual(0)

    const transactions = await prisma.transaction.findMany({
      where: { userId: user.id },
    })
    expect(transactions).toHaveLength(1)
  })

  test('many purchases at the same time still only charge what fits', async () => {
    const user = await createUser({ balance: 1000 })

    await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        purchaseWithQuote({
          userId: user.id,
          network: 'MTN',
          type: '1GB - 30 Days',
          dataType: 'SME',
          phone: '08012345678',
        })
      )
    )

    const updated = await prisma.user.findUnique({ where: { id: user.id } })
    expect(updated!.balance).toBe(100)
    expect(updated!.balance).toBeGreaterThanOrEqual(0)

    const transactions = await prisma.transaction.findMany({
      where: { userId: user.id },
    })
    expect(transactions).toHaveLength(3)
  })

  test('a purchase the customer cannot afford does not touch the wallet', async () => {
    const user = await createUser({ balance: 100 })

    await expect(
      purchaseWithQuote({
        userId: user.id,
        network: 'MTN',
        type: '1GB - 30 Days',
        dataType: 'SME',
        phone: '08012345678',
      })
    ).rejects.toThrow(/Not enough balance/)

    const updated = await prisma.user.findUnique({ where: { id: user.id } })
    expect(updated?.balance).toBe(100)

    const transactions = await prisma.transaction.findMany({
      where: { userId: user.id },
    })
    expect(transactions).toHaveLength(0)
  })
})

describe('the reference never collides', () => {
  test('two references made in the same millisecond are different', () => {
    const refs = Array.from({ length: 200 }, () => generateReference())
    expect(new Set(refs).size).toBe(200)
  })

  test('two purchases in the same millisecond both succeed', async () => {
    const user = await createUser({ balance: 5000 })

    const results = await Promise.all([
      purchaseWithQuote({
        userId: user.id,
        network: 'MTN',
        type: '1GB - 30 Days',
        dataType: 'SME',
        phone: '08012345678',
      }),
      purchaseWithQuote({
        userId: user.id,
        network: 'MTN',
        type: '1GB - 30 Days',
        dataType: 'SME',
        phone: '08012345678',
      }),
    ])

    expect(results[0].transaction.ref).not.toBe(results[1].transaction.ref)
    expect(results[0].transaction.id).not.toBe(results[1].transaction.id)
  })
})

describe('a repeated request is not charged twice', () => {
  test('the customer can reconcile an order by its transaction reference', async () => {
    const user = await createUser({ balance: 4700, kycVerified: true })
    const plan = await prisma.dataPlan.findFirst({
      where: { network: { name: 'MTN' }, gb: '1GB', type: 'SME' },
    })
    const transaction = await prisma.transaction.create({
      data: {
        userId: user.id,
        title: 'Data Purchase',
        subtitle: 'MTN 1GB - 30 Days',
        amount: -300,
        status: 'Pending',
        phone: user.phone,
        ref: 'DN-PENDING-RECONCILE',
        typeKey: 'd',
        planId: plan!.id,
      },
    })

    const response = await reconcilePurchase(
      jsonRequest(
        'POST',
        `${BASE}/api/purchase/reconcile`,
        { reference: transaction.ref },
        await authHeader(user.id)
      )
    )

    expect(response.status).toBe(202)
    expect((await response.json()).transaction.status).toBe('Pending')
    expect((await prisma.user.findUnique({ where: { id: user.id } }))?.balance).toBe(4700)
    expect(await prisma.transaction.count({ where: { userId: user.id } })).toBe(1)
  })

  test('an ambiguous delivery keeps funds reserved and same-key retry settles once', async () => {
    const user = await createUser({ balance: 5000, kycVerified: true })
    const plan = await prisma.dataPlan.findFirst({
      where: { network: { name: 'MTN' }, gb: '1GB', type: 'SME' },
    })
    const ambiguousProvider: DataProvider = {
      resolveBundle: async () => ({
        price: 300,
        available: true,
        planId: plan!.id,
        reason: null,
      }),
      purchase: async () => ({ success: false }),
      verifyDelivery: async () => ({ success: false }),
    }

    const pending = await purchaseWithQuote({
      userId: user.id,
      network: 'MTN',
      type: '1GB - 30 Days',
      dataType: 'SME',
      planId: plan!.id,
      phone: '08012345678',
      idempotencyKey: 'ambiguous-order',
      provider: ambiguousProvider,
    })
    expect(pending.pending).toBe(true)
    expect(pending.transaction.status).toBe('Processing')
    expect(pending.newBalance).toBe(4700)
    await expect(refundHeldOrder(pending.transaction.id)).resolves.toMatchObject({
      amount: 300,
    })

    const confirmedProvider: DataProvider = {
      resolveBundle: async () => ({
        price: 300,
        available: true,
        planId: plan!.id,
        reason: null,
      }),
      purchase: async (input) => ({ success: true, reference: `provider-${input.clientRef}` }),
      verifyDelivery: async () => ({ success: true }),
    }
    const settled = await purchaseWithQuote({
      userId: user.id,
      network: 'MTN',
      type: '1GB - 30 Days',
      dataType: 'SME',
      planId: plan!.id,
      phone: '08012345678',
      idempotencyKey: 'ambiguous-order',
      provider: confirmedProvider,
    })

    expect(settled.pending).toBe(false)
    expect(settled.completedNow).toBe(true)
    expect(settled.transaction.status).toBe('Successful')
    expect(settled.newBalance).toBe(4700)
    expect(await prisma.transaction.count({ where: { userId: user.id } })).toBe(1)
  })

  test('a definitive provider rejection marks failed and returns the reserved funds', async () => {
    const user = await createUser({ balance: 5000, kycVerified: true })
    const plan = await prisma.dataPlan.findFirst({
      where: { network: { name: 'MTN' }, gb: '1GB', type: 'SME' },
    })
    const rejectedProvider: DataProvider = {
      resolveBundle: async () => ({
        price: 300,
        available: true,
        planId: plan!.id,
        reason: null,
      }),
      purchase: async () => ({
        success: false,
        outcome: 'failed',
        error: 'Provider rejected the order.',
      }),
    }

    const result = await purchaseWithQuote({
      userId: user.id,
      network: 'MTN',
      type: '1GB - 30 Days',
      dataType: 'SME',
      planId: plan!.id,
      phone: user.phone,
      idempotencyKey: 'definitive-provider-failure',
      provider: rejectedProvider,
    })

    expect(result.pending).toBe(false)
    expect(result.transaction.status).toBe('Failed')
    expect(result.newBalance).toBe(5000)
    expect((await prisma.user.findUnique({ where: { id: user.id } }))?.balance).toBe(5000)
  })

  test('a refund cannot race a provider delivery in progress', async () => {
    const user = await createUser({ balance: 5000, kycVerified: true })
    const plan = await prisma.dataPlan.findFirst({
      where: { network: { name: 'MTN' }, gb: '1GB', type: 'SME' },
    })
    let startPurchase!: () => void
    let finishPurchase!: () => void
    const purchaseStarted = new Promise<void>((resolve) => {
      startPurchase = resolve
    })
    const providerResponse = new Promise<void>((resolve) => {
      finishPurchase = resolve
    })
    const provider: DataProvider = {
      resolveBundle: async () => ({
        price: 300,
        available: true,
        planId: plan!.id,
        reason: null,
      }),
      purchase: async (input) => {
        startPurchase()
        await providerResponse
        return { success: true, reference: `provider-${input.clientRef}` }
      },
      verifyDelivery: async () => ({ success: true }),
    }

    const pendingPurchase = purchaseWithQuote({
      userId: user.id,
      network: 'MTN',
      type: '1GB - 30 Days',
      dataType: 'SME',
      planId: plan!.id,
      phone: user.phone,
      idempotencyKey: 'refund-provider-race',
      provider,
    })
    await purchaseStarted

    const transaction = await prisma.transaction.findFirst({
      where: { userId: user.id },
    })
    expect(transaction?.status).toBe('Processing')
    await expect(refundHeldOrder(transaction!.id)).resolves.toMatchObject({
      amount: 300,
    })

    finishPurchase()
    const result = await pendingPurchase
    expect(result.transaction.status).toBe('Successful')
    expect((await prisma.user.findUnique({ where: { id: user.id } }))?.balance).toBe(4700)
  })

  test('supplier repricing is rejected before reserving funds', async () => {
    const user = await createUser({ balance: 5000, kycVerified: true })
    const plan = await prisma.dataPlan.findFirst({
      where: { network: { name: 'MTN' }, gb: '1GB', type: 'SME' },
    })
    const { quote } = await createCustomerPriceQuote({
      userId: user.id,
      planId: plan!.id,
    })

    await expect(
      purchaseDataBundle({
        userId: user.id,
        network: 'MTN',
        type: '1GB - 30 Days',
        dataType: 'SME',
        planId: plan!.id,
        phone: '08012345678',
        quoteId: quote.id,
        priceResolver: async (bundle) => ({
          available: true,
          providerCost: 271,
          fee: 0,
          currency: 'NGN',
          planId: bundle.planId!,
          verifiedAt: new Date(),
          responseMs: 1,
          error: null,
        }),
      })
    ).rejects.toMatchObject({ reason: 'price-changed', status: 409 })

    expect((await prisma.user.findUnique({ where: { id: user.id } }))?.balance).toBe(5000)
    expect(await prisma.transaction.count({ where: { userId: user.id } })).toBe(0)
  })

  test('the same idempotency key returns the first purchase', async () => {
    const user = await createUser({ balance: 5000 })

    const first = await purchaseWithQuote({
      userId: user.id,
      network: 'MTN',
      type: '1GB - 30 Days',
      dataType: 'SME',
      phone: '08012345678',
      idempotencyKey: 'order-123',
    })
    const second = await purchaseWithQuote({
      userId: user.id,
      network: 'MTN',
      type: '1GB - 30 Days',
      dataType: 'SME',
      phone: '08012345678',
      idempotencyKey: 'order-123',
    })

    expect(first.replayed).toBe(false)
    expect(second.replayed).toBe(true)
    expect(second.transaction.id).toBe(first.transaction.id)
    expect(second.transaction.ref).toBe(first.transaction.ref)

    const updated = await prisma.user.findUnique({ where: { id: user.id } })
    expect(updated?.balance).toBe(4700)

    const transactions = await prisma.transaction.findMany({
      where: { userId: user.id },
    })
    expect(transactions).toHaveLength(1)
  })

  test('the same key sent at the same time only charges once', async () => {
    const user = await createUser({ balance: 5000 })

    const results = await Promise.all([
      purchaseWithQuote({
        userId: user.id,
        network: 'MTN',
        type: '1GB - 30 Days',
        dataType: 'SME',
        phone: '08012345678',
        idempotencyKey: 'order-456',
      }),
      purchaseWithQuote({
        userId: user.id,
        network: 'MTN',
        type: '1GB - 30 Days',
        dataType: 'SME',
        phone: '08012345678',
        idempotencyKey: 'order-456',
      }),
    ])

    const updated = await prisma.user.findUnique({ where: { id: user.id } })
    expect(updated?.balance).toBe(4700)

    const transactions = await prisma.transaction.findMany({
      where: { userId: user.id },
    })
    expect(transactions).toHaveLength(1)
  })

  test('two customers can use the same key', async () => {
    const first = await createUser({ id: 'u1', phone: '08011111111' })
    const second = await createUser({ id: 'u2', phone: '08022222222' })

    await purchaseWithQuote({
      userId: first.id,
      network: 'MTN',
      type: '1GB - 30 Days',
      dataType: 'SME',
      phone: '08011111111',
      idempotencyKey: 'shared-key',
    })
    await purchaseWithQuote({
      userId: second.id,
      network: 'MTN',
      type: '1GB - 30 Days',
      dataType: 'SME',
      phone: '08022222222',
      idempotencyKey: 'shared-key',
    })

    const transactions = await prisma.transaction.findMany()
    expect(transactions).toHaveLength(2)
  })

  test('the route honours the Idempotency-Key header', async () => {
    const user = await createUser({ balance: 5000, kycVerified: true })
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { planId?: string }
      return new Response(
        JSON.stringify({
          success: true,
          available: true,
          cost: 270,
          fee: 0,
          currency: 'NGN',
          planId: body.planId,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    })
    const plan = await prisma.dataPlan.findFirst({
      where: { network: { name: 'MTN' }, gb: '1GB', type: 'SME' },
    })
    const { quote } = await createCustomerPriceQuote({
      userId: user.id,
      planId: plan!.id,
    })
    const body = {
      network: 'MTN',
      type: '1GB - 30 Days',
      dataType: 'SME',
      price: 300,
      phone: '08012345678',
      planId: plan!.id,
      quoteId: quote.id,
    }
    const headers = {
      ...(await authHeader(user.id)),
      'idempotency-key': 'mobile-order-1',
    }

    const first = await purchase(
      jsonRequest(
        'POST',
        `${BASE}/api/purchase`,
        body,
        headers
      )
    )
    const second = await purchase(
      jsonRequest(
        'POST',
        `${BASE}/api/purchase`,
        body,
        headers
      )
    )

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)

    const firstBody = await first.json()
    const secondBody = await second.json()
    expect(secondBody.replayed).toBe(true)
    expect(secondBody.transaction.ref).toBe(firstBody.transaction.ref)

    const updated = await prisma.user.findUnique({ where: { id: user.id } })
    expect(updated?.balance).toBe(4700)
  })
})
