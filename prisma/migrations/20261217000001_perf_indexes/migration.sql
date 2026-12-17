-- Hot-path composite index: wallet history, admin per-user lists, BI all
-- filter on (userId, date) ordered desc.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Transaction_userId_date_idx"
  ON "Transaction"("userId", date DESC);

-- Provider analytics filter on (providerId, date).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Transaction_providerId_date_idx"
  ON "Transaction"("providerId", date DESC);

-- AuditLog retention: bulk-delete by age uses this index.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "AuditLog_createdAt_idx"
  ON "AuditLog"("createdAt");

-- ProviderPriceHistory retention index.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "ProviderPriceHistory_sampledAt_idx"
  ON "ProviderPriceHistory"("sampledAt");

-- PriceQuote cleanup: expired/consumed quotes accumulate indefinitely.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "PriceQuote_status_expiresAt_idx"
  ON "PriceQuote"(status, "expiresAt");
