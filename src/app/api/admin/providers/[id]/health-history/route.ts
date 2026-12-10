import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { requireAdmin } from '@/lib/admin/session'

export const dynamic = 'force-dynamic'

export async function GET(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  await requireAdmin()

  const provider = await prisma.provider.findUnique({
    where: { id: params.id },
    select: { id: true, name: true },
  })
  if (!provider) {
    return NextResponse.json({ error: 'Provider not found.' }, { status: 404 })
  }

  const limit = Math.min(
    Math.max(Number(new URL(request.url).searchParams.get('limit') ?? '50'), 1),
    200
  )

  const checks = await prisma.providerHealthCheck.findMany({
    where: { providerId: params.id },
    orderBy: { checkedAt: 'desc' },
    take: limit,
    select: {
      id: true,
      status: true,
      responseMs: true,
      error: true,
      checkedAt: true,
    },
  })

  return NextResponse.json({ provider: { id: provider.id, name: provider.name }, checks })
}
