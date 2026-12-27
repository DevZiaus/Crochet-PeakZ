-- Add delivery window, tracking URL, and historical line item snapshots.
ALTER TABLE "orders"
  ADD COLUMN "estimated_delivery_min" DATE,
  ADD COLUMN "estimated_delivery_max" DATE,
  ADD COLUMN "tracking_url" VARCHAR(500);

ALTER TABLE "order_items"
  ADD COLUMN "product_slug" VARCHAR(255),
  ADD COLUMN "image_key" VARCHAR(500);

CREATE TABLE "order_status_events" (
  "id" TEXT NOT NULL,
  "order_id" TEXT NOT NULL,
  "status" "order_status" NOT NULL,
  "note" VARCHAR(500),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "order_status_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "order_status_events_order_id_created_at_idx"
  ON "order_status_events"("order_id", "created_at");

CREATE INDEX "orders_user_id_created_at_idx"
  ON "orders"("user_id", "created_at" DESC);

ALTER TABLE "order_status_events"
  ADD CONSTRAINT "order_status_events_order_id_fkey"
  FOREIGN KEY ("order_id") REFERENCES "orders"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "orders"
  ADD CONSTRAINT "orders_estimated_delivery_window_check"
  CHECK (
    ("estimated_delivery_min" IS NULL AND "estimated_delivery_max" IS NULL)
    OR (
      "estimated_delivery_min" IS NOT NULL
      AND "estimated_delivery_max" IS NOT NULL
      AND "estimated_delivery_max" >= "estimated_delivery_min"
    )
  );

-- Ensure the shipping policy exists without overwriting an edited policy.
INSERT INTO "store_settings" (
  "id",
  "key",
  "value",
  "description",
  "created_at",
  "updated_at"
)
SELECT
  uuidv7()::text,
  'shipping_policy',
  '{"freeShippingThresholdBdt":5000,"freeShippingThresholdUsd":60,"processingDays":3,"domesticDeliveryDays":"5-7","internationalDeliveryDays":"14-21"}'::jsonb,
  'Shipping and delivery lead time policy',
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
WHERE NOT EXISTS (
  SELECT 1 FROM "store_settings" WHERE "key" = 'shipping_policy'
);

-- Backfill status history for any order that predates order_status_events.
WITH orders_missing_events AS (
  SELECT o.*
  FROM "orders" o
  WHERE NOT EXISTS (
    SELECT 1
    FROM "order_status_events" e
    WHERE e."order_id" = o.id
  )
),
candidate_events AS (
  SELECT
    o.id AS order_id,
    'PENDING_PAYMENT'::"order_status" AS status,
    NULL::VARCHAR(500) AS note,
    o.created_at
  FROM orders_missing_events o
  UNION ALL
  SELECT
    o.id,
    'CONFIRMED'::"order_status",
    NULL::VARCHAR(500),
    o.paid_at
  FROM orders_missing_events o
  WHERE o.paid_at IS NOT NULL
  UNION ALL
  SELECT
    o.id,
    'CANCELLED'::"order_status",
    CASE o.cancel_reason
      WHEN 'EXPIRED' THEN 'payment window expired'
      WHEN 'PAYMENT_FAILED' THEN 'payment did not go through'
      WHEN 'PAYMENT_MISMATCH' THEN 'payment verification failed'
      WHEN 'REPLACED' THEN 'replaced by a newer checkout attempt'
      ELSE NULL
    END::VARCHAR(500),
    o.cancelled_at
  FROM orders_missing_events o
  WHERE o.cancelled_at IS NOT NULL AND o.cancel_reason IS NOT NULL
  UNION ALL
  SELECT
    o.id,
    o.order_status,
    CASE
      WHEN o.order_status = 'CANCELLED' THEN
        CASE o.cancel_reason
          WHEN 'EXPIRED' THEN 'payment window expired'
          WHEN 'PAYMENT_FAILED' THEN 'payment did not go through'
          WHEN 'PAYMENT_MISMATCH' THEN 'payment verification failed'
          WHEN 'REPLACED' THEN 'replaced by a newer checkout attempt'
          ELSE NULL
        END
      ELSE NULL
    END::VARCHAR(500),
    o.updated_at
  FROM orders_missing_events o
  WHERE o.order_status <> 'PENDING_PAYMENT'
    AND NOT (o.order_status = 'CONFIRMED' AND o.paid_at IS NOT NULL)
    AND NOT (
      o.order_status = 'CANCELLED'
      AND o.cancelled_at IS NOT NULL
      AND o.cancel_reason IS NOT NULL
    )
)
INSERT INTO "order_status_events" ("id", "order_id", "status", "note", "created_at")
SELECT uuidv7()::text, c.order_id, c.status, c.note, c.created_at
FROM candidate_events c;

-- Backfill historical line item snapshots.
UPDATE "order_items" oi
SET "product_slug" = p."slug"
FROM "products" p
WHERE p."id" = oi."product_id"
  AND oi."product_slug" IS NULL;

UPDATE "order_items" oi
SET "image_key" = primary_image."image_url"
FROM (
  SELECT DISTINCT ON ("product_id")
    "product_id",
    "image_url"
  FROM "product_images"
  ORDER BY "product_id", "is_primary" DESC, "display_order" ASC, "id" ASC
) primary_image
WHERE primary_image."product_id" = oi."product_id"
  AND oi."image_key" IS NULL;

-- Backfill delivery windows for already confirmed physical orders.
WITH raw_policy AS (
  SELECT "value"
  FROM "store_settings"
  WHERE "key" = 'shipping_policy'
  LIMIT 1
),
validated_policy AS (
  SELECT
    CASE
      WHEN "value"->>'processingDays' ~ '^\d+$'
        AND ("value"->>'processingDays')::INT BETWEEN 0 AND 60
      THEN ("value"->>'processingDays')::INT
      ELSE 3
    END AS processing_days,
    CASE
      WHEN "value"->>'domesticDeliveryDays' ~ '^\d+(-\d+)?$'
        AND split_part("value"->>'domesticDeliveryDays', '-', 1)::INT BETWEEN 0 AND 180
        AND COALESCE(NULLIF(split_part("value"->>'domesticDeliveryDays', '-', 2), ''), split_part("value"->>'domesticDeliveryDays', '-', 1))::INT BETWEEN 0 AND 180
        AND split_part("value"->>'domesticDeliveryDays', '-', 1)::INT
          <= COALESCE(NULLIF(split_part("value"->>'domesticDeliveryDays', '-', 2), ''), split_part("value"->>'domesticDeliveryDays', '-', 1))::INT
      THEN split_part("value"->>'domesticDeliveryDays', '-', 1)::INT
      ELSE 5
    END AS domestic_min,
    CASE
      WHEN "value"->>'domesticDeliveryDays' ~ '^\d+(-\d+)?$'
        AND split_part("value"->>'domesticDeliveryDays', '-', 1)::INT BETWEEN 0 AND 180
        AND COALESCE(NULLIF(split_part("value"->>'domesticDeliveryDays', '-', 2), ''), split_part("value"->>'domesticDeliveryDays', '-', 1))::INT BETWEEN 0 AND 180
        AND split_part("value"->>'domesticDeliveryDays', '-', 1)::INT
          <= COALESCE(NULLIF(split_part("value"->>'domesticDeliveryDays', '-', 2), ''), split_part("value"->>'domesticDeliveryDays', '-', 1))::INT
      THEN COALESCE(NULLIF(split_part("value"->>'domesticDeliveryDays', '-', 2), ''), split_part("value"->>'domesticDeliveryDays', '-', 1))::INT
      ELSE 7
    END AS domestic_max,
    CASE
      WHEN "value"->>'internationalDeliveryDays' ~ '^\d+(-\d+)?$'
        AND split_part("value"->>'internationalDeliveryDays', '-', 1)::INT BETWEEN 0 AND 180
        AND COALESCE(NULLIF(split_part("value"->>'internationalDeliveryDays', '-', 2), ''), split_part("value"->>'internationalDeliveryDays', '-', 1))::INT BETWEEN 0 AND 180
        AND split_part("value"->>'internationalDeliveryDays', '-', 1)::INT
          <= COALESCE(NULLIF(split_part("value"->>'internationalDeliveryDays', '-', 2), ''), split_part("value"->>'internationalDeliveryDays', '-', 1))::INT
      THEN split_part("value"->>'internationalDeliveryDays', '-', 1)::INT
      ELSE 14
    END AS international_min,
    CASE
      WHEN "value"->>'internationalDeliveryDays' ~ '^\d+(-\d+)?$'
        AND split_part("value"->>'internationalDeliveryDays', '-', 1)::INT BETWEEN 0 AND 180
        AND COALESCE(NULLIF(split_part("value"->>'internationalDeliveryDays', '-', 2), ''), split_part("value"->>'internationalDeliveryDays', '-', 1))::INT BETWEEN 0 AND 180
        AND split_part("value"->>'internationalDeliveryDays', '-', 1)::INT
          <= COALESCE(NULLIF(split_part("value"->>'internationalDeliveryDays', '-', 2), ''), split_part("value"->>'internationalDeliveryDays', '-', 1))::INT
      THEN COALESCE(NULLIF(split_part("value"->>'internationalDeliveryDays', '-', 2), ''), split_part("value"->>'internationalDeliveryDays', '-', 1))::INT
      ELSE 21
    END AS international_max
  FROM raw_policy
),
effective_policy AS (
  SELECT
    COALESCE((SELECT processing_days FROM validated_policy), 3) AS processing_days,
    COALESCE((SELECT domestic_min FROM validated_policy), 5) AS domestic_min,
    COALESCE((SELECT domestic_max FROM validated_policy), 7) AS domestic_max,
    COALESCE((SELECT international_min FROM validated_policy), 14) AS international_min,
    COALESCE((SELECT international_max FROM validated_policy), 21) AS international_max
),
eligible_orders AS (
  SELECT
    o.id,
    ((o."paid_at" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dhaka')::DATE AS paid_date_dhaka,
    UPPER(COALESCE(o."shipping_address"->>'countryCode', '')) = 'BD' AS is_domestic,
    GREATEST(
      (SELECT processing_days FROM effective_policy),
      COALESCE((
        SELECT MAX(p."lead_time_days")
        FROM "order_items" oi
        JOIN "products" p ON p."id" = oi."product_id"
        WHERE oi."order_id" = o.id
      ), 0)
    ) AS prep_days
  FROM "orders" o
  WHERE o."digital_only" = FALSE
    AND o."paid_at" IS NOT NULL
    AND o."order_status" NOT IN ('PENDING_PAYMENT', 'CANCELLED', 'REFUNDED')
    AND o."estimated_delivery_min" IS NULL
    AND o."estimated_delivery_max" IS NULL
)
UPDATE "orders" o
SET
  "estimated_delivery_min" = e.paid_date_dhaka + (
    e.prep_days + CASE WHEN e.is_domestic THEN ep.domestic_min ELSE ep.international_min END
  ),
  "estimated_delivery_max" = e.paid_date_dhaka + (
    e.prep_days + CASE WHEN e.is_domestic THEN ep.domestic_max ELSE ep.international_max END
  )
FROM eligible_orders e
CROSS JOIN effective_policy ep
WHERE o."id" = e.id;
