import { NextRequest, NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/admin/session'
import { getReconciliationSummary } from '@/lib/purchases'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  await requireAdmin()

  const { searchParams } = new URL(request.url)
  const userId = searchParams.get('userId') || undefined
  const sinceStr = searchParams.get('since')
  const untilStr = searchParams.get('until')

  const since = sinceStr ? new Date(sinceStr) : undefined
  const until = untilStr ? new Date(untilStr) : undefined

  // Validate dates
  if (since && isNaN(since.getTime())) {
    return NextResponse.json(
      { error: 'Invalid `since` date parameter' },
      { status: 400 }
    )
  }
  if (until && isNaN(until.getTime())) {
    return NextResponse.json(
      { error: 'Invalid `until` date parameter' },
      { status: 400 }
    )
  }
  if (until && since && until < since) {
    return NextResponse.json(
      { error: '`until` must be after `since`' },
      { status: 400 }
    )
  }

  const summary = await getReconciliationSummary(userId, since, until)

  return NextResponse.json({
    summary,
    generatedAt: new Date(),
    filters: {
      userId: userId || 'all-users',
      since: since?.toISOString().split('T')[0] || 'all time',
      until: until?.toISOString().split('T')[0] || 'all time',
    },
  })
}

export async function POST(request: NextRequest) {
  await requireAdmin()

  const body = await request.json()
  const { userId, since, until } = body

  const summary = await getReconciliationSummary(userId, since ? new Date(since) : undefined, until ? new Date(until) : undefined)

  return NextResponse.json({
    summary,
    message: 'Reconciliation generated successfully',
    generatedAt: new Date(),
  })
}