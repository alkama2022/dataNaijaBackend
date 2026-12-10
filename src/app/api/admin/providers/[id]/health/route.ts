import { NextRequest, NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/admin/session'
import { writeAuditLog } from '@/lib/audit'
import { runProviderHealthCheck } from '@/lib/admin/health'

export const dynamic = 'force-dynamic'

export async function POST(
  _request: NextRequest,
  { params }: { params: { id: string } }
) {
  const admin = await requireAdmin()

  try {
    const result = await runProviderHealthCheck(params.id, {
      actorType: 'admin',
      actorId: admin.id,
    })

    return NextResponse.json(result)
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      (error as { message?: string }).message === 'Provider not found.'
    ) {
      return NextResponse.json({ error: 'Provider not found.' }, { status: 404 })
    }
    throw error
  }
}
