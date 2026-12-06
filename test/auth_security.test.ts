// Tests for the account-security endpoints: transaction PIN, password
// change, OTP password reset and profile updates.

import bcrypt from 'bcryptjs'
import { prisma } from '@/lib/prisma'
import { signToken } from '@/lib/auth'
import { POST as purchase } from '@/app/api/purchase/route'
import { GET as me, } from '@/app/api/auth/me/route'
import { POST as setPin, DELETE as clearPin } from '@/app/api/auth/pin/route'
import { POST as changePassword } from '@/app/api/auth/password/route'
import { POST as forgotPassword } from '@/app/api/auth/password/forgot/route'
import { POST as resetPassword } from '@/app/api/auth/password/reset/route'
import { PATCH as updateProfile } from '@/app/api/auth/profile/route'
import { jsonRequest, emptyRequest } from './helpers/request'
import { createUser, freshDatabase, seedLivePricing } from './helpers/db'
import { createCustomerPriceQuote } from '@/lib/pricing'

const BASE = 'http://localhost:3000'

/** Creates a customer whose password really is `Passw0rd!` (bcrypt). */
async function createUserWithPassword(phone: string) {
  const user = await createUser({ phone, balance: 5000 })
  const passwordHash = await bcrypt.hash('Passw0rd!', 10)
  await prisma.user.update({ where: { id: user.id }, data: { passwordHash } })
  return user
}

/** Bearer header carrying a token with the user's tokenVersion. */
async function bearer(userId: string, phone: string, tokenVersion = 0) {
  const token = await signToken({ userId, phone, tokenVersion } as {
    userId: string
    phone: string
    tokenVersion: number
  })
  return { authorization: `Bearer ${token}` }
}

beforeEach(async () => {
  await freshDatabase()
  await seedLivePricing()
})

describe('the transaction PIN', () => {
  test('a PIN can be set, then changed with the current PIN', async () => {
    const user = await createUser({ phone: '08011111111' })

    const set = await setPin(
      jsonRequest('POST', `${BASE}/api/auth/pin`, { pin: '123456' }, await bearer(user.id, user.phone))
    )
    expect(set.status).toBe(200)
    const row = await prisma.user.findUnique({ where: { id: user.id } })
    expect(row?.pinHash).not.toBeNull()

    const change = await setPin(
      jsonRequest(
        'POST',
        `${BASE}/api/auth/pin`,
        { pin: '654321', currentPin: '123456' },
        await bearer(user.id, user.phone)
      )
    )
    expect(change.status).toBe(200)
    const changed = await prisma.user.findUnique({ where: { id: user.id } })
    expect(await bcrypt.compare('654321', changed!.pinHash!)).toBe(true)
  })

  test('changing the PIN without the current PIN is refused', async () => {
    const user = await createUserWithPassword('08011111112')
    await setPin(
      jsonRequest('POST', `${BASE}/api/auth/pin`, { pin: '123456' }, await bearer(user.id, user.phone))
    )

    const wrong = await setPin(
      jsonRequest(
        'POST',
        `${BASE}/api/auth/pin`,
        { pin: '654321', currentPin: '999999' },
        await bearer(user.id, user.phone)
      )
    )
    expect(wrong.status).toBe(401)
  })

  test('a six-letter or short PIN is refused', async () => {
    const user = await createUser({ phone: '08011111113' })
    const bad = await setPin(
      jsonRequest('POST', `${BASE}/api/auth/pin`, { pin: '12ab' }, await bearer(user.id, user.phone))
    )
    expect(bad.status).toBe(400)
  })

  test('the PIN can be cleared only with the current PIN', async () => {
    const user = await createUser({ phone: '08011111114' })
    await setPin(
      jsonRequest('POST', `${BASE}/api/auth/pin`, { pin: '123456' }, await bearer(user.id, user.phone))
    )

    const wrong = await clearPin(
      jsonRequest('DELETE', `${BASE}/api/auth/pin`, { currentPin: '999999' }, await bearer(user.id, user.phone))
    )
    expect(wrong.status).toBe(401)

    const right = await clearPin(
      jsonRequest('DELETE', `${BASE}/api/auth/pin`, { currentPin: '123456' }, await bearer(user.id, user.phone))
    )
    expect(right.status).toBe(200)
    const row = await prisma.user.findUnique({ where: { id: user.id } })
    expect(row?.pinHash).toBeNull()
  })

  test('an unauthenticated request cannot set a PIN', async () => {
    const response = await setPin(
      jsonRequest('POST', `${BASE}/api/auth/pin`, { pin: '123456' })
    )
    expect(response.status).toBe(401)
  })
})

describe('PIN enforcement on purchases', () => {
  async function purchasePayload(userId: string) {
    const plan = await prisma.dataPlan.findFirst({
      where: { network: { name: 'MTN' }, gb: '1GB', type: 'SME' },
    })
    const { quote } = await createCustomerPriceQuote({
      userId,
      planId: plan!.id,
    })
    return {
      network: 'MTN',
      type: '1GB - 30 Days',
      dataType: 'SME',
      planId: plan!.id,
      quoteId: quote.id,
      phone: '08012345678',
    }
  }

  test('a customer without a PIN can purchase', async () => {
    const user = await createUser({ phone: '08022222221', balance: 5000, kycVerified: true })
    const response = await purchase(
      jsonRequest('POST', `${BASE}/api/purchase`, await purchasePayload(user.id), await bearer(user.id, user.phone))
    )
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.transaction.amount).toBe(-300)
  })

  test('a customer with a PIN cannot purchase without the header', async () => {
    const user = await createUser({ phone: '08022222222', balance: 5000, kycVerified: true })
    await setPin(
      jsonRequest('POST', `${BASE}/api/auth/pin`, { pin: '123456' }, await bearer(user.id, user.phone))
    )

    const response = await purchase(
      jsonRequest('POST', `${BASE}/api/purchase`, await purchasePayload(user.id), await bearer(user.id, user.phone))
    )
    expect(response.status).toBe(401)
    const body = await response.json()
    expect(body.error).toMatch(/Transaction PIN/)

    const row = await prisma.user.findUnique({ where: { id: user.id } })
    expect(row?.balance).toBe(5000)
  })

  test('a wrong PIN is refused and nothing is debited', async () => {
    const user = await createUser({ phone: '08022222223', balance: 5000, kycVerified: true })
    await setPin(
      jsonRequest('POST', `${BASE}/api/auth/pin`, { pin: '123456' }, await bearer(user.id, user.phone))
    )

    const response = await purchase(
      jsonRequest(
        'POST',
        `${BASE}/api/purchase`,
        await purchasePayload(user.id),
        { ...(await bearer(user.id, user.phone)), 'x-transaction-pin': '999999' }
      )
    )
    expect(response.status).toBe(401)
    const row = await prisma.user.findUnique({ where: { id: user.id } })
    expect(row?.balance).toBe(5000)
  })

  test('the correct PIN lets the purchase through', async () => {
    const user = await createUser({ phone: '08022222224', balance: 5000, kycVerified: true })
    await setPin(
      jsonRequest('POST', `${BASE}/api/auth/pin`, { pin: '123456' }, await bearer(user.id, user.phone))
    )

    const response = await purchase(
      jsonRequest(
        'POST',
        `${BASE}/api/purchase`,
        await purchasePayload(user.id),
        { ...(await bearer(user.id, user.phone)), 'x-transaction-pin': '123456' }
      )
    )
    expect(response.status).toBe(200)
    const row = await prisma.user.findUnique({ where: { id: user.id } })
    expect(row?.balance).toBe(4700)
  })
})

describe('changing the password', () => {
  test('a correct current password changes it and kills old tokens', async () => {
    const user = await createUserWithPassword('08033333331')

    const headers = await bearer(user.id, user.phone, 0)
    const response = await changePassword(
      jsonRequest(
        'POST',
        `${BASE}/api/auth/password`,
        { currentPassword: 'Passw0rd!', newPassword: 'NewPass123' },
        headers
      )
    )
    expect(response.status).toBe(200)

    // The hash changed…
    const row = await prisma.user.findUnique({ where: { id: user.id } })
    expect(await bcrypt.compare('NewPass123', row!.passwordHash)).toBe(true)

    // …and the token that made the request is now dead.
    const dead = await me(emptyRequest('GET', `${BASE}/api/auth/me`, headers))
    expect(dead.status).toBe(401)
  })

  test('a wrong current password is refused', async () => {
    const user = await createUserWithPassword('08033333332')
    const response = await changePassword(
      jsonRequest(
        'POST',
        `${BASE}/api/auth/password`,
        { currentPassword: 'WrongPass1', newPassword: 'NewPass123' },
        await bearer(user.id, user.phone)
      )
    )
    expect(response.status).toBe(401)
    const row = await prisma.user.findUnique({ where: { id: user.id } })
    expect(await bcrypt.compare('Passw0rd!', row!.passwordHash)).toBe(true)
  })
})

describe('the OTP password reset', () => {
  test('the full flow completes in non-production with devOtp', async () => {
    const user = await createUserWithPassword('08044444441')

    const forgot = await forgotPassword(
      jsonRequest('POST', `${BASE}/api/auth/password/forgot`, { phone: user.phone })
    )
    expect(forgot.status).toBe(200)
    const forgotBody = await forgot.json()
    expect(typeof forgotBody.devOtp).toBe('string')

    const reset = await resetPassword(
      jsonRequest('POST', `${BASE}/api/auth/password/reset`, {
        phone: user.phone,
        otp: forgotBody.devOtp,
        newPassword: 'FreshPass1',
      })
    )
    expect(reset.status).toBe(200)

    const row = await prisma.user.findUnique({ where: { id: user.id } })
    expect(await bcrypt.compare('FreshPass1', row!.passwordHash)).toBe(true)
    expect(row!.tokenVersion).toBe(1)
  })

  test('a wrong OTP is refused and the password survives', async () => {
    const user = await createUserWithPassword('08044444442')

    const forgot = await forgotPassword(
      jsonRequest('POST', `${BASE}/api/auth/password/forgot`, { phone: user.phone })
    )
    const forgotBody = await forgot.json()
    expect(forgot.status).toBe(200)

    const wrong = await resetPassword(
      jsonRequest('POST', `${BASE}/api/auth/password/reset`, {
        phone: user.phone,
        otp: '000000',
        newPassword: 'FreshPass1',
      })
    )
    expect(wrong.status).toBe(401)

    const row = await prisma.user.findUnique({ where: { id: user.id } })
    expect(await bcrypt.compare('Passw0rd!', row!.passwordHash)).toBe(true)

    // A later correct OTP (from the same request) still works.
    const reset = await resetPassword(
      jsonRequest('POST', `${BASE}/api/auth/password/reset`, {
        phone: user.phone,
        otp: forgotBody.devOtp,
        newPassword: 'FreshPass1',
      })
    )
    expect(reset.status).toBe(200)
  })

  test('an OTP cannot be replayed', async () => {
    const user = await createUserWithPassword('08044444443')

    const forgot = await forgotPassword(
      jsonRequest('POST', `${BASE}/api/auth/password/forgot`, { phone: user.phone })
    )
    const otp = (await forgot.json()).devOtp

    const first = await resetPassword(
      jsonRequest('POST', `${BASE}/api/auth/password/reset`, {
        phone: user.phone,
        otp,
        newPassword: 'FreshPass1',
      })
    )
    expect(first.status).toBe(200)

    const replay = await resetPassword(
      jsonRequest('POST', `${BASE}/api/auth/password/reset`, {
        phone: user.phone,
        otp,
        newPassword: 'Another9Pass',
      })
    )
    expect(replay.status).toBe(401)
  })

  test('an unknown phone gets the same generic response', async () => {
    const response = await forgotPassword(
      jsonRequest('POST', `${BASE}/api/auth/password/forgot`, { phone: '08099999999' })
    )
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.success).toBe(true)
    expect(body.devOtp).toBeUndefined()
  })
})

describe('profile updates', () => {
  test('name and email can be updated', async () => {
    const user = await createUser({ phone: '08055555551' })
    const response = await updateProfile(
      jsonRequest(
        'PATCH',
        `${BASE}/api/auth/profile`,
        { fullName: 'Ada Nwosu', email: 'ada@example.com' },
        await bearer(user.id, user.phone)
      )
    )
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.user.fullName).toBe('Ada Nwosu')
    expect(body.user.email).toBe('ada@example.com')
  })

  test("someone else's email is a 409", async () => {
    const userA = await createUser({ phone: '08055555552', email: 'taken@example.com' })
    const userB = await createUser({ phone: '08055555553' })

    const response = await updateProfile(
      jsonRequest(
        'PATCH',
        `${BASE}/api/auth/profile`,
        { email: 'taken@example.com' },
        await bearer(userB.id, userB.phone)
      )
    )
    expect(response.status).toBe(409)
    expect(userA.id).toBeTruthy()
  })

  test('an invalid email is refused', async () => {
    const user = await createUser({ phone: '08055555554' })
    const response = await updateProfile(
      jsonRequest(
        'PATCH',
        `${BASE}/api/auth/profile`,
        { email: 'not-an-email' },
        await bearer(user.id, user.phone)
      )
    )
    expect(response.status).toBe(400)
  })

  test('/me reports referralCode and pinSet', async () => {
    const user = await createUser({ phone: '08066666661' })
    const before = await me(emptyRequest('GET', `${BASE}/api/auth/me`, await bearer(user.id, user.phone)))
    const bodyBefore = await before.json()
    expect(bodyBefore.user.pinSet).toBe(false)
    expect(typeof bodyBefore.user.referralCode).toBe('string')

    await setPin(
      jsonRequest('POST', `${BASE}/api/auth/pin`, { pin: '123456' }, await bearer(user.id, user.phone))
    )
    const after = await me(emptyRequest('GET', `${BASE}/api/auth/me`, await bearer(user.id, user.phone)))
    const bodyAfter = await after.json()
    expect(bodyAfter.user.pinSet).toBe(true)
    expect(bodyAfter.user.pinHash).toBeUndefined()
  })
})
