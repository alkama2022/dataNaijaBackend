import { NextRequest, NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/admin/session'
import { getBIDashboardData } from '@/lib/admin/analytics'
import { logger } from '@/lib/logger'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  await requireAdmin()

  const { searchParams } = new URL(request.url)
  const sinceStr = searchParams.get('since')
  const untilStr = searchParams.get('until')

  const since = sinceStr ? new Date(sinceStr) : undefined
  const until = untilStr ? new Date(untilStr) : undefined

  try {
    const data = await getBIDashboardData(since, until)

    return NextResponse.json({
      dashboard: data,
      generatedAt: new Date(),
      filters: {
        since: sinceStr || '30 days ago',
        until: untilStr || 'today',
      },
    })
  } catch (error) {
    logger.error({ event: 'admin.bi.error', error })
    return NextResponse.json(
      { error: 'Failed to generate BI dashboard data' },
      { status: 500 }
    )
  }
}
