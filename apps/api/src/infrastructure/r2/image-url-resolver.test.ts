import { describe, expect, it } from "vitest";
import { R2ImageUrlResolver } from "./image-url-resolver.js";

const resolver = new R2ImageUrlResolver("https://cdn.crochet-peakz.example");

describe("R2ImageUrlResolver", () => {
  it("returns null for empty values", () => {
    expect(resolver.resolve(null)).toBeNull();
    expect(resolver.resolve(undefined)).toBeNull();
    expect(resolver.resolve("")).toBeNull();
    expect(resolver.resolve("   ")).toBeNull();
    expect(resolver.resolve("/")).toBeNull();
    expect(resolver.resolve("////")).toBeNull();
  });

  it("keeps absolute R2 URLs on the public host unchanged", () => {
    expect(
      resolver.resolve(
        "https://cdn.crochet-peakz.example/products/bear-main.webp",
      ),
    ).toBe("https://cdn.crochet-peakz.example/products/bear-main.webp");
  });

  it("returns null for absolute URLs on other hosts", () => {
    expect(resolver.resolve("https://example.com/image.webp")).toBeNull();
    expect(
      resolver.resolve("https://images.example.com/products/bear.webp"),
    ).toBeNull();
  });

  it("returns null for HTTP absolute URLs", () => {
    expect(
      resolver.resolve("http://cdn.crochet-peakz.example/products/bear.webp"),
    ).toBeNull();
  });

  it("returns null for malformed or credentialed absolute URLs", () => {
    expect(resolver.resolve("https://")).toBeNull();
    expect(
      resolver.resolve("https://cdn.crochet-peakz.example:bad/x"),
    ).toBeNull();
    expect(resolver.resolve("https://[bad")).toBeNull();
    expect(
      resolver.resolve(
        "https://user:pass@cdn.crochet-peakz.example/products/bear.webp",
      ),
    ).toBeNull();
  });

  it("returns null for an absolute URL on the right host with a different port", () => {
    expect(
      resolver.resolve(
        "https://cdn.crochet-peakz.example:8443/products/bear.webp",
      ),
    ).toBeNull();
  });

  it("passes through an absolute R2 URL that carries a query string or hash unchanged", () => {
    const absolute =
      "https://cdn.crochet-peakz.example/products/bear.webp?version=2#hero";

    expect(resolver.resolve(absolute)).toBe(absolute);
  });

  it("returns null for object keys that try to traverse the base path", () => {
    expect(resolver.resolve("products/../secrets/bear.webp")).toBeNull();
    expect(resolver.resolve("products/./bear.webp")).toBeNull();
    expect(resolver.resolve("./products/bear.webp")).toBeNull();
  });

  it("builds a public R2 URL and preserves slashes in the object key", () => {
    expect(resolver.resolve("products/bear-main.webp")).toBe(
      "https://cdn.crochet-peakz.example/products/bear-main.webp",
    );
  });

  it("strips all leading slashes from an object key", () => {
    expect(resolver.resolve("/products/bear-main.webp")).toBe(
      "https://cdn.crochet-peakz.example/products/bear-main.webp",
    );
    expect(resolver.resolve("///products/bear-main.webp")).toBe(
      "https://cdn.crochet-peakz.example/products/bear-main.webp",
    );
  });

  it("trims whitespace around an object key before building the URL", () => {
    expect(resolver.resolve("  products/bear-main.webp  ")).toBe(
      "https://cdn.crochet-peakz.example/products/bear-main.webp",
    );
  });

  it("encodes unsafe object key characters without encoding separators", () => {
    expect(resolver.resolve("products/bear ?#1.webp")).toBe(
      "https://cdn.crochet-peakz.example/products/bear%20%3F%231.webp",
    );
  });

  it("encodes unicode and literal percent signs in each object key segment", () => {
    expect(resolver.resolve("products/café 100%.webp")).toBe(
      "https://cdn.crochet-peakz.example/products/caf%C3%A9%20100%25.webp",
    );
  });

  it("supports an r2.dev public base URL", () => {
    const devResolver = new R2ImageUrlResolver("https://pub-1234abcd.r2.dev/");
    expect(devResolver.resolve("products/bear.webp")).toBe(
      "https://pub-1234abcd.r2.dev/products/bear.webp",
    );
  });

  it("supports a public base URL with a path prefix", () => {
    const prefixed = new R2ImageUrlResolver(
      "https://cdn.crochet-peakz.example/media/",
    );
    expect(prefixed.resolve("products/bear.webp")).toBe(
      "https://cdn.crochet-peakz.example/media/products/bear.webp",
    );
    expect(
      prefixed.resolve(
        "https://cdn.crochet-peakz.example/media/products/bear.webp",
      ),
    ).toBe("https://cdn.crochet-peakz.example/media/products/bear.webp");
    expect(
      prefixed.resolve("https://cdn.crochet-peakz.example/products/bear.webp"),
    ).toBeNull();
    expect(
      prefixed.resolve(
        "https://cdn.crochet-peakz.example/mediaevil/products/bear.webp",
      ),
    ).toBeNull();
    expect(
      prefixed.resolve(
        "https://cdn.crochet-peakz.example/media-other/products/bear.webp",
      ),
    ).toBeNull();
  });
});
