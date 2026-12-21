-- Track the Stripe attempt count stored with a reconciled decline so a status
-- read cannot reapply a decline that a fresh retry already cleared.
ALTER TABLE "payments" ADD COLUMN "stripe_attempt_count" INTEGER;

-- Upgrade shipping zones seeded before the checkout release (spec 0009).
-- The earlier migration only inserted missing zones, so existing rows kept the
-- pre checkout rates (Domestic BD at 80 BDT / 0 USD per item 20, no
-- International zone), which priced USD domestic shipping at zero.
UPDATE "shipping_zones"
SET
    "base_rate_bdt" = 170.00,
    "base_rate_usd" = 2.00,
    "per_item_rate_bdt" = 0.00,
    "per_item_rate_usd" = 0.00,
    "countries" = ARRAY['BD']::TEXT[],
    "is_active" = true,
    "updated_at" = CURRENT_TIMESTAMP
WHERE "name" = 'Domestic BD'
    AND "countries" = ARRAY['BD']::TEXT[]
    AND "base_rate_bdt" = 80.00
    AND "base_rate_usd" = 0.00
    AND "per_item_rate_bdt" = 20.00
    AND "per_item_rate_usd" = 0.00
    AND "is_active" = true;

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
