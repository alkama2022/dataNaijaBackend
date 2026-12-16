-- Add deterministic KYC identity hash for one-identity-one-account enforcement.
-- The column is nullable so existing verified accounts migrate without data loss;
-- a future optional job can backfill via deterministicIdHash(kycType + ':' + decrypt(kycId)).
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "kycIdHash" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "User_kycIdHash_key" ON "User"("kycIdHash");
