import { NextRequest, NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/admin/session'
import { getBIDashboardData } from '@/lib/admin/analytics'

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
    console.error('BI dashboard error:', error)
    return NextResponse.json(
      { error: 'Failed to generate BI dashboard data' },
      { status: 500 }
    )
  }
}

export async function POST(request: NextRequest) {
  await requireAdmin()

  try {
    const body = await request.json()
    const { since, until } = body

    const data = await getBIDashboardData(
      since ? new Date(since) : undefined,
      until ? new Date(until) : undefined
    )

    return NextResponse.json({
      dashboard: data,
      message: 'BI dashboard generated successfully',
      generatedAt: new Date(),
    })
  } catch (error) {
    console.error('BI dashboard POST error:', error)
    return NextResponse.json(
      { error: 'Failed to generate BI dashboard data' },
      { status: 500 }
    )
  }
}