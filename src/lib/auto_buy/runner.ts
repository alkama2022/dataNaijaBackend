/**
 * Auto-Buy scheduler.
 *
 * `runDueAutoBuySchedules()` is the single entry point used by the cron
 * route. It finds every rule that is due, executes it and records the
 * result.
 *
 * Safety rules implemented here (in order):
 *  1. **Claim** — a compare-and-swap on `nextRunAt` plus a short lock makes
 *     sure two workers can never execute the same slot.
 *  2. **Idempotency** — one execution row per (schedule, slot). A slot that
 *     already succeeded is never charged again.
 *  3. **Price / availability re-check** — the bundle is looked up again
 *     right before the purchase, never trusting the price stored on the rule.
 *  4. **Balance check** — the purchase is not attempted at all when the
 *     wallet cannot cover it, so the balance can never go negative.
 *  5. **Provider confirmation** — a purchase is only reported as successful
 *     after the provider confirmed the delivery *and* the wallet debit and
 *     the transaction record were committed together.
 */

import { prisma } from '@/lib/prisma'
import { creditReferralForPurchase } from '@/lib/referrals'
import { calculateCurrentPrice, createCustomerPriceQuote, PricingError } from '@/lib/pricing'
import { PurchaseError, purchaseDataBundle } from '@/lib/purchases'
import { computeNextRun, type ScheduleSpec } from './schedule'
import {
  buildTransactionRef,
  defaultDataProvider,
  type DataProvider,
  fetchLiveProviderPrice,
} from './provider'
import type { FrequencyUnit } from './frequency'

/** Slots that are older than this are skipped instead of executed. */
const DEFAULT_GRACE_MINUTES = 30
/** How long a worker may hold a schedule before another one may take it. */
const LOCK_MINUTES = 5
/** Back-off (in minutes) for transient provider errors. */
const RETRY_DELAYS_MINUTES = [15, 30, 60]
/** Back-off (in minutes) when the wallet simply has no money. */
const INSUFFICIENT_FUNDS_RETRY_MINUTES = 360

export type FailureKind = 'provider' | 'insufficient-funds' | 'unavailable' | 'internal'

export interface SlotOutcome {
  outcome: 'successful' | 'failed' | 'skipped'
  reason?: string
  error?: string
}

export interface RunOptions {
  /** Override the provider (used by the tests). */
  provider?: DataProvider
  /** Override live supplier price resolution for focused tests. */
  priceResolver?: typeof fetchLiveProviderPrice
  /** How old a slot may be before it is skipped instead of executed. */
  graceMinutes?: number
  /** "Now" — injectable for deterministic tests. */
  now?: Date
  /** Maximum number of rules processed in one run. */
  batchSize?: number
}

export interface RunSummary {
  processed: number
  successful: number
  failed: number
  skipped: number
  details: Array<{
    scheduleId: string
    slot: string
    outcome: SlotOutcome['outcome']
    reason?: string
    error?: string
  }>
}

/** Back-off before the next attempt of a failed slot. */
function retryDelayMinutes(kind: FailureKind, attempt: number): number {
  if (kind === 'insufficient-funds') return INSUFFICIENT_FUNDS_RETRY_MINUTES
  const index = Math.min(Math.max(attempt, 1), RETRY_DELAYS_MINUTES.length) - 1
  return RETRY_DELAYS_MINUTES[index]
}

/**
 * Executes every Auto-Buy rule that is due at [options.now].
 */
export async function runDueAutoBuySchedules(
  options: RunOptions = {}
): Promise<RunSummary> {
  const provider = options.provider ?? defaultDataProvider
  const now = options.now ?? new Date()
  const graceMs = (options.graceMinutes ?? DEFAULT_GRACE_MINUTES) * 60_000
  const batchSize = options.batchSize ?? 100
  const lockMs = LOCK_MINUTES * 60_000

  const summary: RunSummary = {
    processed: 0,
    successful: 0,
    failed: 0,
    skipped: 0,
    details: [],
  }

  const due = await prisma.autoBuySchedule.findMany({
    where: {
      status: 'Active',
      nextRunAt: { lte: now },
      OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }],
    },
    orderBy: { nextRunAt: 'asc' },
    take: batchSize,
  })

  for (const schedule of due) {
    // ── 1. Claim the rule ───────────────────────────────────────────
    // The compare-and-swap means only the worker that observed this exact
    // `nextRunAt` may execute it. Everyone else moves on.
    const claimed = await prisma.autoBuySchedule.updateMany({
      where: {
        id: schedule.id,
        status: 'Active',
        nextRunAt: schedule.nextRunAt,
        OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }],
      },
      data: { lockedUntil: new Date(now.getTime() + lockMs) },
    })
    if (claimed.count === 0) continue

    const slot = schedule.pendingSlot ?? schedule.nextRunAt
    const outcome = await executeSlot({
      schedule,
      slot,
      now,
      provider,
      priceResolver: options.priceResolver,
      graceMs,
    })

    summary.processed += 1
    summary[outcome.outcome] += 1
    summary.details.push({
      scheduleId: schedule.id,
      slot: slot.toISOString(),
      outcome: outcome.outcome,
      reason: outcome.reason,
      error: outcome.error,
    })
  }

  return summary
}

interface ExecuteArgs {
  schedule: {
    id: string
    userId: string
    network: string
    planType: string
    planGb: string
    planDays: string
    planId: string | null
    price: number
    phone: string
    frequency: string
    interval: number
    unit: string
    daysOfWeek: number[]
    timeOfDay: string
    timezone: string
    anchorAt: Date
    consecutiveFailures: number
    maxRetries: number
  }
  slot: Date
  now: Date
  provider: DataProvider
  priceResolver?: typeof fetchLiveProviderPrice
  graceMs: number
}

async function executeSlot(args: ExecuteArgs): Promise<SlotOutcome> {
  const { schedule, slot, now, provider, graceMs } = args

  const spec: ScheduleSpec = {
    frequency: schedule.frequency,
    interval: schedule.interval,
    unit: schedule.unit as FrequencyUnit,
    daysOfWeek: schedule.daysOfWeek,
    timeOfDay: schedule.timeOfDay,
    timezone: schedule.timezone,
    anchorAt: schedule.anchorAt,
  }
  const nextSlot = computeNextRun(spec, slot)

  // ── 2. Idempotency ───────────────────────────────────────────────
  const existing = await prisma.autoBuyExecution.findUnique({
    where: {
      scheduleId_scheduledFor: {
        scheduleId: schedule.id,
        scheduledFor: slot,
      },
    },
  })

  if (existing?.status === 'Successful') {
    await advance(schedule, slot, nextSlot, now)
    return { outcome: 'skipped', reason: 'already-completed' }
  }

  if (
    existing &&
    existing.status === 'Failed' &&
    existing.attempt >= schedule.maxRetries
  ) {
    await advance(schedule, slot, nextSlot, now)
    return { outcome: 'skipped', reason: 'retries-exhausted' }
  }

  // ── 3. Missed slot → skip, never surprise-charge ─────────────────
  if (now.getTime() - slot.getTime() > graceMs) {
    await prisma.autoBuyExecution.upsert({
      where: {
        scheduleId_scheduledFor: {
          scheduleId: schedule.id,
          scheduledFor: slot,
        },
      },
      create: {
        scheduleId: schedule.id,
        userId: schedule.userId,
        scheduledFor: slot,
        status: 'Skipped',
        error: 'Missed while the service was unavailable.',
      },
      update: {
        status: 'Skipped',
        error: 'Missed while the service was unavailable.',
      },
    })
    await advance(schedule, slot, nextSlot, now)
    return { outcome: 'skipped', reason: 'missed' }
  }

  // ── 4. Execution row ─────────────────────────────────────────────
  const execution = existing
    ? await prisma.autoBuyExecution.update({
        where: { id: existing.id },
        data: { status: 'Pending', attempt: existing.attempt + 1, error: null },
      })
    : await prisma.autoBuyExecution.create({
        data: {
          scheduleId: schedule.id,
          userId: schedule.userId,
          scheduledFor: slot,
          status: 'Pending',
          attempt: 1,
        },
      })

  const clientRef = buildTransactionRef(schedule.id, slot)

  if (!schedule.planId) {
    return fail({
      schedule,
      execution,
      slot,
      nextSlot,
      now,
      message: 'This bundle is no longer available.',
      kind: 'unavailable',
    })
  }

  let quote: Awaited<ReturnType<typeof createCustomerPriceQuote>>
  try {
    const currentPrice = await calculateCurrentPrice(schedule.planId, now)
    if (currentPrice.sellingPrice > schedule.price) {
      return await pauseForPriceChange({
        schedule,
        execution,
        now,
        currentPrice: currentPrice.sellingPrice,
      })
    }
    quote = await createCustomerPriceQuote({
      userId: schedule.userId,
      planId: schedule.planId,
      now,
    })
  } catch (error) {
    const message =
      error instanceof PricingError
        ? error.message
        : 'Current verified pricing is unavailable.'
    return fail({
      schedule,
      execution,
      slot,
      nextSlot,
      now,
      message,
      kind: 'unavailable',
    })
  }

  if (quote.quote.sellingPrice > schedule.price) {
    await prisma.priceQuote.update({
      where: { id: quote.quote.id },
      data: { status: 'Repriced' },
    })
    return await pauseForPriceChange({
      schedule,
      execution,
      now,
      currentPrice: quote.quote.sellingPrice,
    })
  }

  let purchase: Awaited<ReturnType<typeof purchaseDataBundle>>
  try {
    purchase = await purchaseDataBundle({
      userId: schedule.userId,
      network: schedule.network,
      type: `${schedule.planGb} - ${schedule.planDays}`,
      dataType: schedule.planType,
      planId: schedule.planId,
      quoteId: quote.quote.id,
      phone: schedule.phone,
      idempotencyKey: clientRef,
      transactionRef: clientRef,
      autoBuyScheduleId: schedule.id,
      provider,
      priceResolver: args.priceResolver,
    })
  } catch (error) {
    if (error instanceof PurchaseError && error.reason === 'price-changed') {
      return await pauseForPriceChange({
        schedule,
        execution,
        now,
        currentPrice: error.currentQuote?.sellingPrice,
      })
    }
    const kind: FailureKind =
      error instanceof PurchaseError && error.reason === 'insufficient-funds'
        ? 'insufficient-funds'
        : error instanceof PurchaseError &&
            error.reason === 'bundle-unavailable'
          ? 'unavailable'
          : error instanceof PurchaseError &&
              error.reason === 'provider-unavailable'
            ? 'provider'
            : 'internal'
    return fail({
      schedule,
      execution,
      slot,
      nextSlot,
      now,
      message:
        error instanceof PurchaseError
          ? error.message
          : 'The purchase could not be completed.',
      kind,
    })
  }

  if (purchase.pending) {
    await prisma.autoBuyExecution.update({
      where: { id: execution.id },
      data: {
        status: 'Pending',
        amount: Math.abs(purchase.transaction.amount),
        ref: purchase.transaction.ref,
        error: 'Delivery is awaiting provider confirmation.',
      },
    })
    await prisma.autoBuySchedule.update({
      where: { id: schedule.id },
      data: {
        nextRunAt: new Date(
          slot.getTime() +
            retryDelayMinutes('provider', execution.attempt) * 60_000
        ),
        pendingSlot: slot,
        lastRunAt: now,
        lockedUntil: null,
      },
    })
    return { outcome: 'skipped', reason: 'delivery-pending' }
  }

  if (purchase.transaction.status !== 'Successful') {
    const message = 'The provider could not complete this purchase.'
    await prisma.autoBuyExecution.update({
      where: { id: execution.id },
      data: {
        status: 'Failed',
        amount: 0,
        ref: purchase.transaction.ref,
        error: message,
      },
    })
    await prisma.autoBuySchedule.update({
      where: { id: schedule.id },
      data: {
        nextRunAt: nextSlot,
        pendingSlot: null,
        lastRunAt: now,
        lockedUntil: null,
        consecutiveFailures: 0,
      },
    })
    await prisma.notification.create({
      data: {
        userId: schedule.userId,
        title: 'Auto-Buy failed',
        body: message,
        letter: 'D',
        isRead: false,
      },
    })
    return { outcome: 'failed', error: message }
  }

  const amount = Math.abs(purchase.transaction.amount)
  await prisma.autoBuyExecution.update({
    where: { id: execution.id },
    data: {
      status: 'Successful',
      amount,
      ref: purchase.transaction.ref,
      error: null,
    },
  })
  await creditReferralForPurchase({
    buyerId: schedule.userId,
    transactionRef: purchase.transaction.ref,
    amount,
    cost: purchase.cost,
  })
  await prisma.autoBuySchedule.update({
    where: { id: schedule.id },
    data: {
      nextRunAt: nextSlot,
      pendingSlot: null,
      lastRunAt: now,
      lockedUntil: null,
      consecutiveFailures: 0,
    },
  })
  await prisma.notification.create({
    data: {
      userId: schedule.userId,
      title: 'Auto-Buy successful',
      body: `Your ${schedule.network} ${schedule.planGb} was delivered automatically to ${schedule.phone}.`,
      letter: 'D',
      isRead: false,
    },
  })
  return { outcome: 'successful' }
}

async function pauseForPriceChange(input: {
  schedule: ExecuteArgs['schedule']
  execution: { id: string }
  now: Date
  currentPrice?: number
}): Promise<SlotOutcome> {
  const message =
    input.currentPrice === undefined
      ? 'The bundle price changed. Auto-Buy was paused; review the new price and confirm before resuming.'
      : `The bundle price is now ₦${input.currentPrice}. Auto-Buy was paused; review and confirm the new price before resuming.`
  await prisma.autoBuyExecution.update({
    where: { id: input.execution.id },
    data: { status: 'Skipped', error: message },
  })
  await prisma.autoBuySchedule.update({
    where: { id: input.schedule.id },
    data: {
      status: 'Paused',
      pendingSlot: null,
      lastRunAt: input.now,
      lockedUntil: null,
      consecutiveFailures: 0,
    },
  })
  await prisma.notification.create({
    data: {
      userId: input.schedule.userId,
      title: 'Auto-Buy paused: price changed',
      body: message,
      letter: 'D',
      isRead: false,
    },
  })
  return { outcome: 'skipped', reason: 'price-changed', error: message }
}

/** Moves the rule on to its next regular slot. */
async function advance(
  schedule: { id: string },
  slot: Date,
  nextSlot: Date,
  now: Date
): Promise<void> {
  await prisma.autoBuySchedule.update({
    where: { id: schedule.id },
    data: {
      nextRunAt: nextSlot,
      pendingSlot: null,
      lastRunAt: now,
      lockedUntil: null,
    },
  })
}

interface FailArgs {
  schedule: ExecuteArgs['schedule']
  execution: { id: string; attempt: number }
  slot: Date
  nextSlot: Date
  now: Date
  message: string
  kind: FailureKind
}

/**
 * Records a failed attempt.
 *
 * Retry policy:
 *  - transient problems (provider outage) are retried after 15/30/60 minutes
 *  - an empty wallet is retried after 6 hours, so the customer has time to
 *    fund the account
 *  - once the retries are used up the rule is paused and the customer is
 *    notified, so nothing is ever charged unexpectedly.
 */
async function fail(args: FailArgs): Promise<SlotOutcome> {
  const { schedule, execution, slot, nextSlot, now, message, kind } = args

  await prisma.autoBuyExecution.update({
    where: { id: execution.id },
    data: { status: 'Failed', error: message },
  })

  const failures = schedule.consecutiveFailures + 1
  const canRetry =
    failures < schedule.maxRetries && execution.attempt < schedule.maxRetries

  if (canRetry) {
    const delay = retryDelayMinutes(kind, execution.attempt)
    await prisma.autoBuySchedule.update({
      where: { id: schedule.id },
      data: {
        // Retry the *same* logical slot: the idempotency key and the
        // provider reference stay stable across attempts.
        nextRunAt: new Date(slot.getTime() + delay * 60_000),
        pendingSlot: slot,
        lastRunAt: now,
        lockedUntil: null,
        consecutiveFailures: failures,
      },
    })
  } else {
    await prisma.autoBuySchedule.update({
      where: { id: schedule.id },
      data: {
        nextRunAt: nextSlot,
        pendingSlot: null,
        lastRunAt: now,
        lockedUntil: null,
        consecutiveFailures: failures,
        status: 'Paused',
      },
    })
  }

  await prisma.notification.create({
    data: {
      userId: schedule.userId,
      title: 'Auto-Buy failed',
      body: message,
      letter: 'D',
      isRead: false,
    },
  })

  return { outcome: 'failed', error: message }
}
