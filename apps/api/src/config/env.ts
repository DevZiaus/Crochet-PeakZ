import { DEFAULT_CONTACT_EMAIL, type PaymentMode } from "@crochet-peakz/shared";

/**
 * Runtime configuration for the API.
 *
 * Every value that differs between local development, containers, and
 * managed hosts is read from the environment here. The rest of the code
 * receives a typed {@link ApiEnv} instead of reading `process.env`.
 */

/** Supported Node.js environments. */
export type NodeEnv = "development" | "test" | "production";

/** Express `trust proxy` accepts these forms. */
export type TrustProxy = boolean | number | string;

/** Contact form delivery transport mode (`"log"` is test-only). */
export type ContactEmailTransportMode = "resend" | "log";

/** Stripe payment gateway transport mode (`"fake"` is test-only). */
export type StripeTransportMode = "stripe" | "fake";

/** Validated Stripe runtime configuration. */
export interface StripeConfig {
  /** Stripe secret key (`sk_test_...` or `sk_live_...`), or null when unset/placeholder outside production. */
  secretKey: string | null;
  /** Stripe webhook signing secret (`whsec_...`), or null when unset/placeholder outside production. */
  webhookSecret: string | null;
  /** Transport mode (`"fake"` is rejected when `NODE_ENV=production`). */
  transport: StripeTransportMode;
}

/** Optional endpoint overrides used to point a provider at a local mock. */
export interface OAuthEndpointsConfig {
  /** Authorization page the browser is sent to. */
  authorizationUrl?: string;
  /** Token endpoint used for the code exchange. */
  tokenUrl?: string;
  /** Profile or userinfo endpoint used after the exchange. */
  profileUrl?: string;
}

/** Validated API configuration. */
export interface ApiEnv {
  /** Current Node.js environment. */
  nodeEnv: NodeEnv;
  /** Interface the HTTP server binds to. */
  host: string;
  /** TCP port the HTTP server listens on. */
  port: number;
  /** PostgreSQL connection string used by Prisma. */
  databaseUrl: string;
  /** Explicit browser origins allowed to call the API with credentials. */
  corsOrigins: string[];
  /** Express `trust proxy` setting, used behind reverse proxies. */
  trustProxy: TrustProxy;
  /** Public web origin used inside links, OAuth callbacks, and redirects. */
  webAppUrl: string;
  /** Shared secret the web proxy sends and this API requires on auth routes. */
  proxySharedSecret: string;
  /** HS256 secret for access tokens and OAuth state values. */
  jwtSecret: string;
  /** HS256 secret for refresh token payloads. Distinct from `jwtSecret`. */
  jwtRefreshSecret: string;
  /** Google OAuth 2.0 client credentials, plus test-only endpoint overrides. */
  googleClient: {
    id: string;
    secret: string;
    endpoints?: OAuthEndpointsConfig | undefined;
  };
  /** Facebook OAuth 2.0 app credentials, plus test-only endpoint overrides. */
  facebookClient: {
    id: string;
    secret: string;
    endpoints?: OAuthEndpointsConfig | undefined;
  };
  /** Resend API key used for verification and reset email. */
  resendApiKey: string;
  /** Sender address on every auth email. */
  emailFrom: string;
  /** Destination inbox for contact form submissions. */
  contactEmail: string;
  /** Delivery transport for contact form mail (`"log"` is test-only and rejected in production). */
  contactEmailTransport: ContactEmailTransportMode;
  /** Cloudflare R2 public base URL used to build object delivery URLs. */
  r2PublicBaseUrl: string;
  /** Stripe gateway credentials and test-only transport override. */
  stripe?: StripeConfig | undefined;
}

const DEFAULT_PORT = 4000;
const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_CORS_ORIGIN = "http://localhost:3000";

/**
 * Parses and validates the process environment.
 *
 * Throws on invalid or missing required values so the process fails fast
 * at startup instead of failing on the first request.
 *
 * @param source Environment object. Defaults to `process.env`; injectable for tests.
 * @returns Validated API configuration.
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): ApiEnv {
  const databaseUrl = source["DATABASE_URL"]?.trim();
  if (!databaseUrl) {
    throw new Error(
      "Missing required environment variable: DATABASE_URL. " +
        "Copy apps/api/.env.example to apps/api/.env and fill in the values.",
    );
  }

  const nodeEnv = parseNodeEnv(source["NODE_ENV"]);
  const jwtSecret = parseJwtSecret(source, "JWT_SECRET");
  const jwtRefreshSecret = parseJwtSecret(source, "JWT_REFRESH_SECRET");

  if (jwtSecret === jwtRefreshSecret) {
    throw new Error(
      "JWT_SECRET and JWT_REFRESH_SECRET must be different values.",
    );
  }

  const googleEndpoints = parseOAuthEndpoints(
    source,
    {
      authorizationUrl: "GOOGLE_AUTH_URL",
      tokenUrl: "GOOGLE_TOKEN_URL",
      profileUrl: "GOOGLE_USERINFO_URL",
    },
    nodeEnv,
  );
  const facebookEndpoints = parseOAuthEndpoints(
    source,
    {
      authorizationUrl: "FACEBOOK_AUTH_URL",
      tokenUrl: "FACEBOOK_TOKEN_URL",
      profileUrl: "FACEBOOK_PROFILE_URL",
    },
    nodeEnv,
  );

  return {
    nodeEnv,
    host: source["HOST"]?.trim() || DEFAULT_HOST,
    port: parsePort(source["PORT"]),
    databaseUrl,
    corsOrigins: parseCorsOrigins(source["CORS_ORIGIN"]),
    trustProxy: parseTrustProxy(source["TRUST_PROXY"]),
    webAppUrl: parseWebAppUrl(source["WEB_APP_URL"]),
    proxySharedSecret: parseSecret(source, "PROXY_SHARED_SECRET", 16),
    jwtSecret,
    jwtRefreshSecret,
    googleClient: {
      id: parseCredential(source, "GOOGLE_CLIENT_ID"),
      secret: parseCredential(source, "GOOGLE_CLIENT_SECRET"),
      ...(googleEndpoints ? { endpoints: googleEndpoints } : {}),
    },
    facebookClient: {
      id: parseCredential(source, "FACEBOOK_APP_ID"),
      secret: parseCredential(source, "FACEBOOK_APP_SECRET"),
      ...(facebookEndpoints ? { endpoints: facebookEndpoints } : {}),
    },
    resendApiKey: parseCredential(source, "RESEND_API_KEY"),
    emailFrom: parseEmailFrom(source["EMAIL_FROM"], nodeEnv),
    contactEmail: parseOptionalContactEmail(source["CONTACT_EMAIL"], nodeEnv),
    contactEmailTransport: parseContactEmailTransport(
      source["CONTACT_EMAIL_TRANSPORT"],
      nodeEnv,
    ),
    r2PublicBaseUrl: parseR2PublicBaseUrl(source["R2_PUBLIC_BASE_URL"]),
    stripe: parseStripeConfig(source, nodeEnv),
  };
}

/**
 * Resolves the active API payment mode from parsed Stripe configuration.
 *
 * @param stripe Parsed Stripe configuration (defaults to disabled when omitted).
 * @returns Active payment mode (`"fake"`, `"stripe"`, or `"disabled"`).
 */
export function resolveApiPaymentMode(
  stripe: StripeConfig | undefined,
): PaymentMode {
  if (!stripe) {
    return "disabled";
  }
  if (stripe.transport === "fake") {
    return "fake";
  }
  if (stripe.secretKey && stripe.webhookSecret) {
    return "stripe";
  }
  return "disabled";
}

function parseStripeConfig(
  source: NodeJS.ProcessEnv,
  nodeEnv: NodeEnv,
): StripeConfig {
  const transport = parseStripeTransport(source["STRIPE_TRANSPORT"], nodeEnv);
  const secretKey = parseStripeCredential(
    source,
    "STRIPE_SECRET_KEY",
    nodeEnv,
    /^(?:sk|rk)_(?:test|live)_/,
    "a Stripe secret key starting with sk_test_, sk_live_, rk_test_, or rk_live_",
  );
  const webhookSecret = parseStripeCredential(
    source,
    "STRIPE_WEBHOOK_SECRET",
    nodeEnv,
    /^whsec_/,
    "a Stripe webhook signing secret starting with whsec_",
  );

  return {
    secretKey,
    webhookSecret,
    transport,
  };
}

function parseStripeTransport(
  value: string | undefined,
  nodeEnv: NodeEnv,
): StripeTransportMode {
  const raw = value?.trim();
  if (!raw) {
    return "stripe";
  }

  const normalized = raw.toLowerCase();
  if (normalized === "stripe") {
    return "stripe";
  }
  if (normalized === "fake") {
    if (nodeEnv === "production") {
      throw new Error(
        "STRIPE_TRANSPORT=fake is a test-only override and cannot be set when NODE_ENV=production.",
      );
    }
    return "fake";
  }

  throw new Error(
    `Invalid STRIPE_TRANSPORT "${raw}". Expected stripe or fake.`,
  );
}

function parseStripeCredential(
  source: NodeJS.ProcessEnv,
  name: string,
  nodeEnv: NodeEnv,
  productionPattern: RegExp,
  productionExpectation: string,
): string | null {
  const value = source[name]?.trim();
  const isMissingOrPlaceholder =
    !value || PLACEHOLDER_PATTERN.test(value) || value === "...";

  if (isMissingOrPlaceholder) {
    if (nodeEnv === "production") {
      throw new Error(
        `Missing required environment variable: ${name}. Set a real value in production.`,
      );
    }
    return null;
  }

  if (nodeEnv === "production" && !productionPattern.test(value)) {
    throw new Error(
      `Invalid environment variable: ${name}. Expected ${productionExpectation} in production.`,
    );
  }

  return value;
}

const PLACEHOLDER_PATTERN =
  /change[-_ ]?me|placeholder|your[-_ ]?(secret|key|value)|^\.+$/i;

/**
 * Reads a required string and rejects values that still look like a sample.
 */
function parseSecret(
  source: NodeJS.ProcessEnv,
  name: string,
  minLength: number,
): string {
  const value = source[name]?.trim();
  if (!value) {
    throw new Error(
      `Missing required environment variable: ${name}. Set it in apps/api/.env.`,
    );
  }
  if (value.length < minLength) {
    throw new Error(`${name} must be at least ${minLength} characters long.`);
  }
  if (PLACEHOLDER_PATTERN.test(value)) {
    throw new Error(
      `${name} is still set to a placeholder value. Use a real secret.`,
    );
  }
  return value;
}

function parseJwtSecret(source: NodeJS.ProcessEnv, name: string): string {
  return parseSecret(source, name, 32);
}

function parseCredential(source: NodeJS.ProcessEnv, name: string): string {
  const value = source[name]?.trim();
  if (!value || PLACEHOLDER_PATTERN.test(value) || value === "...") {
    throw new Error(
      `Missing required environment variable: ${name}. Set a real value in apps/api/.env.`,
    );
  }
  return value;
}

/**
 * Reads the required Cloudflare R2 public base URL and normalizes it so object
 * keys can be appended without duplicate slashes.
 */
function parseR2PublicBaseUrl(value: string | undefined): string {
  const raw = value?.trim();
  if (!raw || PLACEHOLDER_PATTERN.test(raw) || raw === "...") {
    throw new Error(
      "Missing required environment variable: R2_PUBLIC_BASE_URL. " +
        "Set it to the public base URL of your R2 bucket, for example https://pub-xxxxxxxx.r2.dev.",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(
      `Invalid R2_PUBLIC_BASE_URL "${raw}". Expected an absolute https URL.`,
    );
  }

  if (parsed.protocol !== "https:") {
    throw new Error("R2_PUBLIC_BASE_URL must use https.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("R2_PUBLIC_BASE_URL must not include credentials.");
  }
  if (parsed.search || parsed.hash) {
    throw new Error(
      "R2_PUBLIC_BASE_URL must not include a query string or hash.",
    );
  }

  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${pathname}`;
}

function parseWebAppUrl(value: string | undefined): string {
  const raw = value?.trim();
  if (!raw) {
    throw new Error(
      "Missing required environment variable: WEB_APP_URL. " +
        "Set it to the public web origin, for example http://localhost:3000.",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(
      `Invalid WEB_APP_URL "${raw}". Expected an absolute http(s) URL.`,
    );
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("WEB_APP_URL must use http or https.");
  }

  return parsed.origin;
}

/*
 * An address with a local part, an "@", and a dotted domain. Used only to
 * reject obviously malformed senders such as `foo@` or `Crochet PeakZ`; the
 * address is not otherwise reinterpreted.
 */
const EMAIL_ADDRESS_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Loopback domains accepted only outside production. */
const LOCAL_EMAIL_DOMAINS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function extractEmailAddress(raw: string): string {
  return /<([^>]+)>/.exec(raw)?.[1]?.trim() ?? raw.trim();
}

/**
 * Returns a startup warning when `EMAIL_FROM` uses Resend's test-mode
 * `resend.dev` domain.
 *
 * Resend test mode rejects mail to unverified recipients with 403
 * `validation_error`, so fresh deployments fail contact submissions with 502
 * when `CONTACT_EMAIL` points to an unauthorized address and cannot send
 * general transactional mail until a verified sending domain is configured.
 *
 * @param env Parsed API environment values.
 * @returns Warning message, or `null` when a non-`resend.dev` sender is used.
 */
export function getContactEmailStartupWarning(
  env: Pick<ApiEnv, "emailFrom" | "contactEmail">,
): string | null {
  const sender = extractEmailAddress(env.emailFrom).toLowerCase();
  const at = sender.lastIndexOf("@");
  const senderDomain = at === -1 ? "" : sender.slice(at + 1);
  const usesResendOnboarding =
    senderDomain === "resend.dev" || senderDomain.endsWith(".resend.dev");

  if (!usesResendOnboarding) {
    return null;
  }

  const contactInbox = env.contactEmail.trim();
  const usesDefaultContactInbox =
    contactInbox.toLowerCase() === DEFAULT_CONTACT_EMAIL.toLowerCase();

  if (usesDefaultContactInbox) {
    return (
      `[API] EMAIL_FROM (${sender}) uses Resend's test-mode domain while ` +
      `CONTACT_EMAIL is still set to ${DEFAULT_CONTACT_EMAIL}. Contact form ` +
      "submissions will fail with 502 until you verify a sending domain or " +
      "override CONTACT_EMAIL to an authorized Resend test address."
    );
  }

  return (
    `[API] EMAIL_FROM (${sender}) uses Resend's test-mode domain with ` +
    `CONTACT_EMAIL=${contactInbox}. Resend test mode restricts delivery ` +
    "to authorized test recipients; verify a sending domain before launch."
  );
}

function parseEmailFrom(value: string | undefined, nodeEnv: NodeEnv): string {
  const raw = value?.trim();
  // Accept a bare address or the `Name <address>` form, and validate the
  // address itself rather than only the presence of an "@".
  const address = raw ? extractEmailAddress(raw) : "";

  if (
    !raw ||
    PLACEHOLDER_PATTERN.test(raw) ||
    !(
      EMAIL_ADDRESS_PATTERN.test(address) ||
      (nodeEnv !== "production" && isLocalEmailAddress(address))
    )
  ) {
    throw new Error(
      "Missing required environment variable: EMAIL_FROM. " +
        "Set it to a verified sender such as Crochet PeakZ <hello@example.com>. " +
        "A localhost sender is allowed outside production.",
    );
  }
  return raw;
}

function parseOptionalContactEmail(
  value: string | undefined,
  nodeEnv: NodeEnv,
): string {
  const raw = value?.trim();
  if (!raw) {
    return DEFAULT_CONTACT_EMAIL;
  }

  if (
    PLACEHOLDER_PATTERN.test(raw) ||
    !(
      EMAIL_ADDRESS_PATTERN.test(raw) ||
      (nodeEnv !== "production" && isLocalEmailAddress(raw))
    )
  ) {
    throw new Error(
      "Invalid environment variable: CONTACT_EMAIL. " +
        "Set it to a valid destination address such as hello@crochetpeakz.tech.",
    );
  }

  return raw;
}

function parseContactEmailTransport(
  value: string | undefined,
  nodeEnv: NodeEnv,
): ContactEmailTransportMode {
  const raw = value?.trim();
  if (!raw) {
    return "resend";
  }

  const normalized = raw.toLowerCase();
  if (normalized === "resend") {
    return "resend";
  }
  if (normalized === "log") {
    if (nodeEnv === "production") {
      throw new Error(
        "CONTACT_EMAIL_TRANSPORT=log is a test-only override and cannot be set when NODE_ENV=production.",
      );
    }
    return "log";
  }

  throw new Error(
    `Invalid CONTACT_EMAIL_TRANSPORT "${raw}". Expected resend or log.`,
  );
}

/**
 * Whether the address uses a loopback domain.
 *
 * @param address Bare email address.
 * @returns True for localhost and loopback IP domains.
 */
function isLocalEmailAddress(address: string): boolean {
  const at = address.lastIndexOf("@");
  if (at === -1) {
    return false;
  }
  return LOCAL_EMAIL_DOMAINS.has(address.slice(at + 1).toLowerCase());
}

/** Environment variable names for one provider's three endpoints. */
interface OAuthEndpointNames {
  authorizationUrl: string;
  tokenUrl: string;
  profileUrl: string;
}

/**
 * Reads optional endpoint overrides for a local mock provider.
 *
 * All three values are optional, but any value is rejected in production so a
 * deployment cannot accidentally route sign in through a test server.
 *
 * @param source Environment object.
 * @param names Variable name for each endpoint.
 * @param nodeEnv Current Node.js environment.
 * @returns Overrides, or undefined when none are set.
 */
function parseOAuthEndpoints(
  source: NodeJS.ProcessEnv,
  names: OAuthEndpointNames,
  nodeEnv: NodeEnv,
): OAuthEndpointsConfig | undefined {
  const authorizationUrl = parseOptionalHttpUrl(
    source[names.authorizationUrl],
    names.authorizationUrl,
  );
  const tokenUrl = parseOptionalHttpUrl(source[names.tokenUrl], names.tokenUrl);
  const profileUrl = parseOptionalHttpUrl(
    source[names.profileUrl],
    names.profileUrl,
  );

  if (!authorizationUrl && !tokenUrl && !profileUrl) {
    return undefined;
  }

  if (nodeEnv === "production") {
    throw new Error(
      `${names.authorizationUrl}, ${names.tokenUrl}, and ${names.profileUrl} ` +
        "are test-only overrides and cannot be set when NODE_ENV=production.",
    );
  }

  return {
    ...(authorizationUrl ? { authorizationUrl } : {}),
    ...(tokenUrl ? { tokenUrl } : {}),
    ...(profileUrl ? { profileUrl } : {}),
  };
}

/**
 * Reads an optional absolute http(s) URL.
 *
 * @param value Raw environment value.
 * @param name Variable name used in the error message.
 * @returns The normalized URL, or undefined when unset.
 */
function parseOptionalHttpUrl(
  value: string | undefined,
  name: string,
): string | undefined {
  const raw = value?.trim();
  if (!raw) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(
      `Invalid ${name} "${raw}". Expected an absolute http(s) URL.`,
    );
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${name} must use http or https.`);
  }

  return parsed.toString();
}

function parseNodeEnv(value: string | undefined): NodeEnv {
  const normalized = value?.trim() || "development";
  if (
    normalized !== "development" &&
    normalized !== "test" &&
    normalized !== "production"
  ) {
    throw new Error(
      `Invalid NODE_ENV "${normalized}". Expected development, test, or production.`,
    );
  }
  return normalized;
}

function parsePort(value: string | undefined): number {
  if (!value?.trim()) {
    return DEFAULT_PORT;
  }

  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `Invalid PORT "${value}". Expected an integer from 1 to 65535.`,
    );
  }
  return port;
}

function parseCorsOrigins(value: string | undefined): string[] {
  const raw = value?.trim();
  if (!raw) {
    return [DEFAULT_CORS_ORIGIN];
  }

  const origins = [
    ...new Set(
      raw
        .split(",")
        .map((origin) => origin.trim().replace(/\/$/, ""))
        .filter((origin) => origin.length > 0),
    ),
  ];

  if (origins.length === 0) {
    throw new Error("CORS_ORIGIN must contain at least one origin.");
  }

  if (origins.includes("*")) {
    throw new Error(
      "CORS_ORIGIN cannot be '*'. List explicit origins because credentials are enabled.",
    );
  }

  return origins;
}

/**
 * Derives how many trailing `X-Forwarded-For` hops belong to trusted proxies.
 *
 * Numeric `TRUST_PROXY` values (such as `1` behind one proxy or `2` behind
 * Cloudflare plus an appending origin proxy) map directly to that hop depth;
 * non-numeric values (`false`, `true`, or subnet names) fall back to `1`.
 *
 * @param trustProxy Parsed `TRUST_PROXY` setting.
 * @returns Positive integer hop count (at least `1`).
 */
export function getTrustedProxyHops(trustProxy: TrustProxy): number {
  return typeof trustProxy === "number" &&
    Number.isInteger(trustProxy) &&
    trustProxy >= 1
    ? trustProxy
    : 1;
}

function parseTrustProxy(value: string | undefined): TrustProxy {
  const normalized = value?.trim().toLowerCase();
  if (!normalized || normalized === "false" || normalized === "0") {
    return false;
  }
  if (normalized === "true") {
    return true;
  }

  const hops = Number(normalized);
  if (Number.isInteger(hops) && hops >= 0) {
    return hops;
  }

  // Express also accepts names such as "loopback" or a comma separated
  // list of trusted subnets.
  return normalized;
}
