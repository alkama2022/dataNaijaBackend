import bcrypt from 'bcryptjs'
import type { User } from '@prisma/client'
import { signInAction } from '@/app/admin/actions'
import { prisma } from '@/lib/prisma'

const findUser = jest.mocked(prisma.user.findUnique)

jest.mock('@/lib/prisma', () => ({
  prisma: {
    user: { findUnique: jest.fn() },
    $disconnect: jest.fn(),
  },
}))

jest.mock('@/lib/audit', () => ({
  writeAuditLog: jest.fn(),
}))

jest.mock('@/lib/rate-limit', () => ({
  consume: jest.fn(async () => ({ allowed: true, remaining: 4 })),
}))

jest.mock('next/navigation', () => ({
  redirect: (path: string) => {
    throw new Error(`REDIRECT:${path}`)
  },
}))

jest.mock('next/headers', () => ({
  headers: () => ({
    get: (name: string) => name.toLowerCase() === 'x-forwarded-for'
      ? '127.0.0.1'
      : null,
  }),
  cookies: () => ({
    set: jest.fn(),
    get: jest.fn(),
    delete: jest.fn(),
  }),
}))

beforeEach(() => {
  findUser.mockReset()
})

function adminRecord(overrides: Partial<User> = {}): User {
  const record: User = {
    id: 'admin-id',
    phone: '08055555555',
    adminUsername: 'my-admin',
    email: null,
    passwordHash: 'unused',
    fullName: 'Test Admin',
    balance: 0,
    kycVerified: false,
    kycType: null,
    kycId: null,
    kycIdHash: null,
    fingerprintEnabled: false,
    balanceHidden: false,
    referralCode: 'ADM1234',
    referredBy: null,
    referralBonus: 0,
    isAdmin: true,
    isSuspended: false,
    role: 'User',
    tokenVersion: 0,
    pinHash: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
  return { ...record, kycIdHash: overrides.kycIdHash ?? null }
}

function signInForm(username: string, password: string) {
  const formData = new FormData()
  formData.set('username', username)
  formData.set('password', password)
  formData.set('next', '/admin')
  return formData
}

describe('admin username sign-in', () => {
  test('allows an admin to sign in with a case-insensitive username', async () => {
    const passwordHash = await bcrypt.hash('correct-password', 10)
    findUser.mockResolvedValue(adminRecord({ passwordHash }))

    await expect(
      signInAction(signInForm('MY-ADMIN', 'correct-password'))
    ).rejects.toThrow('REDIRECT:/admin')
  })

  test('does not allow a customer account to sign in to the admin panel', async () => {
    const passwordHash = await bcrypt.hash('correct-password', 10)
    findUser.mockResolvedValue(
      adminRecord({
        adminUsername: 'regular-user',
        isAdmin: false,
        passwordHash,
      })
    )

    await expect(
      signInAction(signInForm('regular-user', 'correct-password'))
    ).rejects.toThrow('REDIRECT:/admin/signin?error=Invalid%20credentials')
  })
})
