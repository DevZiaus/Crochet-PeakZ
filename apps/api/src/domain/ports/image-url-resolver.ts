/**
 * Resolves a stored object key into a public delivery URL.
 *
 * Implemented at the API presentation edge so database values stay untouched.
 */
export interface ImageUrlResolver {
  /**
   * Resolves one image reference.
   *
   * @param objectKey Storage object key or absolute URL, or null.
   * @returns A delivery URL, or null when there is no image.
   */
  resolve(objectKey: string | null | undefined): string | null;
}
