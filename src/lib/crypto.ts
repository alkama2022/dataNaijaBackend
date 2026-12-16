import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'crypto'

function getKey(): Buffer {
  const hex = process.env.KYC_ENCRYPTION_KEY ?? ''
  if (!hex || hex.length !== 64) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('KYC_ENCRYPTION_KEY must be a 64-char hex string (32 bytes) in production')
    }
    // Dev fallback: a fixed zero key so the app starts without config
    return Buffer.alloc(32, 0)
  }
  return Buffer.from(hex, 'hex')
}

/**
 * AES-256-GCM encrypt.
 * Returns `<iv_hex>:<authTag_hex>:<ciphertext_hex>`.
 */
export function encrypt(plaintext: string): string {
  const key = getKey()
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const authTag = cipher.getAuthTag()
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`
}

/**
 * Deterministic HMAC-SHA256 of a sensitive identifier.
 *
 * Used to enforce "one identity number, one account" without storing the
 * identifier in a comparable form. The keyed hash never leaves the server.
 */
export function deterministicIdHash(value: string): string {
  const key = process.env.KYC_HASH_KEY ?? process.env.JWT_SECRET ?? ''
  if (!key) {
    throw new Error('KYC_HASH_KEY (or JWT_SECRET) must be set to hash identities')
  }
  return createHmac('sha256', key).update(value).digest('hex')
}

/**
 * AES-256-GCM decrypt.
 * Accepts the format produced by `encrypt`.
 */
export function decrypt(ciphertext: string): string {
  const key = getKey()
  const [ivHex, authTagHex, dataHex] = ciphertext.split(':')
  if (!ivHex || !authTagHex || !dataHex) throw new Error('Invalid ciphertext format')
  const iv = Buffer.from(ivHex, 'hex')
  const authTag = Buffer.from(authTagHex, 'hex')
  const data = Buffer.from(dataHex, 'hex')
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(authTag)
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
}
