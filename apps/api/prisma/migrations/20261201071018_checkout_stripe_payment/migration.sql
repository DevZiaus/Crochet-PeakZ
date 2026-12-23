-- CreateEnum
CREATE TYPE "order_cancel_reason" AS ENUM ('EXPIRED', 'REPLACED', 'PAYMENT_FAILED');

-- CreateEnum
CREATE TYPE "payment_attempt_status" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED', 'CANCELLED');

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "cancel_reason" "order_cancel_reason",
ADD COLUMN     "cancelled_at" TIMESTAMP(3),
ADD COLUMN     "checkout_fingerprint" VARCHAR(64),
ADD COLUMN     "expires_at" TIMESTAMP(3),
ADD COLUMN     "paid_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "payments" (
    "id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "gateway" "payment_gateway" NOT NULL,
    "provider_reference" VARCHAR(255) NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" "currency_code" NOT NULL,
    "status" "payment_attempt_status" NOT NULL DEFAULT 'PENDING',
    "failure_code" VARCHAR(100),
    "failure_message" VARCHAR(500),
    "last_stripe_event_created_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_events" (
    "id" TEXT NOT NULL,
    "provider" "payment_gateway" NOT NULL,
    "event_id" VARCHAR(255) NOT NULL,
    "type" VARCHAR(100) NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMP(3),

    CONSTRAINT "webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_number_counters" (
    "day" DATE NOT NULL,
    "last_value" INTEGER NOT NULL,

    CONSTRAINT "order_number_counters_pkey" PRIMARY KEY ("day")
);

-- CreateIndex
CREATE UNIQUE INDEX "payments_provider_reference_key" ON "payments"("provider_reference");

-- CreateIndex
CREATE INDEX "payments_order_id_idx" ON "payments"("order_id");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_events_provider_event_id_key" ON "webhook_events"("provider", "event_id");

-- CreateIndex
CREATE INDEX "orders_user_id_order_status_idx" ON "orders"("user_id", "order_status");

-- CreateIndex
CREATE INDEX "orders_order_status_expires_at_idx" ON "orders"("order_status", "expires_at");

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Seed default shipping zones idempotently for fresh deployments
INSERT INTO "shipping_zones" (
    "id",
    "name",
    "countries",
    "base_rate_bdt",
    "base_rate_usd",
    "per_item_rate_bdt",
    "per_item_rate_usd",
    "is_active",
    "created_at",
    "updated_at"
)
SELECT
    '01930000-0000-7000-8000-000000000001',
    'Domestic BD',
    ARRAY['BD']::TEXT[],
    170.00,
    2.00,
    0.00,
    0.00,
    true,
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP
WHERE NOT EXISTS (
    SELECT 1 FROM "shipping_zones" WHERE "name" = 'Domestic BD'
);

INSERT INTO "shipping_zones" (
    "id",
    "name",
    "countries",
    "base_rate_bdt",
    "base_rate_usd",
    "per_item_rate_bdt",
    "per_item_rate_usd",
    "is_active",
    "created_at",
    "updated_at"
)
SELECT
    '01930000-0000-7000-8000-000000000002',
    'International',
    ARRAY['*']::TEXT[],
    2500.00,
    20.00,
    0.00,
    0.00,
    true,
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP
WHERE NOT EXISTS (
    SELECT 1 FROM "shipping_zones" WHERE "name" = 'International'
);
