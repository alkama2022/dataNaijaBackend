import pino from 'pino'

/**
 * Structured application logger.
 *
 * FORBIDDEN FIELDS — never log these values anywhere in the app:
 *   - password / passwordHash
 *   - token / accessToken / refreshToken / jwtSecret
 *   - kycId (BVN or NIN)
 *   - cardNumber / cvv / pan
 */

export interface LogContext {
  service?: string
  event?: string
  requestId?: string
  userId?: string
  transactionRef?: string
  errorCode?: string
  durationMs?: number
}

const isProduction = process.env.NODE_ENV === 'production'

export const logger = pino(
  {
    level: process.env.LOG_LEVEL ?? 'info',
    base: { app: 'datanaija', env: process.env.NODE_ENV },
    ...(isProduction
      ? { timestamp: pino.stdTimeFunctions.isoTime }
      : {}),
  },
  isProduction
    ? undefined
    : pino.transport({ target: 'pino-pretty', options: { colorize: true } })
)
