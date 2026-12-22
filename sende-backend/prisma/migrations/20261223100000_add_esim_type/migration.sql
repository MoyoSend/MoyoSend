-- Travel eSIM orders reuse the bill-payment pipeline.
ALTER TYPE "BillPaymentType" ADD VALUE IF NOT EXISTS 'ESIM';
