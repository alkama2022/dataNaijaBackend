-- AlterTable: extend the Provider model with health, wallet, credential and
-- routing-priority fields.
ALTER TABLE "Provider" ADD COLUMN "walletLowThreshold" INTEGER NOT NULL DEFAULT 10000;
ALTER TABLE "Provider" ADD COLUMN "maxSingleTransaction" INTEGER;
ALTER TABLE "Provider" ADD COLUMN "lastHealthCheckAt" TIMESTAMP(3);
ALTER TABLE "Provider" ADD COLUMN "healthStatus" TEXT;
ALTER TABLE "Provider" ADD COLUMN "supportedNetworks" JSON;
ALTER TABLE "Provider" ADD COLUMN "supportedServices" JSON;
ALTER TABLE "Provider" ADD COLUMN "credentialLastRotatedAt" TIMESTAMP(3);
ALTER TABLE "Provider" ADD COLUMN "defaultRoutingPriority" INTEGER NOT NULL DEFAULT 0;

-- CreateTable: ProviderHealthCheck
CREATE TABLE "ProviderHealthCheck" (
    "id" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "responseMs" INTEGER,
    "error" TEXT,
    "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProviderHealthCheck_pkey" PRIMARY KEY ("id")
);

-- CreateTable: ProviderRoutingPriority
CREATE TABLE "ProviderRoutingPriority" (
    "id" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "networkId" TEXT,
    "planId" TEXT,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProviderRoutingPriority_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProviderHealthCheck_providerId_checkedAt_idx" ON "ProviderHealthCheck"("providerId", "checkedAt");

-- CreateIndex
CREATE INDEX "ProviderHealthCheck_status_checkedAt_idx" ON "ProviderHealthCheck"("status", "checkedAt");

-- CreateIndex
CREATE INDEX "ProviderRoutingPriority_providerId_idx" ON "ProviderRoutingPriority"("providerId");

-- CreateIndex
CREATE INDEX "ProviderRoutingPriority_networkId_idx" ON "ProviderRoutingPriority"("networkId");

-- CreateIndex
CREATE INDEX "ProviderRoutingPriority_planId_idx" ON "ProviderRoutingPriority"("planId");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderRoutingPriority_providerId_networkId_planId_key" ON "ProviderRoutingPriority"("providerId", "networkId", "planId");

-- AddForeignKey
ALTER TABLE "ProviderHealthCheck" ADD CONSTRAINT "ProviderHealthCheck_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "Provider"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderRoutingPriority" ADD CONSTRAINT "ProviderRoutingPriority_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "Provider"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderRoutingPriority" ADD CONSTRAINT "ProviderRoutingPriority_networkId_fkey" FOREIGN KEY ("networkId") REFERENCES "Network"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderRoutingPriority" ADD CONSTRAINT "ProviderRoutingPriority_planId_fkey" FOREIGN KEY ("planId") REFERENCES "DataPlan"("id") ON DELETE SET NULL ON UPDATE CASCADE;
