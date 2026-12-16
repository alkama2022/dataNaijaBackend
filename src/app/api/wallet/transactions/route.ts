import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth-middleware'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'

export const dynamic = 'force-dynamic'

/**
 * List the current user's transactions.
 * Query params: `?status=All|Successful|Pending|Failed&q=search text&skip=0&take=20`
 * The legacy `query` parameter is accepted as an alias for `q`.
 * Protected route. Results are ordered by date descending (newest first).
 */
export const GET = withLogging(async function GET(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }
    const { userId } = auth

    const { searchParams } = new URL(request.url)
    const statusFilter = searchParams.get('status') || 'All'
    // Accept both ?q= (current) and ?query= (legacy) so old clients continue to work.
    const query = searchParams.get('q') ?? searchParams.get('query') ?? ''
    const typeFilter = searchParams.get('type') || 'All'
    const dateFrom = searchParams.get('dateFrom')
    const dateTo = searchParams.get('dateTo')
    const parsedDateFrom = dateFrom ? new Date(dateFrom) : null
    const parsedDateTo = dateTo ? new Date(dateTo) : null
    const validDateFrom =
      parsedDateFrom && !Number.isNaN(parsedDateFrom.getTime()) ? parsedDateFrom : null
    const validDateTo =
      parsedDateTo && !Number.isNaN(parsedDateTo.getTime()) ? parsedDateTo : null
    const skip = Math.max(0, parseInt(searchParams.get('skip') || '0', 10) || 0)
    const take = Math.min(100, Math.max(1, parseInt(searchParams.get('take') || '20', 10) || 20))

    const transactions = await prisma.transaction.findMany({
      where: {
        userId,
        ...(statusFilter !== 'All' ? { status: statusFilter } : {}),
        ...(typeFilter !== 'All' ? { typeKey: typeFilter } : {}),
        ...((validDateFrom || validDateTo)
          ? {
              date: {
                ...(validDateFrom ? { gte: validDateFrom } : {}),
                ...(validDateTo ? { lte: validDateTo } : {}),
              },
            }
          : {}),
        ...(query
          ? {
              OR: [
                { title: { contains: query, mode: 'insensitive' } },
                { subtitle: { contains: query, mode: 'insensitive' } },
                { ref: { contains: query, mode: 'insensitive' } },
                { phone: { contains: query, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      orderBy: { date: 'desc' },
      skip,
      take,
    })

    return NextResponse.json(transactions)
  } catch (error) {
    logger.error({ requestId: 'unknown', event: 'wallet.transactions.error', error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
