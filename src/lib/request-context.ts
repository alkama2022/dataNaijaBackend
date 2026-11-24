import crypto from 'crypto'

export interface RequestContext {
  requestId: string
  userId?: string
}

export function generateRequestId(): string {
  return crypto.randomUUID()
}
