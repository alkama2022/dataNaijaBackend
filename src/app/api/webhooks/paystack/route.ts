import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import {
  creditWalletAfterSuccessfulPayment,
  isValidWebhookSignature,
  reverseWalletAfterRefund,
} from '@/lib/payments'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'

/**
 * Paystack webhook: credits the wallet when a charge succeeds and reverses
 * the wallet when the gateway reports a refund or chargeback.
 *
 * The signature and persisted funding intent are checked before anything is
 * credited or reversed, so a replay cannot move money twice or for the wrong
 * user/amount.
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
    data?: {
      reference?: string
      amount?: number | string
      currency?: string
      reason?: string
      transaction_reference?: string
      transaction?: {
        reference?: string
        amount?: number | string
        currency?: string
      }
    }
  }
  try {
    event = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: 'Invalid payload' }, { status: 400 })
  }

  const ref =
    event.event === 'refund.processed'
      ? event.data?.transaction_reference ?? event.data?.reference
      : event.event === 'charge.dispute.create'
        ? event.data?.transaction?.reference ?? event.data?.reference
        : event.data?.reference
  const rawAmountKobo =
    event.event === 'refund.processed' || event.event === 'charge.dispute.create'
      ? event.data?.amount ?? event.data?.transaction?.amount
      : event.data?.amount
  const amountKobo =
    typeof rawAmountKobo === 'string'
      ? Number(rawAmountKobo)
      : rawAmountKobo
  const currency =
    event.data?.currency ?? event.data?.transaction?.currency

  if (event?.event === 'charge.success') {
    if (!ref || !Number.isSafeInteger(amountKobo) || typeof currency !== 'string') {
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

  // Gateway-side money-back events. A full refund (or a chargeback that
  // claws the full amount back) reverses the credited wallet funds exactly
  // once; partial amounts are recorded for manual review instead of being
  // silently applied.
  if (event?.event === 'refund.processed' || event?.event === 'charge.dispute.create') {
    if (
      !ref ||
      typeof amountKobo !== 'number' ||
      !Number.isSafeInteger(amountKobo)
    ) {
      return NextResponse.json({ error: 'Invalid refund event' }, { status: 400 })
    }

    const intent = await prisma.walletPayment.findUnique({ where: { reference: ref } })
    if (!intent) {
      logger.warn({
        requestId: 'unknown',
        event: 'webhook.paystack.refund_intent_not_found',
        ref,
      })
      return NextResponse.json({ status: 'ignored' })
    }

    if (amountKobo < intent.amount * 100) {
      logger.error({
        requestId: 'unknown',
        event: 'webhook.paystack.partial_refund',
        ref,
        creditedAmount: intent.amount,
        refundedKobo: amountKobo,
      })
      return NextResponse.json({ status: 'ignored' })
    }

    try {
      const reversal = await reverseWalletAfterRefund({
        ref,
        amountKobo,
        reason: event.event === 'refund.processed' ? 'Paystack refund' : 'Paystack chargeback',
      })
      return NextResponse.json({ status: 'ok', reversed: reversal.reversed })
    } catch {
      // Non-credited intents (pending/failed/rejected) and mismatches are
      // recorded, not retried with money movement.
      logger.warn({
        requestId: 'unknown',
        event: 'webhook.paystack.refund_ignored',
        ref,
        intentStatus: intent.status,
      })
      return NextResponse.json({ status: 'ignored' })
    }
  }

  return NextResponse.json({ status: 'ok' })
})
