import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth-middleware'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'

export const dynamic = 'force-dynamic'

/**
 * Return a single transaction by ID.
 * Protected route. Only returns transactions belonging to the authenticated user.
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

    const transaction = await prisma.transaction.findFirst({
      where: {
        id: params.id,
        userId,
      },
    })

    if (!transaction) {
      return NextResponse.json({ error: 'Transaction not found' }, { status: 404 })
    }

    return NextResponse.json(transaction)
  } catch (error) {
    logger.error({ requestId: 'unknown', event: 'transaction.detail.error', error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
