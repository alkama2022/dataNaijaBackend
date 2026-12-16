import crypto from 'crypto'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/prisma'
import { POST as fundWallet } from '@/app/api/wallet/fund/route'
import { POST as verifyWalletFunding } from '@/app/api/wallet/fund/verify/route'
import { POST as paystackWebhook } from '@/app/api/webhooks/paystack/route'
import { authHeader, jsonRequest } from './helpers/request'
import { createUser, freshDatabase } from './helpers/db'

const BASE = 'http://localhost:3000'
const TEST_SECRET = 'test-paystack-secret'
const originalPaystackSecret = process.env.PAYSTACK_SECRET_KEY
const originalNodeEnv = process.env.NODE_ENV

beforeEach(async () => {
  await freshDatabase()
  process.env.PAYSTACK_SECRET_KEY = TEST_SECRET
})

afterEach(() => {
  if (originalPaystackSecret === undefined) {
    delete process.env.PAYSTACK_SECRET_KEY
  } else {
    process.env.PAYSTACK_SECRET_KEY = originalPaystackSecret
  }
  if (originalNodeEnv === undefined) {
    Reflect.deleteProperty(process.env, 'NODE_ENV')
  } else {
    Object.assign(process.env, { NODE_ENV: originalNodeEnv })
  }
  jest.restoreAllMocks()
})

describe('Paystack wallet funding settlement', () => {
  test('manual bank funding creates an approval request without crediting', async () => {
    delete process.env.PAYSTACK_SECRET_KEY
    const user = await createUser({ balance: 1000 })
    const response = await fundWallet(
      jsonRequest(
        'POST',
        `${BASE}/api/wallet/fund`,
        {
          amount: 500,
          method: 'Bank Transfer',
          proofUrl: 'https://example.test/proof.jpg',
        },
        await authHeader(user.id)
      )
    )
    expect(response.status).toBe(202)
    const body = await response.json()
    expect(body.requiresApproval).toBe(true)
    expect(body.status).toBe('Pending')
    expect((await prisma.user.findUnique({ where: { id: user.id } }))?.balance).toBe(1000)
    const intent = await prisma.walletPayment.findUnique({
      where: { reference: body.reference },
    })
    expect(intent?.status).toBe('Pending')
    expect(intent?.gateway).toBe('Manual')
  })

  test('production funding fails closed when Paystack is not configured', async () => {
    const user = await createUser({ balance: 1000 })
    delete process.env.PAYSTACK_SECRET_KEY
    Object.assign(process.env, { NODE_ENV: 'production' })

    const response = await fundWallet(
      jsonRequest(
        'POST',
        `${BASE}/api/wallet/fund`,
        { amount: 500, method: 'Card Payment' },
        await authHeader(user.id)
      )
    )

    expect(response.status).toBe(503)
    expect((await prisma.user.findUnique({ where: { id: user.id } }))?.balance).toBe(1000)
    expect(await prisma.transaction.count({ where: { userId: user.id } })).toBe(0)
  })

  test('initialization persists an owner-bound pending intent without crediting', async () => {
    const user = await createUser({ balance: 1000, email: 'customer@example.test' })
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const requestBody = JSON.parse(String(init?.body)) as { reference: string }
      return new Response(
        JSON.stringify({
          data: {
            reference: requestBody.reference,
            authorization_url: 'https://paystack.test/checkout',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    })

    const response = await fundWallet(
      jsonRequest(
        'POST',
        `${BASE}/api/wallet/fund`,
        { amount: 500, method: 'Card Payment' },
        await authHeader(user.id)
      )
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.requiresPayment).toBe(true)
    expect(body.reference).toBeTruthy()
    expect(
      await prisma.walletPayment.findUnique({ where: { reference: body.reference } })
    ).toMatchObject({ userId: user.id, amount: 500, currency: 'NGN', status: 'Pending' })
    expect((await prisma.user.findUnique({ where: { id: user.id } }))?.balance).toBe(1000)
    expect(await prisma.transaction.count({ where: { userId: user.id } })).toBe(0)
  })

  test('verification only credits the exact pending intent amount once', async () => {
    const user = await createUser({ balance: 1000 })
    const ref = 'DN-PAYMENT-1'
    await prisma.walletPayment.create({
      data: { reference: ref, userId: user.id, amount: 500, currency: 'NGN' },
    })
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            reference: ref,
            status: 'success',
            amount: 50000,
            currency: 'NGN',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    )
    const headers = await authHeader(user.id)
    const request = () =>
      jsonRequest('POST', `${BASE}/api/wallet/fund/verify`, { reference: ref }, headers)

    const first = await verifyWalletFunding(request())
    const second = await verifyWalletFunding(request())

    expect(first.status).toBe(200)
    expect((await first.json()).credited).toBe(true)
    expect(second.status).toBe(200)
    expect((await second.json()).credited).toBe(false)
    expect((await prisma.user.findUnique({ where: { id: user.id } }))?.balance).toBe(1500)
    expect(await prisma.transaction.count({ where: { ref } })).toBe(1)
    expect((await prisma.walletPayment.findUnique({ where: { reference: ref } }))?.status).toBe(
      'Credited'
    )
  })

  test('verification rejects a successful payment with a different amount', async () => {
    const user = await createUser({ balance: 1000 })
    const ref = 'DN-PAYMENT-MISMATCH'
    await prisma.walletPayment.create({
      data: { reference: ref, userId: user.id, amount: 500, currency: 'NGN' },
    })
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            reference: ref,
            status: 'success',
            amount: 60000,
            currency: 'NGN',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    )

    const response = await verifyWalletFunding(
      jsonRequest(
        'POST',
        `${BASE}/api/wallet/fund/verify`,
        { reference: ref },
        await authHeader(user.id)
      )
    )

    expect(response.status).toBe(400)
    expect((await prisma.user.findUnique({ where: { id: user.id } }))?.balance).toBe(1000)
    expect((await prisma.walletPayment.findUnique({ where: { reference: ref } }))?.status).toBe(
      'Pending'
    )
    expect(await prisma.transaction.count({ where: { ref } })).toBe(0)
  })

  test('a different user cannot verify another user payment intent', async () => {
    const owner = await createUser({ id: 'payment-owner', phone: '08011111111' })
    const other = await createUser({ id: 'payment-other', phone: '08022222222' })
    const ref = 'DN-PAYMENT-2'
    await prisma.walletPayment.create({
      data: { reference: ref, userId: owner.id, amount: 500, currency: 'NGN' },
    })
    const fetch = jest.spyOn(globalThis, 'fetch')
    const response = await verifyWalletFunding(
      jsonRequest(
        'POST',
        `${BASE}/api/wallet/fund/verify`,
        { reference: ref },
        await authHeader(other.id)
      )
    )

    expect(response.status).toBe(404)
    expect(fetch).not.toHaveBeenCalled()
    expect((await prisma.user.findUnique({ where: { id: owner.id } }))?.balance).toBe(5000)
    expect((await prisma.user.findUnique({ where: { id: other.id } }))?.balance).toBe(5000)
  })

  test('a Paystack success webhook settles a matching intent', async () => {
    const user = await createUser({ balance: 1000 })
    const ref = 'DN-PAYMENT-3'
    await prisma.walletPayment.create({
      data: { reference: ref, userId: user.id, amount: 500, currency: 'NGN' },
    })
    const rawBody = JSON.stringify({
      event: 'charge.success',
      data: { reference: ref, amount: 50000, currency: 'NGN' },
    })
    const signature = crypto
      .createHmac('sha512', TEST_SECRET)
      .update(rawBody)
      .digest('hex')
    const request = new NextRequest(
      new Request(`${BASE}/api/webhooks/paystack`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-paystack-signature': signature,
        },
        body: rawBody,
      })
    )

    const response = await paystackWebhook(request)

    expect(response.status).toBe(200)
    expect((await response.json()).credited).toBe(true)
    expect((await prisma.user.findUnique({ where: { id: user.id } }))?.balance).toBe(1500)
  })

  test('a Paystack refund webhook reverses using transaction_reference', async () => {
    const user = await createUser({ balance: 1500 })
    const ref = 'DN-PAYMENT-REFUND'
    await prisma.walletPayment.create({
      data: { reference: ref, userId: user.id, amount: 500, currency: 'NGN', status: 'Credited' },
    })
    const rawBody = JSON.stringify({
      event: 'refund.processed',
      data: { transaction_reference: ref, amount: '50000', currency: 'NGN' },
    })
    const signature = crypto
      .createHmac('sha512', TEST_SECRET)
      .update(rawBody)
      .digest('hex')
    const request = new NextRequest(
      new Request(`${BASE}/api/webhooks/paystack`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-paystack-signature': signature,
        },
        body: rawBody,
      })
    )

    const response = await paystackWebhook(request)

    expect(response.status).toBe(200)
    expect((await response.json()).reversed).toBe(true)
    expect((await prisma.user.findUnique({ where: { id: user.id } }))?.balance).toBe(1000)
  })

  test('a Paystack dispute webhook reverses using the nested transaction reference', async () => {
    const user = await createUser({ balance: 1500 })
    const ref = 'DN-PAYMENT-DISPUTE'
    await prisma.walletPayment.create({
      data: { reference: ref, userId: user.id, amount: 500, currency: 'NGN', status: 'Credited' },
    })
    const rawBody = JSON.stringify({
      event: 'charge.dispute.create',
      data: {
        transaction: { reference: ref, amount: 50000, currency: 'NGN' },
      },
    })
    const signature = crypto
      .createHmac('sha512', TEST_SECRET)
      .update(rawBody)
      .digest('hex')
    const request = new NextRequest(
      new Request(`${BASE}/api/webhooks/paystack`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-paystack-signature': signature,
        },
        body: rawBody,
      })
    )

    const response = await paystackWebhook(request)

    expect(response.status).toBe(200)
    expect((await response.json()).reversed).toBe(true)
    expect((await prisma.user.findUnique({ where: { id: user.id } }))?.balance).toBe(1000)
  })
})
