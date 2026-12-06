ALTER TABLE "Provider"
  ADD COLUMN IF NOT EXISTS "baseUrl" TEXT,
  ADD COLUMN IF NOT EXISTS "apiKeyEnv" TEXT,
  ADD COLUMN IF NOT EXISTS "resolvePath" TEXT NOT NULL DEFAULT '/resolve-bundle',
  ADD COLUMN IF NOT EXISTS "purchasePath" TEXT NOT NULL DEFAULT '/purchase',
  ADD COLUMN IF NOT EXISTS "verifyPath" TEXT NOT NULL DEFAULT '/verify-delivery',
  ADD COLUMN IF NOT EXISTS "timeoutMs" INTEGER NOT NULL DEFAULT 15000;

ALTER TABLE "WalletPayment"
  ADD COLUMN IF NOT EXISTS "gateway" TEXT NOT NULL DEFAULT 'Manual',
  ADD COLUMN IF NOT EXISTS "method" TEXT NOT NULL DEFAULT 'Bank Transfer',
  ADD COLUMN IF NOT EXISTS "proofUrl" TEXT,
  ADD COLUMN IF NOT EXISTS "reviewedById" TEXT,
  ADD COLUMN IF NOT EXISTS "reviewNote" TEXT;

CREATE TABLE IF NOT EXISTS "PaymentMethod" (
  "id" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "gateway" TEXT NOT NULL DEFAULT 'Manual',
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "instructions" TEXT,
  "accountName" TEXT,
  "accountNumber" TEXT,
  "bankName" TEXT,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PaymentMethod_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "PaymentMethod_key_key" ON "PaymentMethod"("key");
CREATE INDEX IF NOT EXISTS "PaymentMethod_isActive_sortOrder_idx"
  ON "PaymentMethod"("isActive", "sortOrder");
