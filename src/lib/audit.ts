import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'

export interface AuditEntry {
  actorType: 'customer' | 'admin' | 'system' | 'worker'
  actorId?: string
  customerId?: string
  transactionRef?: string
  eventType: string
  previousState?: Record<string, unknown>
  newState?: Record<string, unknown>
  outcome: 'success' | 'failure' | 'skipped'
  correlationId?: string
  metadata?: Record<string, unknown>
}

/**
 * Write an audit log entry.
 * Never throws: logs the error and returns if the write fails.
 * NEVER include kycId values in metadata.
 */
export async function writeAuditLog(entry: AuditEntry): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        actorType: entry.actorType,
        actorId: entry.actorId ?? null,
        customerId: entry.customerId ?? null,
        transactionRef: entry.transactionRef ?? null,
        eventType: entry.eventType,
        // Prisma's NullableJson fields accept undefined to store null in DB
        previousState: entry.previousState as object | undefined,
        newState: entry.newState as object | undefined,
        outcome: entry.outcome,
        correlationId: entry.correlationId ?? null,
        metadata: entry.metadata as object | undefined,
      },
    })
  } catch (error) {
    logger.error({ event: 'audit.write.failed', error, eventType: entry.eventType })
  }
}
