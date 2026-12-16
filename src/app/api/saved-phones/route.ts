import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth-middleware'
import { phoneSchema } from '@/lib/validators'

export const dynamic = 'force-dynamic'

/**
 * GET /api/saved-phones
 * Returns all saved phone numbers for the authenticated user.
 */
export async function GET(request: NextRequest) {
  const auth = await authenticateRequest(request)
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }

  const savedPhones = await prisma.savedPhoneNumber.findMany({
    where: { userId: auth.userId },
    orderBy: { createdAt: 'desc' },
  })

  return NextResponse.json({ success: true, savedPhones })
}

/**
 * POST /api/saved-phones
 * Saves a new phone number for the authenticated user.
 * Body: { phone, label }
 * - phone: Nigerian phone number (validated)
 * - label: Custom name (e.g. "My Number", "Mum")
 */
export async function POST(request: NextRequest) {
  const auth = await authenticateRequest(request)
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }

  const body = await request.json()
  const parsed = phoneSchema.safeParse(body.phone)
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid Nigerian phone number' },
      { status: 400 }
    )
  }

  const phone = parsed.data
  const label =
    typeof body.label === 'string' && body.label.trim().length > 0
      ? body.label.trim().slice(0, 80)
      : 'My Number'

  // Check for duplicate phone number for this user
  const existing = await prisma.savedPhoneNumber.findFirst({
    where: { userId: auth.userId, phone },
  })
  if (existing) {
    return NextResponse.json(
      { error: 'This phone number is already saved.' },
      { status: 400 }
    )
  }

  const savedPhone = await prisma.savedPhoneNumber.create({
    data: {
      phone,
      label,
      userId: auth.userId,
    },
  })

  return NextResponse.json({ success: true, savedPhone }, { status: 201 })
}

// Deletion lives at DELETE /api/saved-phones/:id
// (src/app/api/saved-phones/[id]/route.ts), where the dynamic segment can
// actually reach the handler with an id.
