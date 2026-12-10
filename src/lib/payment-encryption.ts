import { createCipheriv, createDecipheriv, randomBytes } from 'crypto'
import { logger } from '@/lib/logger'

const ENCRYPTION_KEY_ENV = 'PAYMENT_ENCRYPTION_KEY'

function getKey(): Buffer | null {
  const hex = process.env[ENCRYPTION_KEY_ENV]
  if (!hex) return null
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null
  return Buffer.from(hex, 'hex')
}

export interface EncryptedField {
  iv: string
  data: string
  tag: string
}

/** Encrypt a sensitive payment field. Returns null if encryption is unavailable. */
export function encryptPaymentField(value: string): string | null {
  const key = getKey()
  if (!key) {
    logger.error({ event: 'payment.encryption_key_missing' })
    return null
  }
  const iv = randomBytes(16)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return JSON.stringify({
    iv: iv.toString('base64'),
    data: encrypted.toString('base64'),
    tag: tag.toString('base64'),
  })
}

/** Decrypt a sensitive payment field. Returns null if decryption fails. */
export function decryptPaymentField(encrypted: string): string | null {
  const key = getKey()
  if (!key) return null
  try {
    const parsed = JSON.parse(encrypted) as EncryptedField
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(parsed.iv, 'base64')
    )
    decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'))
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(parsed.data, 'base64')),
      decipher.final(),
    ])
    return decrypted.toString('utf8')
  } catch {
    return null
  }
}

/** True when encryption is available (key is set and valid). */
export function isPaymentEncryptionAvailable(): boolean {
  return getKey() !== null
}
