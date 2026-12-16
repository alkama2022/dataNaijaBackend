import { z } from 'zod'

// Nigerian mobile regex: starts with 07/08/09, second digit 0 or 1, then 8 digits.
// Matches the Flutter phone_validator.dart exactly so both ends agree.
export const phoneSchema = z.string().regex(
  /^0[789][01]\d{8}$/,
  'Invalid Nigerian phone number'
)

export const signinSchema = z.object({
  // Accept the Flutter app's identifier field or the legacy `phone` key.
  identifier: z.string().trim().min(1, 'Phone or email is required').optional(),
  phone: z.string().trim().min(1).optional(),
  password: z.string().min(6, 'Password must be at least 6 characters'),
}).refine(
  (value) => {
    const identifier = (value.identifier ?? value.phone ?? '').trim()
    return identifier.includes('@')
      ? z.string().email().safeParse(identifier).success
      : phoneSchema.safeParse(identifier).success
  },
  { message: 'Phone or email is required', path: ['identifier'] }
)

export const signupSchema = z.object({
  fullName: z.string().min(2, 'Full name is required'),
  phone: phoneSchema,
  email: z.string().email().optional(),
  password: z.string().min(6, 'Password must be at least 6 characters'),
})

export const kycSchema = z.object({
  type: z.enum(['BVN', 'NIN']),
  id: z.string().length(11, 'ID must be exactly 11 digits'),
  consent: z.boolean().refine((v) => v === true, {
    message: 'Consent is required',
  }),
})

/**
 * A data purchase.
 *
 * The amount is derived from a customer-owned price quote. The client never
 * supplies a charge amount.
 */
export const purchaseSchema = z.object({
  network: z.string().min(1),
  type: z.string().min(1),
  // The bundle family, e.g. `SME`. Two families sell the same size, so the
  // client sends it to make the bundle unambiguous.
  dataType: z.string().min(1).optional(),
  planId: z.string().min(1).optional(),
  quoteId: z.string().uuid(),
  phone: phoneSchema,
})

export const priceQuoteSchema = z.object({
  planId: z.string().min(1),
})

export const fundSchema = z.object({
  amount: z.number().int().positive('Amount must be positive'),
  method: z.enum(['Card Payment', 'USSD', 'Bank Transfer', 'Manual Funding']),
  proofUrl: z.string().url().max(2048).optional(),
})

// ── Bank account validation ─────────────────────────────────────────

/** Validate a Nigerian NUBAN account number (10 digits with check digit). */
export function validateNuban(accountNumber: string): boolean {
  if (!/^\d{10}$/.test(accountNumber)) return false
  const digits = accountNumber.split('').map(Number)
  const weights = [3, 7, 3, 7, 3, 7, 3, 7, 3]
  let sum = 0
  for (let i = 0; i < 9; i++) {
    sum += digits[i] * weights[i]
  }
  const check = (10 - (sum % 10)) % 10
  return check === digits[9]
}

// ── Transaction reports ─────────────────────────────────────────────

/** Every issue category the support flow accepts today. */
export const transactionReportCategories = [
  'Data or airtime not received',
  'Incorrect transaction amount',
  'Unexpected wallet deduction',
  'Duplicate transaction',
  'Transaction stuck on pending',
  'Incorrect transaction status',
  'Other issue',
] as const

export const transactionReportSchema = z.object({
  transactionId: z.string().min(1, 'Transaction id is required'),
  category: z.enum(transactionReportCategories),
  message: z.string().max(1000, 'Message must be 1000 characters or fewer').optional(),
})

// ── Auto-Buy ─────────────────────────────────────────────────────

/** Every frequency key the API accepts. Mirrors AUTO_BUY_FREQUENCIES. */
export const autoBuyFrequencySchema = z.enum([
  'every_2_hours',
  'every_4_hours',
  'every_6_hours',
  'every_12_hours',
  'daily',
  'every_2_days',
  'every_3_days',
  'weekly',
  'every_2_weeks',
  'monthly',
  'custom',
])

export const autoBuyUnitSchema = z.enum(['hours', 'days', 'weeks', 'months'])

/** `'HH:mm'` wall-clock time. */
export const timeOfDaySchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Invalid time, expected HH:mm')

/** `'YYYY-MM-DD'` calendar date. */
export const startDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date, expected YYYY-MM-DD')

export const autoBuyCreateSchema = z.object({
  network: z.string().min(1),
  planType: z.string().min(1),
  planGb: z.string().min(1),
  planDays: z.string().min(1),
  planId: z.string().optional().nullable(),
  // The client sends the price it displayed; the server re-checks the real
  // price against the catalogue before saving.
  price: z.number().int().positive('Price must be positive'),
  phone: phoneSchema,
  frequency: autoBuyFrequencySchema,
  interval: z.number().int().min(1).max(365).optional(),
  unit: autoBuyUnitSchema.optional(),
  daysOfWeek: z.array(z.number().int().min(1).max(7)).max(7).optional(),
  timeOfDay: timeOfDaySchema,
  startDate: startDateSchema.optional().nullable(),
  timezone: z.string().default('Africa/Lagos'),
  // Explicit consent is mandatory before a rule may be activated.
  consent: z.boolean().refine((v) => v === true, {
    message: 'Consent is required to activate Auto-Buy',
  }),
})

/** Updates are all optional; `status` drives pause/resume. */
export const autoBuyUpdateSchema = z.object({
  network: z.string().min(1).optional(),
  planType: z.string().min(1).optional(),
  planGb: z.string().min(1).optional(),
  planDays: z.string().min(1).optional(),
  planId: z.string().optional().nullable(),
  price: z.number().int().positive().optional(),
  phone: phoneSchema.optional(),
  frequency: autoBuyFrequencySchema.optional(),
  interval: z.number().int().min(1).max(365).optional(),
  unit: autoBuyUnitSchema.optional(),
  daysOfWeek: z.array(z.number().int().min(1).max(7)).max(7).optional(),
  timeOfDay: timeOfDaySchema.optional(),
  startDate: startDateSchema.optional().nullable(),
  timezone: z.string().optional(),
  status: z.enum(['Active', 'Paused']).optional(),
  // Required when a paused rule is re-activated.
  consent: z.boolean().optional(),
})

// ── Account security (PIN, password, profile) ──────────────────────

/** A 6-digit transaction PIN. */
export const transactionPinSchema = z
  .string()
  .regex(/^\d{6}$/, 'PIN must be exactly 6 digits')

/** Set or change the transaction PIN. `currentPin` is required when one exists. */
export const pinSetSchema = z.object({
  pin: transactionPinSchema,
  currentPin: transactionPinSchema.optional(),
})

/** Change the password while signed in. */
export const passwordChangeSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: z.string().min(6, 'Password must be at least 6 characters'),
})

/** Request a password-reset OTP by phone. */
export const passwordForgotSchema = z.object({
  phone: phoneSchema,
})

/** Complete a password reset with the OTP that was sent. */
export const passwordResetSchema = z.object({
  phone: phoneSchema,
  otp: transactionPinSchema,
  newPassword: z.string().min(6, 'Password must be at least 6 characters'),
})

/** Update the customer's own profile. */
export const profileUpdateSchema = z.object({
  fullName: z.string().trim().min(2, 'Full name is required').optional(),
  email: z
    .string()
    .trim()
    .email('Invalid email address')
    .nullable()
    .optional(),
  fingerprintEnabled: z.boolean().optional(),
  balanceHidden: z.boolean().optional(),
})
