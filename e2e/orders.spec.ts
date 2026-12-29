/**
 * End to end flow for order confirmation and tracking (Spec 0010).
 *
 * Covers the full paid checkout receipt linking into order tracking, the
 * track order lookup and recent orders list, skipped fulfillment stages,
 * shipment copy and safe link, manual refresh success and failure, status
 * banners for late refunds, the not found state, and axe WCAG 2.1 AA checks
 * in light and dark themes.
 */
import { test as base, expect, type Page } from "@playwright/test";
import { assertNoAxeViolations } from "./support/axe";
import { AuthDatabase } from "./support/auth-database";

const BEAR_SLUG = "/shop/sunflower-amigurumi-bear";

async function switchToDarkTheme(page: Page, isMobile: boolean): Promise<void> {
  if (isMobile) {
    await page.getByRole("button", { name: "Open menu" }).click();
    const navDrawer = page.getByRole("dialog", { name: "Mobile navigation" });
    await expect(navDrawer).toBeVisible();
    await navDrawer
      .getByRole("button", { name: "Switch to dark mode" })
      .click();
    await navDrawer.getByRole("button", { name: "Close menu" }).click();
    await expect(navDrawer).toBeHidden();
    return;
  }
  await page.getByRole("button", { name: "Switch to dark mode" }).click();
}

async function switchToLightTheme(
  page: Page,
  isMobile: boolean,
): Promise<void> {
  if (isMobile) {
    await page.getByRole("button", { name: "Open menu" }).click();
    const navDrawer = page.getByRole("dialog", { name: "Mobile navigation" });
    await expect(navDrawer).toBeVisible();
    await navDrawer
      .getByRole("button", { name: "Switch to light mode" })
      .click();
    await navDrawer.getByRole("button", { name: "Close menu" }).click();
    await expect(navDrawer).toBeHidden();
    return;
  }
  await page.getByRole("button", { name: "Switch to light mode" }).click();
}

async function signIn(
  page: Page,
  email: string,
  password: string,
): Promise<void> {
  await expect(
    page.getByRole("heading", { level: 1, name: "Welcome back" }),
  ).toBeVisible();
  const loginForm = page.locator("form");
  await loginForm
    .getByRole("textbox", { name: "Email", exact: true })
    .fill(email);
  await loginForm
    .getByRole("textbox", { name: "Password", exact: true })
    .fill(password);
  await loginForm.getByRole("button", { name: "Sign in" }).click();
}

function randomClientIp(): string {
  const octet = (): number => Math.floor(Math.random() * 254) + 1;
  return `10.${String(octet())}.${String(octet())}.${String(octet())}`;
}

const test = base.extend<{ clientIp: string; authDb: AuthDatabase }>({
  clientIp: [
    async ({ context }, use) => {
      const ip = randomClientIp();
      await context.setExtraHTTPHeaders({ "x-forwarded-for": ip });
      await use(ip);
    },
    { auto: true },
  ],
  authDb: async ({ browserName: _browserName }, use) => {
    const authDb = await AuthDatabase.open();
    await use(authDb);
    await authDb.close();
  },
});

test.describe("order confirmation and tracking end to end", () => {
  test("tracks seeded orders, lookup normalization, skipped stages, shipment copy, refresh failure, banners, and axe themes (AC-3..AC-11)", async ({
    page,
    authDb,
    isMobile,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const account = await authDb.createUser({ verified: true });
    const now = Date.now();

    const shipped = await authDb.seedOrder({
      userId: account.id,
      orderStatus: "SHIPPED",
      createdAt: new Date(now - 60_000),
      notes: "Gift wrap please",
      courierName: "Dhaka Courier",
      trackingNumber: "TRK-999",
      trackingUrl: "https://tracking.example/TRK-999",
      statusEvents: [
        {
          status: "PENDING_PAYMENT",
          createdAt: new Date(now - 120_000),
        },
        {
          status: "CONFIRMED",
          createdAt: new Date(now - 90_000),
        },
        {
          status: "SHIPPED",
          note: "Handed to courier",
          createdAt: new Date(now - 30_000),
        },
      ],
    });
    const cancelledRefund = await authDb.seedOrder({
      userId: account.id,
      orderStatus: "CANCELLED",
      paymentStatus: "UNPAID",
      refundStatus: "PENDING",
      createdAt: new Date(now - 180_000),
      statusEvents: [
        {
          status: "PENDING_PAYMENT",
          createdAt: new Date(now - 200_000),
        },
        {
          status: "CANCELLED",
          note: "payment window expired",
          createdAt: new Date(now - 180_000),
        },
      ],
    });
    const replaced = await authDb.seedOrder({
      userId: account.id,
      orderStatus: "CANCELLED",
      paymentStatus: "UNPAID",
      cancelReason: "REPLACED",
      createdAt: new Date(now - 10_000),
      paidAt: null,
    });
    const unsafeTracking = await authDb.seedOrder({
      userId: account.id,
      orderStatus: "SHIPPED",
      createdAt: new Date(now - 240_000),
      courierName: "Sketchy Courier",
      trackingNumber: "TRK-BAD",
      trackingUrl: "javascript:alert(1)",
    });

    // Signed out visitors are sent to login and return to the lookup page.
    await page.goto("/track-order");
    await expect(page).toHaveURL(/\/login\?next=%2Ftrack-order/);
    await signIn(page, account.email, account.password);
    await expect(page).toHaveURL(/\/track-order$/, { timeout: 20_000 });
    await expect(
      page.getByRole("heading", { level: 1, name: "Track your order" }),
    ).toBeVisible();

    // Recent orders list latest personal orders and excludes REPLACED attempts.
    await expect(page.getByText(shipped.orderNumber)).toBeVisible();
    await expect(page.getByText(cancelledRefund.orderNumber)).toBeVisible();
    await expect(page.getByText(replaced.orderNumber)).toHaveCount(0);

    await assertNoAxeViolations(page, "track order light");
    await switchToDarkTheme(page, isMobile);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await assertNoAxeViolations(page, "track order dark");
    await switchToLightTheme(page, isMobile);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

    // Lookup accepts padded lowercase input and routes to the normalized order.
    const lookupInput = page.getByLabel(/Order number/);
    await lookupInput.fill(`  ${shipped.orderNumber.toLowerCase()}  `);
    await page.getByRole("button", { name: "Track order" }).click();
    await expect(page).toHaveURL(
      new RegExp(`/orders/${shipped.orderNumber}$`),
      { timeout: 20_000 },
    );

    await expect(
      page.getByRole("heading", { level: 1, name: "Order tracking" }),
    ).toBeVisible();
    const stepper = page.getByRole("list", { name: "Order progress" });
    await expect(stepper.getByRole("listitem")).toHaveCount(6);
    await expect(stepper.locator('[aria-current="step"]')).toContainText(
      "Shipped",
    );
    await expect(stepper.getByText("Processing")).toBeVisible();
    await expect(stepper.getByText("Handcrafting")).toBeVisible();
    // Skipped earlier stages have no recorded date under the stepper.
    await expect(
      stepper.locator("li", { hasText: "Processing" }).locator("time"),
    ).toHaveCount(0);

    const updates = page.locator(
      'section[aria-labelledby="status-updates-heading"]',
    );
    await expect(updates.getByRole("listitem")).toHaveCount(3);
    await expect(updates.getByText("Handed to courier")).toBeVisible();

    // Shipment card copies tracking number and opens the safe link in a new tab.
    await page.getByRole("button", { name: "Copy Tracking number" }).click();
    await expect(page.getByText("Tracking number copied.")).toBeAttached();
    const trackLink = page.getByRole("link", { name: /Track shipment/ });
    await expect(trackLink).toHaveAttribute(
      "href",
      "https://tracking.example/TRK-999",
    );
    await expect(trackLink).toHaveAttribute("target", "_blank");
    await expect(trackLink).toHaveAttribute("rel", "noopener noreferrer");

    // Receipt displays shipping address, payment summary, delivery window, notes.
    await expect(page.getByText("House 12, Road 4, Dhanmondi")).toBeVisible();
    await expect(page.getByText("Card (Stripe)")).toBeVisible();
    await expect(page.getByText("Estimated delivery")).toBeVisible();
    await expect(page.getByText("Gift wrap please")).toBeVisible();

    // Manual refresh picks up changed status: the current step moves to Delivered.
    await authDb.setOrderStatus(shipped.id, "DELIVERED");
    await page.getByRole("button", { name: "Refresh status" }).click();
    await expect(stepper.locator('[aria-current="step"]')).toContainText(
      "Delivered",
      { timeout: 10_000 },
    );
    await expect(updates.getByText("Delivered")).toBeVisible();

    // Failed manual refresh keeps the stale order visible and announces politely.
    await page.route("**/api/orders/*", (route) => route.abort());
    await page.getByRole("button", { name: "Refresh status" }).click();
    await expect(
      page
        .getByText(
          "We could not refresh this order right now. Your current details are still shown.",
        )
        .first(),
    ).toBeVisible();
    await expect(page.getByText("Dhaka Courier")).toBeVisible();
    await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
    await page.getByRole("button", { name: "Dismiss refresh error" }).click();
    await expect(
      page.getByText(
        "We could not refresh this order right now. Your current details are still shown.",
      ),
    ).toHaveCount(0);
    await page.unroute("**/api/orders/*");

    // Detail page passes axe in light and dark themes.
    await assertNoAxeViolations(page, "order detail light");
    await switchToDarkTheme(page, isMobile);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await assertNoAxeViolations(page, "order detail dark");
    await switchToLightTheme(page, isMobile);

    // Unsafe tracking URLs are never rendered as links.
    await page.goto(`/orders/${unsafeTracking.orderNumber}`);
    await expect(
      page.getByRole("heading", { level: 1, name: "Order tracking" }),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: /Track shipment/ }),
    ).toHaveCount(0);
    await expect(page.locator('a[href^="javascript:"]')).toHaveCount(0);
    await expect(page.getByText("Sketchy Courier")).toBeVisible();

    // Cancelled late refund banner hides the fulfillment stepper and delivery dates.
    await page.goto(`/orders/${cancelledRefund.orderNumber}`);
    await expect(
      page.getByRole("heading", { name: "Processing refund" }).first(),
    ).toBeVisible();
    await expect(
      page
        .getByText(
          "We're processing your refund because your order could not be confirmed. This page will update shortly.",
        )
        .first(),
    ).toBeVisible();
    await expect(
      page.getByRole("list", { name: "Order progress" }),
    ).toHaveCount(0);
    await expect(page.getByText("Estimated delivery")).toHaveCount(0);

    // Missing, foreign, or malformed orders show a clean not found state.
    await page.goto("/orders/CP-269999-0001");
    await expect(
      page.getByRole("heading", { level: 1, name: "Order not found" }),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Back to track order" }),
    ).toHaveAttribute("href", "/track-order");
  });

  test("completed checkout shows the full receipt and links into tracking (AC-1, AC-2, AC-10)", async ({
    page,
    authDb,
  }) => {
    const account = await authDb.createUser({ verified: true });

    await page.goto(BEAR_SLUG);
    await page.getByRole("button", { name: "Add to cart" }).click();
    const drawer = page.getByRole("dialog", { name: "Shopping cart" });
    await expect(drawer).toBeVisible();
    await drawer.getByRole("link", { name: "Checkout" }).click();

    await expect(page).toHaveURL(/\/login\?next=%2Fcheckout/);
    await signIn(page, account.email, account.password);
    await expect(page).toHaveURL(/\/checkout$/, { timeout: 20_000 });
    await expect(
      page.getByRole("heading", { level: 1, name: "Checkout" }),
    ).toBeVisible();

    await page.getByLabel(/Full name/).fill("Nadia Rahman");
    await page.getByLabel(/Phone/).fill("+880 1711-000000");
    await page.getByLabel(/Street address/).fill("House 12, Road 4, Dhanmondi");
    await page.getByLabel(/City/).fill("Dhaka");
    await page.getByLabel(/State or division/).fill("Dhaka");
    await page.getByLabel(/Postal code/).fill("1205");
    await page
      .getByRole("textbox", { name: "Order notes" })
      .fill("Please gift wrap");

    await page.getByLabel("Approve payment").check();
    const [approveEventRes] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.url().endsWith("/api/checkout/test-events") &&
          res.request().method() === "POST",
      ),
      page.getByRole("button", { name: /Pay ৳1,970/ }).click(),
    ]);
    expect(approveEventRes.status()).toBe(200);
    const approveEventBody = (await approveEventRes.json()) as {
      eventId?: string;
    };
    if (approveEventBody.eventId) {
      authDb.trackWebhookEventId(approveEventBody.eventId);
    }

    await expect(page).toHaveURL(
      /\/checkout\/complete\?order=CP-\d{6}-\d{4,}/,
      { timeout: 20_000 },
    );
    const orderNumber = new URL(page.url()).searchParams.get("order") ?? "";
    expect(orderNumber).toMatch(/^CP-\d{6}-\d{4,}$/);

    await expect(
      page.getByRole("heading", { level: 1, name: "Payment received" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Copy Order number" }),
    ).toBeVisible();
    await expect(page.getByText("Payment summary")).toBeVisible();
    await expect(page.getByText("Card (Stripe)")).toBeVisible();
    await expect(page.getByText("Shipping address")).toBeVisible();
    await expect(page.getByText("Nadia Rahman")).toBeVisible();
    await expect(page.getByText("Estimated delivery")).toBeVisible();
    await expect(page.getByText("Please gift wrap")).toBeVisible();

    const trackLink = page.getByRole("link", { name: "Track your order" });
    await expect(trackLink).toHaveAttribute("href", `/orders/${orderNumber}`);
    await trackLink.click();
    await expect(page).toHaveURL(new RegExp(`/orders/${orderNumber}$`), {
      timeout: 20_000,
    });
    await expect(
      page.getByRole("heading", { level: 1, name: "Order tracking" }),
    ).toBeVisible();
    const stepper = page.getByRole("list", { name: "Order progress" });
    await expect(stepper.locator('[aria-current="step"]')).toContainText(
      "Confirmed",
    );
    const updates = page.locator(
      'section[aria-labelledby="status-updates-heading"]',
    );
    await expect(updates.getByText("Confirmed")).toBeVisible();
    await expect(updates.getByText("Pending payment")).toBeVisible();
  });
});
