import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth-middleware'

export const dynamic = 'force-dynamic'

/**
 * DELETE /api/saved-phones/:id
 * Deletes a saved phone number by ID (must belong to the authenticated user).
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  const auth = await authenticateRequest(request)
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }
  const { id } = params
  // Verify ownership before deleting.
  const existing = await prisma.savedPhoneNumber.findFirst({
    where: { id, userId: auth.userId },
  })
  if (!existing) {
    return NextResponse.json(
      { error: 'Saved phone number not found or not authorized.' },
      { status: 404 }
    )
  }
  await prisma.savedPhoneNumber.delete({ where: { id } })
  return NextResponse.json({ success: true })
}
