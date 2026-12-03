import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth-middleware'
import { autoBuyUpdateSchema } from '@/lib/validators'
import { resolveInterval } from '@/lib/auto_buy/frequency'
import {
  computeNextRun,
  normalizeDaysOfWeek,
  resolveAnchor,
} from '@/lib/auto_buy/schedule'
import { resolveBundleFromCatalogue } from '@/lib/auto_buy/provider'
import { calculateCurrentPrice, PricingError } from '@/lib/pricing'
import { presentSchedule, presentExecution } from '@/lib/auto_buy/presenter'
import { DEFAULT_TIMEZONE } from '@/lib/time'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'

/**
 * A single Auto-Buy rule.
 *
 * GET    — the rule plus its recent executions.
 * PATCH  — edit the rule, pause it (`status: 'Paused'`) or resume it
 *          (`status: 'Active'`, which requires fresh consent).
 * DELETE — remove the rule.
 */
export const GET = withLogging(async function GET(
  request: NextRequest,
  context?: unknown
) {
  const { params } = context as { params: { id: string } }
  try {
    const auth = await authenticateRequest(request)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }
    const { userId } = auth

    // The `userId` filter is what stops a customer reading someone else's
    // rule by guessing an id.
    const schedule = await prisma.autoBuySchedule.findFirst({
      where: { id: params.id, userId },
    })
    if (!schedule) {
      return NextResponse.json({ error: 'Schedule not found' }, { status: 404 })
    }

    const executions = await prisma.autoBuyExecution.findMany({
      where: { scheduleId: schedule.id },
      orderBy: { scheduledFor: 'desc' },
      take: 50,
    })

    return NextResponse.json({
      schedule: presentSchedule(schedule),
      executions: executions.map(presentExecution),
    })
  } catch (error) {
    logger.error({ requestId: 'unknown', event: 'auto-buy.detail.error', error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})

export const PATCH = withLogging(async function PATCH(
  request: NextRequest,
  context?: unknown
) {
  const { params } = context as { params: { id: string } }
  try {
    const auth = await authenticateRequest(request)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }
    const { userId } = auth

    const body = await request.json()
    const parsed = autoBuyUpdateSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid input', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      )
    }

    const input = parsed.data

    const existing = await prisma.autoBuySchedule.findFirst({
      where: { id: params.id, userId },
    })
    if (!existing) {
      return NextResponse.json({ error: 'Schedule not found' }, { status: 404 })
    }

    const now = new Date()

    // ── Pause / resume ──────────────────────────────────────────────
    if (input.status && input.status !== existing.status) {
      if (input.status === 'Active') {
        // Re-activating an automatic purchase needs explicit consent.
        if (existing.status === 'Paused' && input.consent !== true) {
          return NextResponse.json(
            { error: 'Consent is required to activate Auto-Buy' },
            { status: 400 }
          )
        }
        if (!existing.planId) {
          return NextResponse.json(
            { error: 'This bundle is no longer available.' },
            { status: 409 }
          )
        }
        const currentPrice = await calculateCurrentPrice(existing.planId)
        if (currentPrice.sellingPrice > existing.price) {
          return NextResponse.json(
            {
              error: `The bundle price is now ₦${currentPrice.sellingPrice}. Edit the schedule and explicitly confirm the new price before resuming.`,
              currentPrice: currentPrice.sellingPrice,
            },
            { status: 409 }
          )
        }
        // Recompute the next slot so a resumed rule starts from now.
        const anchorAt = resolveAnchor({
          from: now,
          timezone: existing.timezone,
          unit: existing.unit as 'hours' | 'days' | 'weeks' | 'months',
          interval: existing.interval,
          daysOfWeek: existing.daysOfWeek,
          timeOfDay: existing.timeOfDay,
          startDate: null,
        })

        const updated = await prisma.autoBuySchedule.update({
          where: { id: existing.id },
          data: {
            status: 'Active',
            price: currentPrice.sellingPrice,
            anchorAt,
            nextRunAt: computeNextRun(
              {
                frequency: existing.frequency,
                interval: existing.interval,
                unit: existing.unit as 'hours' | 'days' | 'weeks' | 'months',
                daysOfWeek: existing.daysOfWeek,
                timeOfDay: existing.timeOfDay,
                timezone: existing.timezone,
                anchorAt,
              },
              now
            ),
            pendingSlot: null,
            consecutiveFailures: 0,
            consentAt: input.consent === true ? now : existing.consentAt,
            updatedAt: now,
          },
        })

        return NextResponse.json({
          success: true,
          schedule: presentSchedule(updated),
        })
      }

      const paused = await prisma.autoBuySchedule.update({
        where: { id: existing.id },
        data: { status: 'Paused', pendingSlot: null, updatedAt: now },
      })
      return NextResponse.json({ success: true, schedule: presentSchedule(paused) })
    }

    // ── Edit the rule ───────────────────────────────────────────────
    const frequency = input.frequency ?? existing.frequency
    let interval = existing.interval
    let unit = existing.unit as 'hours' | 'days' | 'weeks' | 'months'
    try {
      const resolved = resolveInterval(
        frequency,
        input.interval ?? (frequency === 'custom' ? existing.interval : undefined),
        input.unit ??
          (frequency === 'custom'
            ? (existing.unit as 'hours' | 'days' | 'weeks' | 'months')
            : undefined)
      )
      interval = resolved.interval
      unit = resolved.unit
    } catch {
      return NextResponse.json({ error: 'Unknown frequency' }, { status: 400 })
    }

    const daysOfWeek =
      input.daysOfWeek !== undefined
        ? normalizeDaysOfWeek(input.daysOfWeek)
        : existing.daysOfWeek
    if (unit === 'weeks' && daysOfWeek.length === 0) {
      return NextResponse.json(
        { error: 'Select at least one day of the week' },
        { status: 400 }
      )
    }

    const network = input.network ?? existing.network
    const planType = input.planType ?? existing.planType
    const planGb = input.planGb ?? existing.planGb
    const planDays = input.planDays ?? existing.planDays

    // Re-check the bundle: an edited rule must point at something that is
    // actually on sale, at the current price.
    const bundle = await resolveBundleFromCatalogue({
      network,
      planType,
      planGb,
      planDays,
      planId: input.planId ?? existing.planId,
    })
    if (!bundle.available) {
      return NextResponse.json(
        { error: bundle.reason ?? 'This bundle is not available' },
        { status: 400 }
      )
    }
    if (!bundle.planId) {
      return NextResponse.json(
        { error: 'This bundle does not have a valid catalogue id.' },
        { status: 400 }
      )
    }

    const currentPrice = await calculateCurrentPrice(bundle.planId)
    if (input.price !== currentPrice.sellingPrice) {
      return NextResponse.json(
        {
          error: `The current bundle price is ₦${currentPrice.sellingPrice}. Review and confirm the updated price.`,
          currentPrice: currentPrice.sellingPrice,
        },
        { status: 409 }
      )
    }
    if (
      currentPrice.sellingPrice !== existing.price &&
      input.consent !== true
    ) {
      return NextResponse.json(
        { error: 'Explicit consent is required to change the Auto-Buy price.' },
        { status: 400 }
      )
    }

    const timeOfDay = input.timeOfDay ?? existing.timeOfDay
    const timezone = input.timezone ?? existing.timezone ?? DEFAULT_TIMEZONE

    const anchorAt = resolveAnchor({
      from: now,
      timezone,
      unit,
      interval,
      daysOfWeek,
      timeOfDay,
      startDate: input.startDate ?? null,
    })

    const updated = await prisma.autoBuySchedule.update({
      where: { id: existing.id },
      data: {
        network,
        planType,
        planGb,
        planDays,
        planId: bundle.planId,
        price: currentPrice.sellingPrice,
        phone: input.phone ?? existing.phone,
        frequency,
        interval,
        unit,
        daysOfWeek,
        timeOfDay,
        timezone,
        anchorAt,
        nextRunAt: computeNextRun(
          {
            frequency,
            interval,
            unit,
            daysOfWeek,
            timeOfDay,
            timezone,
            anchorAt,
          },
          now
        ),
        pendingSlot: null,
        consecutiveFailures: 0,
        updatedAt: now,
      },
    })

    return NextResponse.json({ success: true, schedule: presentSchedule(updated) })
  } catch (error) {
    if (error instanceof PricingError) {
      return NextResponse.json(
        { error: error.message, reason: error.reason },
        { status: error.status }
      )
    }
    logger.error({ requestId: 'unknown', event: 'auto-buy.update.error', error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})

export const DELETE = withLogging(async function DELETE(
  request: NextRequest,
  context?: unknown
) {
  const { params } = context as { params: { id: string } }
  try {
    const auth = await authenticateRequest(request)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }
    const { userId } = auth

    const existing = await prisma.autoBuySchedule.findFirst({
      where: { id: params.id, userId },
    })
    if (!existing) {
      return NextResponse.json({ error: 'Schedule not found' }, { status: 404 })
    }

    // Executions and linked transactions are removed by the cascade rules.
    await prisma.autoBuySchedule.delete({ where: { id: existing.id } })

    return NextResponse.json({ success: true })
  } catch (error) {
    logger.error({ requestId: 'unknown', event: 'auto-buy.delete.error', error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
