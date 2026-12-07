import { afterEach, describe, expect, it } from "vitest";
import { buildStripeAppearance } from "./appearance";

describe("buildStripeAppearance", () => {
  afterEach(() => {
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("style");
  });

  it("ignores stale light CSS variables when toggling into dark mode before data-theme updates", () => {
    document.documentElement.setAttribute("data-theme", "light");
    document.documentElement.style.setProperty("--primary", "#0f5c5c");
    document.documentElement.style.setProperty("--card", "#fffdf8");
    document.documentElement.style.setProperty("--foreground", "#1f2922");
    document.documentElement.style.setProperty("--muted-foreground", "#667067");
    document.documentElement.style.setProperty("--destructive", "#b42318");
    document.documentElement.style.setProperty("--input", "#667067");
    document.documentElement.style.setProperty("--border", "#dfe4da");
    document.documentElement.style.setProperty("--ring", "#0f5c5c");

    const appearance = buildStripeAppearance(true);

    expect(appearance.theme).toBe("night");
    expect(appearance.variables).toMatchObject({
      colorPrimary: "#5fb8b3",
      colorBackground: "#1b241f",
      colorText: "#f1f3ec",
      colorTextSecondary: "#a4b0a5",
      colorDanger: "#f97066",
    });
    expect(appearance.rules?.[".Input"]).toMatchObject({
      border: "1px solid #78877a",
    });
  });

  it("ignores stale dark CSS variables when toggling into light mode before data-theme updates", () => {
    document.documentElement.setAttribute("data-theme", "dark");
    document.documentElement.style.setProperty("--primary", "#5fb8b3");
    document.documentElement.style.setProperty("--card", "#1b241f");
    document.documentElement.style.setProperty("--foreground", "#f1f3ec");
    document.documentElement.style.setProperty("--muted-foreground", "#a4b0a5");
    document.documentElement.style.setProperty("--destructive", "#f97066");
    document.documentElement.style.setProperty("--input", "#78877a");
    document.documentElement.style.setProperty("--border", "#2e3b32");
    document.documentElement.style.setProperty("--ring", "#5fb8b3");

    const appearance = buildStripeAppearance(false);

    expect(appearance.theme).toBe("stripe");
    expect(appearance.variables).toMatchObject({
      colorPrimary: "#0f5c5c",
      colorBackground: "#fffdf8",
      colorText: "#1f2922",
      colorTextSecondary: "#667067",
      colorDanger: "#b42318",
    });
    expect(appearance.rules?.[".Input"]).toMatchObject({
      border: "1px solid #667067",
    });
  });

  it("reads live computed CSS variables when data-theme matches the requested mode", () => {
    document.documentElement.setAttribute("data-theme", "dark");
    document.documentElement.style.setProperty("--primary", "#112233");
    document.documentElement.style.setProperty("--card", "#101814");
    document.documentElement.style.setProperty("--foreground", "#fafcf7");

    const darkAppearance = buildStripeAppearance(true);
    expect(darkAppearance.variables).toMatchObject({
      colorPrimary: "#112233",
      colorBackground: "#101814",
      colorText: "#fafcf7",
    });

    document.documentElement.setAttribute("data-theme", "light");
    document.documentElement.style.setProperty("--primary", "#0a4c4c");
    document.documentElement.style.setProperty("--card", "#fefcf5");
    document.documentElement.style.setProperty("--foreground", "#18201a");

    const lightAppearance = buildStripeAppearance(false);
    expect(lightAppearance.variables).toMatchObject({
      colorPrimary: "#0a4c4c",
      colorBackground: "#fefcf5",
      colorText: "#18201a",
    });
  });
});
