-- CreateEnum
CREATE TYPE "FundingMethod" AS ENUM ('CARD', 'OPEN_BANKING');

-- AlterTable
ALTER TABLE "Transaction" ADD COLUMN "fundingMethod" "FundingMethod" NOT NULL DEFAULT 'CARD';
ALTER TABLE "Transaction" ADD COLUMN "gocardlessBillingRequestId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Transaction_gocardlessBillingRequestId_key" ON "Transaction"("gocardlessBillingRequestId");
