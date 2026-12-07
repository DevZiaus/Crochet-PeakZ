-- AlterEnum
ALTER TYPE "order_cancel_reason" ADD VALUE 'PAYMENT_MISMATCH';

-- CreateEnum
CREATE TYPE "payment_refund_status" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED', 'CANCELED');

-- AlterTable
ALTER TABLE "payments" ADD COLUMN     "refund_failure_reason" VARCHAR(255),
ADD COLUMN     "refund_id" VARCHAR(255),
ADD COLUMN     "refund_status" "payment_refund_status";

-- CreateIndex
CREATE UNIQUE INDEX "payments_refund_id_key" ON "payments"("refund_id");
