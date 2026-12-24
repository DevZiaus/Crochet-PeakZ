# apps/api R2 storage

## Overview

Cloudflare R2 public image URL resolution. `src/infrastructure/r2/` implements the `ImageUrlResolver` port declared in `src/domain/ports/image-url-resolver.ts`. Stored values are R2 object keys; the adapter builds public delivery URLs under `R2_PUBLIC_BASE_URL` without rewriting database values. The resolver runs at the presentation edge (catalog, cart, and checkout) so the domain never knows about delivery URLs.

## Key files

| File                                               | Owns                                                                                                                      |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `src/infrastructure/r2/image-url-resolver.ts`      | `R2ImageUrlResolver`: object key to public delivery URL, absolute URL pass through, and safety checks                     |
| `src/infrastructure/r2/image-url-resolver.test.ts` | Unit tests for empty values, host and path checks, traversal, encoding, and base path prefixes                            |
| `src/domain/ports/image-url-resolver.ts`           | `ImageUrlResolver` port (`resolve(objectKey)` returns a delivery URL or `null`)                                           |
| `src/config/env.ts`                                | `parseR2PublicBaseUrl`: requires an absolute `https` URL without credentials, query, or hash, and strips trailing slashes |

## Conventions

- **Base URL**: `R2_PUBLIC_BASE_URL` is normalized once in the constructor (origin plus pathname without trailing slashes). `env.ts` rejects missing, placeholder, non `https`, credentialed, query, and hash values at startup.
- **Object keys**: null, blank, or slash only values return `null`. Leading slashes are stripped and each path segment is percent encoded, preserving `/` separators. Keys containing `.` or `..` segments return `null`.
- **Absolute URLs**: only `https` URLs on the configured public origin (same port) and at or below the configured base path pass through unchanged. HTTP URLs, other hosts, credentials, and malformed URLs return `null`.
- **Fallback**: `null` makes the web fall back to its local placeholder image. The resolver never throws and never changes stored values.

## Gotchas

- `*.r2.dev` hosts are always allowed by `next/image`; a custom R2 domain must be passed as `R2_PUBLIC_BASE_URL` when building `apps/web` so `next.config.ts` adds it to `remotePatterns`.
- Base path matching is segment aware: a base path of `/media` does not allow `/mediaevil/...`.

## Related specs

- [0006 Product catalog storefront](../../../../../docs/specs/0006-product-catalog-storefront/index.md)
- [0001 Stack and architecture](../../../../../docs/specs/0001-stack-and-architecture/index.md)
- [0004 Platform-agnostic deployment](../../../../../docs/specs/0004-platform-agnostic-deployment/index.md)

_Drafted by /sync from the introducing change, worth a quick human pass._
