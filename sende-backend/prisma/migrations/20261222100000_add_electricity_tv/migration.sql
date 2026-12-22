-- Electricity and TV bill payments.
ALTER TYPE "BillPaymentType" ADD VALUE IF NOT EXISTS 'ELECTRICITY';
ALTER TYPE "BillPaymentType" ADD VALUE IF NOT EXISTS 'TV';

ALTER TABLE "BillPayment" ADD COLUMN "accountRef" TEXT;
ALTER TABLE "BillPayment" ADD COLUMN "deliveryToken" TEXT;
