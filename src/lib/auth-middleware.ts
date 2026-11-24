import { NextRequest } from 'next/server'
import { verifyToken } from '@/lib/auth'
import { prisma } from '@/lib/prisma'

export type AuthResult =
  | { ok: true; userId: string; user: { id: string; isSuspended: boolean; tokenVersion: number } }
  | { ok: false; error: string; status: number }

/**
 * Authenticates an incoming request.
 * 1. Reads Authorization: Bearer <token>
 * 2. Verifies the JWT
 * 3. Loads the user from the database
 * 4. Rejects if isSuspended === true (403)
 * 5. Rejects if tokenVersion mismatches (401) — see 3C
 * Returns { ok: true, userId, user } on success.
 */
export async function authenticateRequest(request: NextRequest): Promise<AuthResult> {
  const authHeader = request.headers.get('authorization')
  if (!authHeader?.startsWith('Bearer ')) {
    return { ok: false, error: 'Unauthorized', status: 401 }
  }
  const token = authHeader.slice(7)
  let payload: { userId?: string; tokenVersion?: number } & Record<string, unknown>
  try {
    payload = (await verifyToken(token)) as typeof payload
  } catch {
    return { ok: false, error: 'Invalid token', status: 401 }
  }
  const userId = payload.userId
  if (!userId) {
    return { ok: false, error: 'Invalid token', status: 401 }
  }
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, isSuspended: true, tokenVersion: true },
  })
  if (!user) {
    return { ok: false, error: 'User not found', status: 404 }
  }
  if (user.isSuspended) {
    return { ok: false, error: 'Account suspended', status: 403 }
  }
  // tokenVersion check: if payload carries a version, it must match
  if (typeof payload.tokenVersion === 'number' && payload.tokenVersion !== user.tokenVersion) {
    return { ok: false, error: 'Token revoked', status: 401 }
  }
  return { ok: true, userId, user }
}
