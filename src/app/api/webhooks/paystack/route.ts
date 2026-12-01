import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { creditWalletAfterSuccessfulPayment, isValidWebhookSignature } from '@/lib/payments'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'

/**
 * Paystack webhook: credits the wallet when a charge succeeds.
 *
 * The signature and persisted funding intent are checked before anything is
 * credited, so a replay cannot credit a different user or amount.
 */
export const POST = withLogging(async function POST(request: NextRequest) {
  const signature = request.headers.get('x-paystack-signature')
  const rawBody = await request.text()

  const valid = isValidWebhookSignature({
    secret: process.env.PAYSTACK_SECRET_KEY ?? '',
    rawBody,
    signature,
  })

  if (!valid) {
    logger.error({ requestId: 'unknown', event: 'webhook.paystack.invalid_signature' })
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }

  let event: {
    event?: string
    data?: { reference?: string; amount?: number; currency?: string }
  }
  try {
    event = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: 'Invalid payload' }, { status: 400 })
  }

  if (event?.event === 'charge.success') {
    const ref = event.data?.reference
    const amountKobo = event.data?.amount
    const currency = event.data?.currency
    if (
      !ref ||
      !Number.isSafeInteger(amountKobo) ||
      typeof currency !== 'string'
    ) {
      return NextResponse.json({ error: 'Invalid payment event' }, { status: 400 })
    }

    const intent = await prisma.walletPayment.findUnique({ where: { reference: ref } })
    if (!intent) {
      logger.warn({ requestId: 'unknown', event: 'webhook.paystack.intent_not_found', ref })
      return NextResponse.json({ status: 'ignored' })
    }
    if (intent.amount * 100 !== amountKobo || intent.currency !== currency) {
      logger.error({
        requestId: 'unknown',
        event: 'webhook.paystack.intent_mismatch',
        ref,
        expectedAmount: intent.amount,
        expectedCurrency: intent.currency,
      })
      return NextResponse.json({ status: 'ignored' })
    }

    const credit = await creditWalletAfterSuccessfulPayment({
      userId: intent.userId,
      amountKobo,
      currency,
      ref,
      title: 'Wallet Funding',
      subtitle: 'Card Payment',
    })
    return NextResponse.json({ status: 'ok', credited: credit.credited })
  }

  return NextResponse.json({ status: 'ok' })
})
