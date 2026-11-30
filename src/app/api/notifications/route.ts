import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth-middleware'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'

export const dynamic = 'force-dynamic'

/**
 * List the current user's notifications.
 * Query params: ?filter=All|Unread
 * Protected route.
 */
export const GET = withLogging(async function GET(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }
    const { userId } = auth

    const { searchParams } = new URL(request.url)
    const filter = searchParams.get('filter') || 'All'

    const notifications = await prisma.notification.findMany({
      where: {
        userId,
        ...(filter === 'Unread' ? { isRead: false } : {}),
      },
      orderBy: { date: 'desc' },
    })

    return NextResponse.json(notifications)
  } catch (error) {
    logger.error({ requestId: 'unknown', event: 'notifications.list.error', error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
