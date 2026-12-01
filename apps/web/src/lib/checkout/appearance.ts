import type { Appearance } from "@stripe/stripe-js";

/**
 * Builds the Stripe Payment Element `appearance` object from the Crochet PeakZ
 * design tokens (`src/app/globals.css`, `design.md`) for both light and dark
 * themes.
 *
 * Stripe's hosted iframe cannot read CSS custom properties from the host
 * document directly, so we read resolved values from `getComputedStyle` at
 * runtime when available (falling back to the matching `globals.css` token
 * values during initial mount).
 */
export function buildStripeAppearance(isDark: boolean): Appearance {
  const readToken = (name: string, fallback: string): string => {
    if (typeof window === "undefined") {
      return fallback;
    }
    const value = window
      .getComputedStyle(document.documentElement)
      .getPropertyValue(name)
      .trim();
    return value || fallback;
  };

  const colorPrimary = readToken("--primary", isDark ? "#5fb8b3" : "#0f5c5c");
  const colorBackground = readToken("--card", isDark ? "#1b241f" : "#fffdf8");
  const colorText = readToken("--foreground", isDark ? "#f1f3ec" : "#1f2922");
  const colorTextSecondary = readToken(
    "--muted-foreground",
    isDark ? "#a4b0a5" : "#667067",
  );
  const colorDanger = readToken(
    "--destructive",
    isDark ? "#f97066" : "#b42318",
  );
  const inputBorder = readToken("--input", isDark ? "#78877a" : "#667067");
  const border = readToken("--border", isDark ? "#2e3b32" : "#dfe4da");
  const ring = readToken("--ring", isDark ? "#5fb8b3" : "#0f5c5c");

  return {
    theme: isDark ? "night" : "stripe",
    variables: {
      colorPrimary,
      colorBackground,
      colorText,
      colorTextSecondary,
      colorDanger,
      fontFamily: "DM Sans, system-ui, sans-serif",
      borderRadius: "8px",
      spacingUnit: "4px",
    },
    rules: {
      ".Input": {
        border: `1px solid ${inputBorder}`,
        boxShadow: "none",
      },
      ".Input:focus": {
        border: `1px solid ${ring}`,
        boxShadow: `0 0 0 2px ${ring}`,
      },
      ".Tab": {
        border: `1px solid ${border}`,
      },
      ".Tab--selected": {
        border: `1px solid ${colorPrimary}`,
      },
    },
  };
}
