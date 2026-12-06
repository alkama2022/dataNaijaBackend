-- AlterTable: add unique constraint on Referral(referrerId, friendId)
CREATE UNIQUE INDEX "Referral_referrerId_friendId_key" ON "Referral"("referrerId", "friendId");
