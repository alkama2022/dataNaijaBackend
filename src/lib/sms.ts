/**
 * SMS provider seam.
 *
 * Sends OTP / notification text messages through an upstream SMS gateway
 * configured with `SMS_PROVIDER_BASE_URL` and `SMS_PROVIDER_API_KEY`.
 * The gateway is called with `POST {to, message}` and a bearer key.
 *
 * Fails closed: when the gateway is not configured the function returns
 * `{sent: false, reason}` — the caller must NOT treat that as a delivered
 * OTP. In production an unconfigured gateway is an error; outside
 * production the callers may fall back to a `devOtp` response so the
 * flow stays testable.
 */

import { logger } from '@/lib/logger'

const SMS_PROVIDER_BASE_URL = (process.env.SMS_PROVIDER_BASE_URL ?? '').replace(
  /\/$/,
  ''
)
const SMS_PROVIDER_API_KEY = process.env.SMS_PROVIDER_API_KEY ?? ''
const SMS_PROVIDER_TIMEOUT_MS = Number(
  process.env.SMS_PROVIDER_TIMEOUT_MS ?? '15000'
)

export interface SmsResult {
  sent: boolean
  /** Human-readable reason when the message was not delivered. */
  reason?: string
}

export function isSmsProviderConfigured(): boolean {
  if (SMS_PROVIDER_BASE_URL === '' || SMS_PROVIDER_API_KEY === '') return false
  try {
    const url = new URL(SMS_PROVIDER_BASE_URL)
    if (process.env.NODE_ENV === 'production' && url.protocol !== 'https:') {
      return false
    }
    return url.protocol === 'https:' || url.protocol === 'http:'
  } catch {
    return false
  }
}

/**
 * Send an SMS to a Nigerian phone number.
 * `to` is accepted in local (080…) or international (+23480…) form.
 */
export async function sendSms(to: string, message: string): Promise<SmsResult> {
  if (!isSmsProviderConfigured()) {
    return { sent: false, reason: 'SMS provider is not configured.' }
  }

  const controller = new AbortController()
  const timeout = setTimeout(
    () => controller.abort(),
    Number.isFinite(SMS_PROVIDER_TIMEOUT_MS) && SMS_PROVIDER_TIMEOUT_MS > 0
      ? SMS_PROVIDER_TIMEOUT_MS
      : 15000
  )

  try {
    const response = await fetch(SMS_PROVIDER_BASE_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SMS_PROVIDER_API_KEY}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ to, message }),
      signal: controller.signal,
    })
    if (!response.ok) {
      logger.warn({
        event: 'sms.send.http_error',
        status: response.status,
      })
      return { sent: false, reason: `SMS provider responded ${response.status}.` }
    }
    return { sent: true }
  } catch (error) {
    logger.error({ event: 'sms.send.error', error })
    return { sent: false, reason: 'SMS provider could not be reached.' }
  } finally {
    clearTimeout(timeout)
  }
}

/** Formats the one-time password message the customer receives. */
export function otpMessage(otp: string): string {
  return `Your Naija Data password reset code is ${otp}. It expires in 15 minutes. Never share this code.`
}
