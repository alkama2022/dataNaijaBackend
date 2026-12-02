import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth-middleware'
import { transactionReportSchema } from '@/lib/validators'
import { consume } from '@/lib/rate-limit'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'

/**
 * Submit a transaction report (support ticket).
 * Protected route: requires `Authorization: Bearer <token>`.
 *
 * The customer picks a transaction (from their own history) and describes the
 * issue. The transaction is looked up with BOTH the transaction id and the
 * authenticated user's id, so a customer can never attach a report to another
 * customer's transaction. The report is persisted with a backend-generated
 * id and a `Received` status; support owns the lifecycle afterwards.
 */
export const POST = withLogging(async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }
    const { userId } = auth

    const body = await request.json()
    const parsed = transactionReportSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid input', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      )
    }

    const { transactionId, category, message } = parsed.data

    const rateLimit = await consume(`report:${userId}`, { limit: 5, windowMs: 60 * 60_000 })
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: 'Too many reports. Please try again later.' },
        { status: 429, headers: { 'Retry-After': String(Math.ceil(rateLimit.retryAfterMs / 1000)) } }
      )
    }

    const transaction = await prisma.transaction.findFirst({
      where: {
        id: transactionId,
        userId,
      },
    })

    export const GET = withLogging(async function GET(request: NextRequest) {
      try {
        const auth = await authenticateRequest(request)
        if (!auth.ok) {
          return NextResponse.json({ error: auth.error }, { status: auth.status })
        }

        const reports = await prisma.transactionReport.findMany({
          where: { userId: auth.userId },
          include: {
            transaction: {
              select: {
                id: true,
                ref: true,
                title: true,
                status: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        })

        return NextResponse.json(reports)
      } catch (error) {
        logger.error({ requestId: 'unknown', event: 'transaction.report.list.error', error })
        return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
      }
    })

    if (!transaction) {
      return NextResponse.json({ error: 'Transaction not found' }, { status: 404 })
    }

    const existing = await prisma.transactionReport.findFirst({
      where: {
        transactionId,
        userId,
        category,
      },
      orderBy: { createdAt: 'desc' },
    })
    if (existing) {
      return NextResponse.json({
        success: true,
        replayed: true,
        report: {
          id: existing.id,
          transactionId: existing.transactionId,
          category: existing.category,
          status: existing.status,
          createdAt: existing.createdAt,
        },
      })
    }

    const report = await prisma.transactionReport.create({
      data: {
        transactionId,
        userId,
        category,
        message,
      },
    })

    return NextResponse.json({
      success: true,
      report: {
        id: report.id,
        transactionId: report.transactionId,
        category: report.category,
        status: report.status,
        createdAt: report.createdAt,
      },
    })
  } catch (error) {
    logger.error({ requestId: 'unknown', event: 'transaction.report.error', error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
