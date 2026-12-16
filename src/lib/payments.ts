import crypto from 'crypto'
import { prisma } from '@/lib/prisma'
import { writeAuditLog } from '@/lib/audit'

export const PAYSTACK_CALLBACK_URL = process.env.PAYSTACK_CALLBACK_URL ?? ''

const PAYSTACK_BASE_URL = 'https://api.paystack.co'

/** Upper bound for a single Paystack HTTP call. */
const PAYSTACK_TIMEOUT_MS = Number(process.env.PAYSTACK_TIMEOUT_MS ?? '15000')

function paystackTimeoutMs(): number {
  return Number.isSafeInteger(PAYSTACK_TIMEOUT_MS) && PAYSTACK_TIMEOUT_MS > 0
    ? PAYSTACK_TIMEOUT_MS
    : 15000
}

async function paystackFetch(
  url: string,
  init?: RequestInit
): Promise<Response> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), paystackTimeoutMs())
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timeout)
  }
}

/** True when a live payment gateway is configured for wallet funding. */
export function isGatewayConfigured(): boolean {
  return Boolean(process.env.PAYSTACK_SECRET_KEY?.trim())
}

export interface PaymentInit {
  /** Amount in Naira. */
  amount: number
  email: string
  reference: string
}

export interface PaymentInitResult {
  reference: string
  authorizationUrl: string
}

/**
 * Creates a hosted payment for the customer.
 *
 * The customer is not charged here — the gateway only collects through the
 * returned `authorizationUrl`. The wallet is credited later, after the
 * gateway confirms the payment (see `verifyPayment` and the webhook).
 */
export async function createPayment(input: PaymentInit): Promise<PaymentInitResult> {
  const secret = process.env.PAYSTACK_SECRET_KEY ?? ''
  const response = await paystackFetch(`${PAYSTACK_BASE_URL}/transaction/initialize`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secret}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      amount: Math.round(input.amount * 100), // kobo
      currency: 'NGN',
      reference: input.reference,
      callback_url: PAYSTACK_CALLBACK_URL,
      email: input.email,
    }),
  })

  const body = (await response.json().catch(() => null)) as
    | { data?: { reference?: string; authorization_url?: string }; message?: string }
    | null
  const data = body?.data
  if (!response.ok || !data?.authorization_url || data.reference !== input.reference) {
    throw new Error(body?.message ?? 'Payment gateway request failed')
  }

  return { reference: data.reference, authorizationUrl: data.authorization_url }
}

export interface VerifiedPayment {
  success: boolean
  status: string | null
  amount: number | null
  currency: string | null
  reference: string | null
}

/** Verifies a payment by its gateway reference. */
export async function verifyPayment(reference: string): Promise<VerifiedPayment | null> {
  const secret = process.env.PAYSTACK_SECRET_KEY ?? ''
  const response = await paystackFetch(
    `${PAYSTACK_BASE_URL}/transaction/verify/${encodeURIComponent(reference)}`,
    {
      headers: {
        Authorization: `Bearer ${secret}`,
      },
    }
  )
  const body = (await response.json().catch(() => null)) as
    | { data?: { status?: string; amount?: number; currency?: string; reference?: string } | null }
    | null
  const data = body?.data
  if (!response.ok || !data) return null
  return {
    success: data.status === 'success',
    status: data.status ?? null,
    amount: data.amount ?? null,
    currency: data.currency ?? null,
    reference: data.reference ?? null,
  }
}

/**
 * Validates a Paystack webhook signature.
 *
 * Paystack signs the raw request body with HMAC-SHA512 using the secret key
 * and sends the lowercase hex digest in `x-paystack-signature`.
 */
export function isValidWebhookSignature(input: {
  secret?: string
  rawBody?: string
  signature?: string | null
}): boolean {
  const secret = input.secret ?? ''
  const rawBody = input.rawBody ?? ''
  const signature = input.signature ?? ''
  if (!secret || !signature) return false
  const expected = crypto
    .createHmac('sha512', secret)
    .update(rawBody)
    .digest()
  if (!/^[\da-f]{128}$/i.test(signature)) return false
  const provided = Buffer.from(signature, 'hex')
  return provided.length === expected.length && crypto.timingSafeEqual(expected, provided)
}

export interface CreditResult {
  credited: boolean
  alreadyCredited: boolean
  balance: number
}

export class PaymentIntentError extends Error {}

/**
 * Credits the wallet and records the funding transaction exactly once.
 *
 * The persisted, user-bound payment intent is the source of truth for the
 * amount and currency. Both the verify endpoint and webhook use this function.
 */
export async function creditWalletAfterSuccessfulPayment(input: {
  userId: string
  ref: string
  amountKobo: number
  currency: string
  title?: string
  subtitle?: string
}): Promise<CreditResult> {
  const result = await prisma.$transaction(async (tx) => {
    const payment = await tx.walletPayment.findUnique({ where: { reference: input.ref } })
    if (!payment || payment.userId !== input.userId) {
      throw new PaymentIntentError('Payment reference does not belong to this user.')
    }

    if (
      !Number.isSafeInteger(input.amountKobo) ||
      input.amountKobo !== payment.amount * 100 ||
      input.currency !== payment.currency
    ) {
      throw new PaymentIntentError('Payment amount or currency does not match the intent.')
    }

    if (payment.status === 'Credited') {
      const user = await tx.user.findUnique({
        where: { id: payment.userId },
        select: { balance: true },
      })
      if (!user) throw new PaymentIntentError('Payment owner no longer exists.')
      return { credited: false, alreadyCredited: true, balance: user.balance }
    }
    if (payment.status !== 'Pending') {
      throw new PaymentIntentError('Payment intent is not pending.')
    }

    const claimed = await tx.walletPayment.updateMany({
      where: { id: payment.id, status: 'Pending' },
      data: { status: 'Credited', completedAt: new Date() },
    })
    if (claimed.count !== 1) {
      const current = await tx.walletPayment.findUnique({ where: { id: payment.id } })
      if (current?.status !== 'Credited') {
        throw new PaymentIntentError('Payment intent could not be settled.')
      }
      const user = await tx.user.findUnique({
        where: { id: payment.userId },
        select: { balance: true },
      })
      if (!user) throw new PaymentIntentError('Payment owner no longer exists.')
      return { credited: false, alreadyCredited: true, balance: user.balance }
    }

    const user = await tx.user.update({
      where: { id: payment.userId },
      data: { balance: { increment: payment.amount } },
      select: { balance: true },
    })
    await tx.transaction.create({
      data: {
        userId: payment.userId,
        title: input.title ?? 'Wallet Funding',
        subtitle: input.subtitle ?? 'Card Payment',
        amount: payment.amount,
        status: 'Successful',
        phone: '-',
        ref: payment.reference,
        typeKey: 'w',
        date: new Date(),
      },
    })
    return { credited: true, alreadyCredited: false, balance: user.balance }
  })

  if (result.credited) {
    await writeAuditLog({
      actorType: 'system',
      actorId: input.userId,
      customerId: input.userId,
      transactionRef: input.ref,
      eventType: 'wallet.credit',
      outcome: 'success',
      metadata: {
        amount: input.amountKobo / 100,
        currency: input.currency,
        title: input.title,
        subtitle: input.subtitle,
      },
    })
  }

  return result
}

export interface ReversalResult {
  reversed: boolean
  alreadyReversed: boolean
  amount: number
  balance: number | null
}

/**
 * Reverses a previously credited wallet funding after a gateway-side
 * refund or chargeback. Exactly-once: only a `Credited` intent whose
 * refunded amount covers the full credited amount is reversed.
 */
export async function reverseWalletAfterRefund(input: {
  ref: string
  amountKobo: number
  reason?: string
}): Promise<ReversalResult> {
  const result = await prisma.$transaction(async (tx) => {
    const payment = await tx.walletPayment.findUnique({
      where: { reference: input.ref },
    })
    if (!payment) {
      throw new PaymentIntentError('Payment reference not found.')
    }
    if (payment.status === 'Refunded') {
      const user = await tx.user.findUnique({
        where: { id: payment.userId },
        select: { balance: true },
      })
      return {
        reversed: false,
        alreadyReversed: true,
        amount: payment.amount,
        balance: user?.balance ?? null,
      }
    }
    if (payment.status !== 'Credited') {
      throw new PaymentIntentError('Only credited payments can be reversed.')
    }
    if (
      !Number.isSafeInteger(input.amountKobo) ||
      input.amountKobo < payment.amount * 100
    ) {
      throw new PaymentIntentError(
        'Refunded amount does not cover the credited funding.'
      )
    }

    const claimed = await tx.walletPayment.updateMany({
      where: { id: payment.id, status: 'Credited' },
      data: { status: 'Refunded', reviewNote: input.reason ?? null },
    })
    if (claimed.count !== 1) {
      return {
        reversed: false,
        alreadyReversed: true,
        amount: payment.amount,
        balance: null,
      }
    }

    const reversalRef = `${payment.reference}-R`
    const user = await tx.user.update({
      where: { id: payment.userId },
      data: { balance: { decrement: payment.amount } },
      select: { balance: true },
    })
    await tx.transaction.create({
      data: {
        userId: payment.userId,
        title: 'Wallet Funding Reversed',
        subtitle: input.reason ?? 'Gateway refund',
        amount: -payment.amount,
        status: 'Successful',
        phone: '-',
        ref: reversalRef,
        typeKey: 'w',
        date: new Date(),
      },
    })
    return {
      reversed: true,
      alreadyReversed: false,
      amount: payment.amount,
      balance: user.balance,
    }
  })

  if (result.reversed) {
    await writeAuditLog({
      actorType: 'system',
      transactionRef: input.ref,
      eventType: 'wallet.refund_reversed',
      outcome: 'success',
      metadata: {
        amount: result.amount,
        reason: input.reason ?? 'gateway_refund',
      },
    })
  }

  return result
}
