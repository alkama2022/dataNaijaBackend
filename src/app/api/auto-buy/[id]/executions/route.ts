import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth-middleware'
import { presentExecution } from '@/lib/auto_buy/presenter'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'

/**
 * Execution history for a single Auto-Buy rule.
 *
 * Query params: ?status=All|Successful|Failed|Skipped|Pending
 *
 * Protected route — a customer can only read the history of their own rule.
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

    const schedule = await prisma.autoBuySchedule.findFirst({
      where: { id: params.id, userId },
    })
    if (!schedule) {
      return NextResponse.json({ error: 'Schedule not found' }, { status: 404 })
    }

    const { searchParams } = new URL(request.url)
    const statusFilter = searchParams.get('status') || 'All'

    const executions = await prisma.autoBuyExecution.findMany({
      where: {
        scheduleId: schedule.id,
        userId,
        ...(statusFilter !== 'All' ? { status: statusFilter } : {}),
      },
      orderBy: { scheduledFor: 'desc' },
      take: 100,
    })

    return NextResponse.json(executions.map(presentExecution))
  } catch (error) {
    logger.error({ requestId: 'unknown', event: 'auto-buy.executions.error', error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
