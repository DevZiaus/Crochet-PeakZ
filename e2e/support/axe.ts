import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";

interface BrowserAnimation {
  readonly effect: {
    getComputedTiming(): { readonly endTime: number | string | null };
  } | null;
  readonly finished: Promise<unknown>;
  readonly playState: string;
  readonly timeline: unknown;
}

interface BrowserDocumentGlobal {
  readonly document: {
    readonly timeline: unknown;
    getAnimations(): BrowserAnimation[];
  };
}

/**
 * Waits for every finite animation and transition on the document to finish.
 *
 * Axe reads computed styles while it runs. Scanning during an open or close
 * fade blends colors with the page behind the element and reports a contrast
 * failure before the animation settles. Infinite animations (spinners) and
 * scroll driven view animations are skipped because they never finish.
 */
async function waitForFiniteAnimations(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const { document } = globalThis as unknown as BrowserDocumentGlobal;
    const animations = document.getAnimations().filter((animation) => {
      if (animation.timeline !== document.timeline) {
        return false;
      }
      if (animation.playState === "paused") {
        return false;
      }
      const endTime = animation.effect?.getComputedTiming().endTime;
      return typeof endTime === "number" && Number.isFinite(endTime);
    });

    await Promise.all(
      animations.map((animation) => animation.finished.catch(() => undefined)),
    );
  });
}

/**
 * Runs axe WCAG 2.1 AA checks after the page's finite animations settle.
 *
 * @param page Page under test.
 * @param label Optional state label included in the assertion message.
 */
export async function assertNoAxeViolations(
  page: Page,
  label?: string,
): Promise<void> {
  await waitForFiniteAnimations(page);
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(
    results.violations,
    `Axe violations${label ? ` (${label})` : ""}`,
  ).toEqual([]);
}
