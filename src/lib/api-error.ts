export const ErrorCode = {
  // Auth
  UNAUTHORIZED: 'UNAUTHORIZED',
  INVALID_TOKEN: 'INVALID_TOKEN',
  ACCOUNT_SUSPENDED: 'ACCOUNT_SUSPENDED',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  ACCOUNT_EXISTS: 'ACCOUNT_EXISTS',
  // Input
  INVALID_INPUT: 'INVALID_INPUT',
  NOT_FOUND: 'NOT_FOUND',
  // Rate limiting
  RATE_LIMITED: 'RATE_LIMITED',
  // Payment
  PAYMENT_FAILED: 'PAYMENT_FAILED',
  PAYMENT_ALREADY_CREDITED: 'PAYMENT_ALREADY_CREDITED',
  GATEWAY_ERROR: 'GATEWAY_ERROR',
  INVALID_WEBHOOK_SIGNATURE: 'INVALID_WEBHOOK_SIGNATURE',
  // Purchase
  INSUFFICIENT_BALANCE: 'INSUFFICIENT_BALANCE',
  PLAN_NOT_FOUND: 'PLAN_NOT_FOUND',
  PLAN_UNAVAILABLE: 'PLAN_UNAVAILABLE',
  PURCHASE_FAILED: 'PURCHASE_FAILED',
  KYC_REQUIRED: 'KYC_REQUIRED',
  // KYC
  KYC_VERIFICATION_FAILED: 'KYC_VERIFICATION_FAILED',
  KYC_ALREADY_VERIFIED: 'KYC_ALREADY_VERIFIED',
  // Wallet
  WALLET_CREDIT_FAILED: 'WALLET_CREDIT_FAILED',
  // Auto-Buy
  AUTO_BUY_NOT_FOUND: 'AUTO_BUY_NOT_FOUND',
  AUTO_BUY_INVALID: 'AUTO_BUY_INVALID',
  // General
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const

export type ErrorCode = typeof ErrorCode[keyof typeof ErrorCode]

export interface ApiErrorResponse {
  error: string
  code: ErrorCode
  requestId: string
}

export function createErrorResponse(
  code: ErrorCode,
  message: string,
  requestId: string,
  status: number
): { body: ApiErrorResponse; status: number } {
  // In production, never forward raw exception messages for internal errors
  // Always sanitize for production; in dev include full message for debugging
  const safeMessage =
    process.env.NODE_ENV === 'production'
      ? 'Internal server error'
      : message
  return {
    body: { error: safeMessage, code, requestId },
    status,
  }
}
