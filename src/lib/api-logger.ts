import { NextRequest, NextResponse } from 'next/server'
import { logger } from '@/lib/logger'
import { generateRequestId } from '@/lib/request-context'

type Handler = (request: NextRequest, context?: unknown) => Promise<NextResponse>

export function withLogging(handler: Handler): Handler {
  return async (request: NextRequest, context?: unknown) => {
    const requestId = generateRequestId()
    const start = Date.now()
    // Do NOT log request body — may contain passwords or identity numbers
    logger.info({
      event: 'api.request',
      requestId,
      method: request.method,
      path: new URL(request.url).pathname,
    })
    const response = await handler(request, context)
    const durationMs = Date.now() - start
    logger.info({
      event: 'api.response',
      requestId,
      method: request.method,
      path: new URL(request.url).pathname,
      status: response.status,
      durationMs,
    })
    response.headers.set('x-request-id', requestId)
    return response
  }
}
