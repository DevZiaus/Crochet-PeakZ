-- Stripe PaymentIntents do not expose an attempt count. Track a stable
-- fingerprint of the failed attempt instead, so a status read can tell a fresh
-- decline after a retry apart from the one the retry already cleared.
ALTER TABLE "payments"
RENAME COLUMN "stripe_attempt_count" TO "failure_fingerprint";

ALTER TABLE "payments"
ALTER COLUMN "failure_fingerprint" TYPE TEXT
USING "failure_fingerprint"::TEXT;
