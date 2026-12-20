-- Naira checkout (Paystack) for bill payments.
ALTER TABLE "BillPayment" ADD COLUMN "paymentProvider" TEXT NOT NULL DEFAULT 'STRIPE';
ALTER TABLE "BillPayment" ADD COLUMN "paystackReference" TEXT;
CREATE UNIQUE INDEX "BillPayment_paystackReference_key" ON "BillPayment"("paystackReference");
