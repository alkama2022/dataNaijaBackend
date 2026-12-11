import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth-middleware'
import { phoneSchema } from '@/lib/validators'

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

  const { phone } = parsed.data
  const { label } = body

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
      label: label ?? 'My Number',
      userId: auth.userId,
    },
  })

  return NextResponse.json({ success: true, savedPhone }, { status: 201 })
}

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

  // Verify ownership before deleting
  const existing = await prisma.savedPhoneNumber.findFirst({
    where: { id, userId: auth.userId },
  })
  if (!existing) {
    return NextResponse.json(
      { error: 'Saved phone number not found or not authorized.' },
      { status: 404 }
    )
  }

  await prisma.savedPhoneNumber.delete({
    where: { id },
  })

  return NextResponse.json({ success: true })
}