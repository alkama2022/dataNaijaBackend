ALTER TABLE "Transaction"
ADD COLUMN "providerReference" TEXT;

ALTER TABLE "Transaction"
ADD COLUMN "providerCost" INTEGER;

CREATE TABLE "WalletPayment" (
    "id" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'NGN',
    "status" TEXT NOT NULL DEFAULT 'Pending',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    CONSTRAINT "WalletPayment_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "WalletPayment_reference_key" ON "WalletPayment"("reference");
CREATE INDEX "WalletPayment_userId_status_idx" ON "WalletPayment"("userId", "status");

ALTER TABLE "WalletPayment"
ADD CONSTRAINT "WalletPayment_userId_fkey"
FOREIGN KEY ("userId") REFERENCES "User"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "RateLimitBucket" (
    "key" TEXT NOT NULL,
    "count" INTEGER NOT NULL,
    "resetAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "RateLimitBucket_pkey" PRIMARY KEY ("key")
);

CREATE INDEX "RateLimitBucket_resetAt_idx" ON "RateLimitBucket"("resetAt");

CREATE TABLE "ReferralReward" (
    "id" TEXT NOT NULL,
    "transactionRef" TEXT NOT NULL,
    "referrerId" TEXT NOT NULL,
    "friendId" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "firstPurchase" BOOLEAN NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ReferralReward_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ReferralReward_transactionRef_key"
ON "ReferralReward"("transactionRef");
CREATE INDEX "ReferralReward_referrerId_createdAt_idx"
ON "ReferralReward"("referrerId", "createdAt");

ALTER TABLE "ReferralReward"
ADD CONSTRAINT "ReferralReward_transactionRef_fkey"
FOREIGN KEY ("transactionRef") REFERENCES "Transaction"("ref")
ON DELETE CASCADE ON UPDATE CASCADE;
