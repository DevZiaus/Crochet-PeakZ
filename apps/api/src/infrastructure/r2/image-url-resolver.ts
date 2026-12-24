import type { ImageUrlResolver } from "../../domain/ports/image-url-resolver.js";

/**
 * Cloudflare R2 public delivery URL resolver.
 *
 * Database values are object keys. Absolute URLs pass through only when they
 * are HTTPS URLs on the configured public host (and below the configured base
 * path); every other absolute URL, including HTTP and foreign hosts, resolves
 * to null so the UI falls back to its placeholder. Slashes inside an object key
 * are preserved.
 */
export class R2ImageUrlResolver implements ImageUrlResolver {
  private readonly baseUrl: string;
  private readonly baseOrigin: string;
  private readonly basePath: string;

  /**
   * @param publicBaseUrl Public base URL of the R2 bucket or custom domain.
   */
  constructor(publicBaseUrl: string) {
    const parsed = new URL(publicBaseUrl);
    this.baseOrigin = parsed.origin;
    this.basePath = parsed.pathname.replace(/\/+$/, "");
    this.baseUrl = `${this.baseOrigin}${this.basePath}`;
  }

  /** @inheritdoc */
  resolve(objectKey: string | null | undefined): string | null {
    if (objectKey === null || objectKey === undefined) {
      return null;
    }

    const value = objectKey.trim();
    if (value.length === 0) {
      return null;
    }

    if (/^https?:\/\//i.test(value)) {
      try {
        const url = new URL(value);
        const underBasePath =
          this.basePath === "" ||
          url.pathname === this.basePath ||
          url.pathname.startsWith(`${this.basePath}/`);
        return url.protocol === "https:" &&
          url.origin === this.baseOrigin &&
          !url.username &&
          !url.password &&
          underBasePath
          ? value
          : null;
      } catch {
        return null;
      }
    }

    const relativeKey = value.replace(/^\/+/, "");
    if (relativeKey.length === 0) {
      return null;
    }

    const segments = relativeKey.split("/");
    if (segments.some((segment) => segment === "." || segment === "..")) {
      return null;
    }

    const encodedKey = segments
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    return `${this.baseUrl}/${encodedKey}`;
  }
}
