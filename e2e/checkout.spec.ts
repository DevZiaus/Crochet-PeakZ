/**
 * End to end flow for checkout and Stripe payment (Spec 0009).
 *
 * Drives the real browser against Next.js, Express, and PostgreSQL with
 * `STRIPE_TRANSPORT=fake` and `FakePaymentForm`:
 * - Visitor adds a product to cart, clicks Checkout -> `/login?next=%2Fcheckout`.
 * - Signs in as a verified customer and waits for visitor cart merge on `/checkout`.
 * - Verifies empty field validation error summary focus, country requote, and currency switch.
 * - Simulates a card decline, sees inline error and enabled Pay button.
 * - Retries with Approve payment, lands on `/checkout/complete?order=CP-...`,
 *   sees `Payment received` and cleared header cart badge.
 * - Audits WCAG 2.1 AA with axe-core on `/checkout` and `/checkout/complete`
 *   in both light and dark themes.
 */
import AxeBuilder from "@axe-core/playwright";
import { test as base, expect, type Page } from "@playwright/test";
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

async function switchCurrency(
  page: Page,
  isMobile: boolean,
  target: "BDT" | "USD",
): Promise<void> {
  const optionName =
    target === "USD" ? "$ USD, US dollars" : "৳ BDT, Bangladeshi taka";

  if (isMobile) {
    await page.getByRole("button", { name: "Open menu" }).click();
    const navDrawer = page.getByRole("dialog", { name: "Mobile navigation" });
    await expect(navDrawer).toBeVisible();
    await navDrawer.getByRole("radio", { name: optionName }).click();
    await expect(
      navDrawer.getByRole("radio", { name: optionName }),
    ).toBeChecked();
    await navDrawer.getByRole("button", { name: "Close menu" }).click();
    await expect(navDrawer).toBeHidden();
    return;
  }

  const triggerName = target === "USD" ? "Currency: ৳ BDT" : "Currency: $ USD";
  await page.getByRole("button", { name: triggerName }).click();
  await page.getByRole("menuitemradio", { name: optionName }).click();
}

async function runAxeAudit(page: Page): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(results.violations).toEqual([]);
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

test.describe("checkout and Stripe payment end to end", () => {
  test("visitor merges cart via /login?next=/checkout, simulates decline then success, clears badge, and passes axe in light and dark themes (AC-1..AC-19)", async ({
    page,
    authDb,
    isMobile,
  }) => {
    const account = await authDb.createUser({ verified: true });

    // 1. Visitor adds a product to cart and presses Checkout in the cart drawer (AC-1).
    await page.goto(BEAR_SLUG);
    await page.getByRole("button", { name: "Add to cart" }).click();

    const drawer = page.getByRole("dialog", { name: "Shopping cart" });
    await expect(drawer).toBeVisible();
    await expect(drawer.getByText("Checkout is coming soon")).toHaveCount(0);

    const checkoutLink = drawer.getByRole("link", { name: "Checkout" });
    await expect(checkoutLink).toHaveAttribute(
      "href",
      "/login?next=%2Fcheckout",
    );
    await checkoutLink.click();

    // 2. Sign in and land on /checkout where CartProvider merges the visitor cart (AC-1, AC-2).
    await expect(page).toHaveURL(/\/login\?next=%2Fcheckout/);
    const loginForm = page.locator("form");
    await loginForm
      .getByRole("textbox", { name: "Email", exact: true })
      .fill(account.email);
    await loginForm
      .getByRole("textbox", { name: "Password", exact: true })
      .fill(account.password);
    await loginForm.getByRole("button", { name: "Sign in" }).click();

    await expect(page).toHaveURL(/\/checkout$/, { timeout: 20_000 });
    await expect(
      page.getByRole("heading", { level: 1, name: "Checkout" }),
    ).toBeVisible();
    await expect(page.getByText("Sunflower Amigurumi Bear")).toBeVisible();
    await expect(page.getByText("Domestic BD")).toBeVisible();

    // 3. Light theme axe audit on /checkout (AC-18).
    await runAxeAudit(page);

    // 4. Empty required fields -> pressing Pay focuses validation error summary (AC-4, AC-18).
    await page.getByRole("button", { name: /Pay ৳1,970/ }).click();
    await expect(
      page.getByText("Please fix the following details before paying:"),
    ).toBeVisible();

    // 5. Switch country to Canada -> International shipping requotes (AC-5).
    await page.getByLabel(/Country/).selectOption("CA");
    await expect(page.getByText("International")).toBeVisible();
    await expect(
      page.getByRole("button", { name: /Pay ৳4,300/ }),
    ).toBeVisible();

    // 5b. Switch currency from BDT to USD through the real header / mobile drawer control
    // without a page reload, verifying USD shipping, line totals, grand total, and Pay label (AC-6).
    await page.evaluate(() => {
      (
        globalThis as unknown as { cpCheckoutNoReload?: boolean }
      ).cpCheckoutNoReload = true;
    });
    await switchCurrency(page, isMobile, "USD");
    const summarySection = page.locator(
      'section[aria-labelledby="checkout-summary-heading"]',
    );
    const shippingSection = page.locator(
      'section[aria-labelledby="checkout-shipping-heading"]',
    );
    await expect(shippingSection.getByText("$20.00")).toBeVisible();
    await expect(summarySection.getByText("$22.00").first()).toBeVisible();
    await expect(summarySection.getByText("$42.00")).toBeVisible();
    await expect(
      page.getByRole("button", { name: /Pay \$42\.00/ }),
    ).toBeVisible();

    // Switch back to Bangladesh in USD -> Domestic BD $2.00, grand total $24.00.
    await page.getByLabel(/Country/).selectOption("BD");
    await expect(page.getByText("Domestic BD")).toBeVisible();
    await expect(shippingSection.getByText("$2.00")).toBeVisible();
    await expect(summarySection.getByText("$24.00")).toBeVisible();
    await expect(
      page.getByRole("button", { name: /Pay \$24\.00/ }),
    ).toBeVisible();

    // Switch back to BDT -> Domestic BD ৳170, grand total ৳1,970, still without a reload.
    await switchCurrency(page, isMobile, "BDT");
    await expect(
      page.getByRole("button", { name: /Pay ৳1,970/ }),
    ).toBeVisible();
    const stayedWithoutReload = await page.evaluate(
      () =>
        (globalThis as unknown as { cpCheckoutNoReload?: boolean })
          .cpCheckoutNoReload === true,
    );
    expect(stayedWithoutReload).toBe(true);

    // 6. Fill shipping address and notes (AC-4).
    await page.getByLabel(/Full name/).fill("Nadia Rahman");
    await page.getByLabel(/Phone/).fill("+880 1711-000000");
    await page.getByLabel(/Street address/).fill("House 12, Road 4, Dhanmondi");
    await page.getByLabel(/City/).fill("Dhaka");
    await page.getByLabel(/State or division/).fill("Dhaka");
    await page.getByLabel(/Postal code/).fill("1205");
    await page
      .getByRole("textbox", { name: "Order notes" })
      .fill("Please gift wrap");

    // 7. Simulate card decline via FakePaymentForm -> inline error, Pay re-enabled (AC-11).
    await page.getByLabel("Simulate card decline").check();
    const [declineEventRes] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.url().endsWith("/api/checkout/test-events") &&
          res.request().method() === "POST",
      ),
      page.getByRole("button", { name: /Pay ৳1,970/ }).click(),
    ]);
    expect(declineEventRes.status()).toBe(200);
    const declineEventBody = (await declineEventRes.json()) as {
      received: boolean;
      eventId?: string;
    };
    expect(declineEventBody.eventId).toMatch(/^evt_fake_/);
    if (declineEventBody.eventId) {
      authDb.trackWebhookEventId(declineEventBody.eventId);
    }
    await expect(page.getByText("Your card was declined.")).toBeVisible();
    await expect(
      page.getByRole("button", { name: /Pay ৳1,970/ }),
    ).toBeEnabled();

    // 8. Switch to dark theme and audit /checkout in dark mode (AC-18).
    await switchToDarkTheme(page, isMobile);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await runAxeAudit(page);

    // 9. Retry with Approve payment -> navigates to /checkout/complete?order=CP-... (AC-7, AC-11, AC-15).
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
      received: boolean;
      eventId?: string;
    };
    expect(approveEventBody.eventId).toMatch(/^evt_fake_/);
    if (approveEventBody.eventId) {
      authDb.trackWebhookEventId(approveEventBody.eventId);
    }

    await expect(page).toHaveURL(
      /\/checkout\/complete\?order=CP-\d{6}-\d{4,}/,
      {
        timeout: 20_000,
      },
    );
    await expect(
      page.getByRole("heading", { level: 1, name: "Payment received" }),
    ).toBeVisible();
    await expect(page.getByText("Sunflower Amigurumi Bear")).toBeVisible();
    await expect(page.getByText("৳1,970")).toBeVisible();

    // Header cart badge clears after confirmation (AC-15, AC-19).
    await expect(
      page.getByRole("button", { name: "Shopping cart, empty", exact: true }),
    ).toBeVisible();

    // 10. Audit /checkout/complete in dark theme, then light theme (AC-18).
    await runAxeAudit(page);
    if (isMobile) {
      await page.getByRole("button", { name: "Open menu" }).click();
      const navDrawer = page.getByRole("dialog", { name: "Mobile navigation" });
      await expect(navDrawer).toBeVisible();
      await navDrawer
        .getByRole("button", { name: "Switch to light mode" })
        .click();
      await navDrawer.getByRole("button", { name: "Close menu" }).click();
      await expect(navDrawer).toBeHidden();
    } else {
      await page.getByRole("button", { name: "Switch to light mode" }).click();
    }
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await runAxeAudit(page);
  });
});
