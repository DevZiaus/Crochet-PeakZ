/**
 * Database fixtures for the browser auth tests.
 *
 * Verification and reset links are only useful while the raw token exists in
 * the email. The API stores an HMAC of that token, never the raw value, so a
 * browser test cannot recover a token from the database. This helper writes a
 * known token hash for a test account instead, which lets the suite drive the
 * real link, screen, proxy, and API without depending on a mailbox.
 *
 * Accounts created here are deleted when the test finishes.
 */
import path from "node:path";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { hash } from "bcryptjs";
import { config } from "dotenv";
import { Client, type QueryResultRow } from "pg";

config({ path: path.resolve(process.cwd(), "apps/api/.env"), quiet: true });

const DEFAULT_PASSWORD = "correct horse battery";
const DEFAULT_NAME = "E2E Customer";
const VERIFICATION_LIFETIME_MS = 24 * 60 * 60 * 1000;
const RESET_LIFETIME_MS = 60 * 60 * 1000;
const RESEND_AGE_MS = 2 * 60 * 1000;

/** A role accepted by the users table. */
export type TestUserRole = "CUSTOMER" | "ADMIN";

/** A test account and the password it was created with. */
export interface TestUser {
  id: string;
  email: string;
  password: string;
}

/** Options for a new test account. */
export interface CreateUserOptions {
  email?: string;
  password?: string;
  role?: TestUserRole;
  verified?: boolean;
}

/** Options for a verification token. */
export interface VerificationTokenOptions {
  expiresAt?: Date;
  sentAt?: Date;
}

/** One recorded status event for a seeded order. */
export interface SeedOrderStatusEvent {
  status:
    | "PENDING_PAYMENT"
    | "CONFIRMED"
    | "PROCESSING"
    | "HANDCRAFTING"
    | "READY_TO_SHIP"
    | "SHIPPED"
    | "DELIVERED"
    | "CANCELLED"
    | "REFUNDED";
  note?: string | null;
  createdAt: Date;
}

/** Options for seeding an order directly in PostgreSQL. */
export interface SeedOrderOptions {
  userId: string;
  orderNumber?: string;
  orderStatus?:
    | "PENDING_PAYMENT"
    | "CONFIRMED"
    | "PROCESSING"
    | "HANDCRAFTING"
    | "READY_TO_SHIP"
    | "SHIPPED"
    | "DELIVERED"
    | "CANCELLED"
    | "REFUNDED";
  paymentStatus?: "UNPAID" | "PAID" | "FAILED" | "REFUNDED";
  cancelReason?:
    "EXPIRED" | "PAYMENT_FAILED" | "PAYMENT_MISMATCH" | "REPLACED" | null;
  refundStatus?: "PENDING" | "SUCCEEDED" | "FAILED" | "CANCELED" | null;
  productSlug?: string;
  notes?: string | null;
  createdAt?: Date;
  paidAt?: Date | null;
  cancelledAt?: Date | null;
  estimatedDeliveryMin?: string | null;
  estimatedDeliveryMax?: string | null;
  courierName?: string | null;
  trackingNumber?: string | null;
  trackingUrl?: string | null;
  statusEvents?: SeedOrderStatusEvent[];
  quantity?: number;
  unitPrice?: number;
}

/** A seeded order's identifiers. */
export interface SeededOrder {
  id: string;
  orderNumber: string;
}

let seedOrderCounter = 0;

/** Options for a reset token. */
export interface ResetTokenOptions {
  expiresAt?: Date;
}

/** The fields the tests read back from a user row. */
interface UserRow extends QueryResultRow {
  emailVerified: boolean;
  emailVerificationToken: string | null;
  failedLoginAttempts: number;
  role: string;
  passwordHash: string | null;
}

/** Reads a required environment value, failing with a useful message. */
function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `${name} is required for the browser tests. Start from apps/api/.env.`,
    );
  }
  return value;
}

/**
 * Creates a random opaque token in the format the API issues.
 *
 * @returns A URL safe token for a verification or reset link.
 */
export function createOpaqueToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Hashes a token the same way the API does before storing it. */
function hashOpaqueToken(token: string): string {
  return createHmac("sha256", requiredEnv("JWT_REFRESH_SECRET"))
    .update(token)
    .digest("hex");
}

/**
 * Formats an instant as the UTC wall time Prisma stores in a timestamp column.
 *
 * PostgreSQL stores `timestamp(3)` without a zone. A Date handed straight to
 * `pg` is written in the server's local zone, while Prisma reads the same
 * column as UTC, which moves the value by the local offset. Writing the UTC
 * text keeps the fixture and the API on the same clock.
 */
function utcTimestamp(value: Date): string {
  return value.toISOString().slice(0, 23).replace("T", " ");
}

/** Owns one database connection and the accounts a test created. */
export class AuthDatabase {
  private readonly createdUserIds: string[] = [];
  private readonly trackedWebhookEventIds: string[] = [];

  private constructor(private readonly client: Client) {}

  /**
   * Opens a connection using the API database URL.
   *
   * @returns A fixture ready for a test.
   */
  static async open(): Promise<AuthDatabase> {
    const client = new Client({
      connectionString: requiredEnv("DATABASE_URL"),
    });
    await client.connect();
    return new AuthDatabase(client);
  }

  /**
   * Creates a verified or unverified local account.
   *
   * @param options Values to override for the account.
   * @returns The account, including the password for signing in.
   */
  async createUser(options: CreateUserOptions = {}): Promise<TestUser> {
    const id = randomUUID();
    const email =
      options.email ??
      `e2e-${String(Date.now())}-${randomUUID().slice(0, 8)}@example.com`;
    const password = options.password ?? DEFAULT_PASSWORD;
    const role = options.role ?? "CUSTOMER";
    const verified = options.verified ?? true;
    const passwordHash = await hash(password, 10);
    const now = utcTimestamp(new Date());

    await this.client.query(
      `INSERT INTO users
        (id, name, email, password_hash, role, email_verified, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
      [id, DEFAULT_NAME, email, passwordHash, role, verified, now],
    );
    this.createdUserIds.push(id);

    return { id, email, password };
  }

  /**
   * Attaches a known verification token to an account.
   *
   * @param userId Account that owns the token.
   * @param token Raw token to place in the test link.
   * @param options Expiry and last sent time.
   */
  async issueEmailVerification(
    userId: string,
    token: string,
    options: VerificationTokenOptions = {},
  ): Promise<void> {
    const expiresAt =
      options.expiresAt ?? new Date(Date.now() + VERIFICATION_LIFETIME_MS);
    const sentAt = options.sentAt ?? new Date(Date.now() - RESEND_AGE_MS);
    const now = utcTimestamp(new Date());

    await this.client.query(
      `UPDATE users
       SET email_verification_token = $2,
           email_verification_expires_at = $3,
           email_verification_sent_at = $4,
           updated_at = $5
       WHERE id = $1`,
      [
        userId,
        hashOpaqueToken(token),
        utcTimestamp(expiresAt),
        utcTimestamp(sentAt),
        now,
      ],
    );
  }

  /**
   * Attaches a known password reset token to an account.
   *
   * @param userId Account that owns the token.
   * @param token Raw token to place in the test link.
   * @param options Expiry time.
   */
  async issuePasswordReset(
    userId: string,
    token: string,
    options: ResetTokenOptions = {},
  ): Promise<void> {
    const expiresAt =
      options.expiresAt ?? new Date(Date.now() + RESET_LIFETIME_MS);
    const now = utcTimestamp(new Date());

    await this.client.query(
      `UPDATE users
       SET password_reset_token = $2,
           password_reset_expires_at = $3,
           updated_at = $4
       WHERE id = $1`,
      [userId, hashOpaqueToken(token), utcTimestamp(expiresAt), now],
    );
  }

  /**
   * Reads the account state a test wants to assert.
   *
   * @param userId Account to read.
   * @returns The stored authentication fields.
   */
  async getUser(userId: string): Promise<UserRow> {
    const result = await this.client.query<UserRow>(
      `SELECT email_verified AS "emailVerified",
              email_verification_token AS "emailVerificationToken",
              failed_login_attempts AS "failedLoginAttempts",
              role::text AS role,
              password_hash AS "passwordHash"
       FROM users
       WHERE id = $1`,
      [userId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error("The test account disappeared from the database.");
    }
    return row;
  }

  /**
   * Changes a role while a session is open.
   *
   * @param userId Account to change.
   * @param role New role.
   */
  async setRole(userId: string, role: TestUserRole): Promise<void> {
    await this.client.query(
      `UPDATE users SET role = $2, updated_at = $3 WHERE id = $1`,
      [userId, role, utcTimestamp(new Date())],
    );
  }

  /**
   * Tracks a fake Stripe webhook event ID created during a browser test so
   * {@link close} removes only that test's audit rows.
   *
   * @param eventId Stripe event identifier recorded in `webhook_events`.
   */
  trackWebhookEventId(eventId: string): void {
    this.trackedWebhookEventIds.push(eventId);
  }

  /**
   * Inserts an order row with its snapshot line item, status events, and an
   * optional refund payment for tracking page fixtures. Orders are removed by
   * {@link close} together with the account.
   *
   * @param options Order state to write.
   * @returns The seeded order's id and number.
   */
  async seedOrder(options: SeedOrderOptions): Promise<SeededOrder> {
    const productResult = await this.client.query<{
      id: string;
      title: string;
      slug: string;
    }>(
      `SELECT id, title, slug
       FROM products
       WHERE slug = $1
       LIMIT 1`,
      [options.productSlug ?? "sunflower-amigurumi-bear"],
    );
    const product = productResult.rows[0];
    if (!product) {
      throw new Error(
        `Seed product ${options.productSlug ?? "sunflower-amigurumi-bear"} not found. Run the database seed first.`,
      );
    }

    seedOrderCounter += 1;
    const id = randomUUID();
    const orderNumber =
      options.orderNumber ??
      `CP-261227-${String(Date.now()).slice(-7)}${String(seedOrderCounter)}`;
    const orderStatus = options.orderStatus ?? "CONFIRMED";
    const paymentStatus =
      options.paymentStatus ??
      (orderStatus === "CANCELLED" ? "UNPAID" : "PAID");
    const createdAt = options.createdAt ?? new Date();
    const paidAt =
      options.paidAt === undefined
        ? orderStatus === "PENDING_PAYMENT" || orderStatus === "CANCELLED"
          ? null
          : createdAt
        : options.paidAt;
    const quantity = options.quantity ?? 1;
    const unitPrice = options.unitPrice ?? 1800;
    const subtotal = unitPrice * quantity;
    const total = subtotal + 170;
    const estimatedDeliveryMin =
      options.estimatedDeliveryMin === undefined
        ? orderStatus === "PENDING_PAYMENT" || orderStatus === "CANCELLED"
          ? null
          : "2027-01-02"
        : options.estimatedDeliveryMin;
    const estimatedDeliveryMax =
      options.estimatedDeliveryMax === undefined
        ? orderStatus === "PENDING_PAYMENT" || orderStatus === "CANCELLED"
          ? null
          : "2027-01-04"
        : options.estimatedDeliveryMax;
    const shippingAddress = {
      fullName: "Nadia Rahman",
      phone: "+880 1711-000000",
      streetAddress: "House 12, Road 4, Dhanmondi",
      city: "Dhaka",
      stateDivision: "Dhaka",
      postalCode: "1205",
      countryCode: "BD",
      countryName: "Bangladesh",
    };

    await this.client.query(
      `INSERT INTO orders (
         id, order_number, user_id, currency, subtotal_amount, shipping_amount,
         discount_amount, total_amount, order_status, payment_status,
         payment_gateway, shipping_address, digital_only, notes, paid_at,
         estimated_delivery_min, estimated_delivery_max, courier_name,
         tracking_number, tracking_url, cancelled_at, cancel_reason,
         created_at, updated_at
       )
       VALUES (
         $1, $2, $3, 'BDT', $4, 170, 0, $5, $6, $7, 'STRIPE', $8::jsonb,
         false, $9, $10, $11::date, $12::date, $13, $14, $15, $16, $17, $18, $18
       )`,
      [
        id,
        orderNumber,
        options.userId,
        subtotal,
        total,
        orderStatus,
        paymentStatus,
        JSON.stringify(shippingAddress),
        options.notes ?? null,
        paidAt ? utcTimestamp(paidAt) : null,
        estimatedDeliveryMin,
        estimatedDeliveryMax,
        options.courierName ?? null,
        options.trackingNumber ?? null,
        options.trackingUrl ?? null,
        options.cancelledAt ? utcTimestamp(options.cancelledAt) : null,
        options.cancelReason ?? null,
        utcTimestamp(createdAt),
      ],
    );

    await this.client.query(
      `INSERT INTO order_items (
         id, order_id, product_id, product_title, product_slug,
         variant_description, image_key, unit_price, quantity, total_price,
         is_digital
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, false)`,
      [
        randomUUID(),
        id,
        product.id,
        product.title,
        product.slug,
        "Golden Yellow",
        "crochet-peakz/products/sunflower-bear-main",
        unitPrice,
        quantity,
        subtotal,
      ],
    );

    const events: SeedOrderStatusEvent[] =
      options.statusEvents ??
      (orderStatus === "PENDING_PAYMENT"
        ? [{ status: "PENDING_PAYMENT", createdAt }]
        : [
            {
              status: "PENDING_PAYMENT",
              createdAt: new Date(createdAt.getTime() - 60_000),
            },
            { status: orderStatus, createdAt },
          ]);
    for (const event of events) {
      await this.client.query(
        `INSERT INTO order_status_events (id, order_id, status, note, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          randomUUID(),
          id,
          event.status,
          event.note ?? null,
          utcTimestamp(event.createdAt),
        ],
      );
    }

    if (options.refundStatus) {
      await this.client.query(
        `INSERT INTO payments (
           id, order_id, gateway, provider_reference, amount, currency, status,
           refund_id, refund_status, created_at, updated_at
         )
         VALUES ($1, $2, 'STRIPE', $3, $4, 'BDT', 'SUCCEEDED', $5, $6, $7, $7)`,
        [
          randomUUID(),
          id,
          `pi_seed_${randomUUID().slice(0, 18)}`,
          total,
          `re_seed_${randomUUID().slice(0, 18)}`,
          options.refundStatus,
          utcTimestamp(createdAt),
        ],
      );
    }

    return { id, orderNumber };
  }

  /**
   * Moves a seeded order to a new status and appends a matching status event,
   * simulating fulfillment progress while a tracking page is open.
   *
   * @param orderId Seeded order id.
   * @param status New status.
   */
  async setOrderStatus(
    orderId: string,
    status:
      | "CONFIRMED"
      | "PROCESSING"
      | "HANDCRAFTING"
      | "READY_TO_SHIP"
      | "SHIPPED"
      | "DELIVERED",
  ): Promise<void> {
    const now = new Date();
    await this.client.query(
      `UPDATE orders SET order_status = $2, updated_at = $3 WHERE id = $1`,
      [orderId, status, utcTimestamp(now)],
    );
    await this.client.query(
      `INSERT INTO order_status_events (id, order_id, status, created_at)
       VALUES ($1, $2, $3, $4)`,
      [randomUUID(), orderId, status, utcTimestamp(now)],
    );
  }

  /** Deletes every account this fixture created (plus orders, restoring stock, and tracked webhook events) and closes the connection. */
  async close(): Promise<void> {
    if (this.trackedWebhookEventIds.length > 0) {
      await this.client.query(
        `DELETE FROM webhook_events
         WHERE provider = 'STRIPE'
           AND event_id = ANY($1::text[])`,
        [this.trackedWebhookEventIds],
      );
    }
    if (this.createdUserIds.length > 0) {
      await this.client.query(
        `UPDATE product_variants pv
         SET stock_quantity = pv.stock_quantity + agg.qty
         FROM (
           SELECT oi.variant_id, SUM(oi.quantity)::int AS qty
           FROM order_items oi
           INNER JOIN orders o ON o.id = oi.order_id
           WHERE o.user_id = ANY($1::text[])
             AND o.order_status <> 'CANCELLED'
             AND oi.variant_id IS NOT NULL
           GROUP BY oi.variant_id
         ) agg
         WHERE pv.id = agg.variant_id`,
        [this.createdUserIds],
      );
      await this.client.query(
        `DELETE FROM orders WHERE user_id = ANY($1::text[])`,
        [this.createdUserIds],
      );
      await this.client.query(
        `DELETE FROM refresh_tokens WHERE user_id = ANY($1::text[])`,
        [this.createdUserIds],
      );
      await this.client.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [
        this.createdUserIds,
      ]);
    }
    await this.client.end();
  }
}
