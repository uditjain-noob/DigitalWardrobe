/**
 * The three photo renditions a captured item can have in object storage.
 * `original` is stored synchronously on upload; `display` and `thumb` are
 * rendered by a later pg-boss job (plan 1 Task 11).
 *
 * A runtime list as well as a type, because two callers need to enumerate
 * them rather than name one: the photo route re-checks a version arriving
 * from a URL path, and `deletePhoto` removes every rendition a photograph
 * could have. A second hand-written copy of the three names is how one of
 * them survives a delete.
 */
export const PHOTO_VERSIONS = ["original", "display", "thumb"] as const;

export type PhotoVersion = (typeof PHOTO_VERSIONS)[number];

/**
 * One object as a listing reports it. `lastModified` is the storage server's
 * own timestamp and is `null` when it did not send one — which the orphan
 * sweep in `src/lib/jobs/sweep.ts` treats as "age unknown", and therefore as
 * not reclaimable, because every safety argument it makes rests on that
 * timestamp.
 */
export type StoredObject = {
  key: string;
  lastModified: Date | null;
};

/**
 * The object-storage boundary. Implementations are S3-compatible (Garage
 * locally, Cloudflare R2 in production) — see `src/lib/storage/s3.ts`.
 *
 * The bucket behind this interface is always private: nothing is ever made
 * public. Reads happen only through `signedGetUrl`'s short-lived, unguessable
 * URLs (NFR-3.6) — with one exception, `get`, which is for the server's own
 * use: the worker has to read a stored master back to render from it, and
 * signing a URL for itself to then fetch would be two round trips and a
 * credential in a URL for no gain.
 */
export interface ObjectStore {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  /** The object's bytes, or `null` if there is no object under `key`. */
  get(key: string): Promise<Buffer | null>;
  signedGetUrl(key: string, ttlSeconds: number): Promise<string>;
  /**
   * Deletes every key, batched internally where the underlying protocol
   * requires it (`S3ObjectStore` chunks at 1,000, S3/R2's own limit). A
   * chunk that fails after earlier chunks genuinely succeeded throws
   * `PartialDeleteFailure` rather than a plain `Error`, carrying the keys
   * that really were deleted before the failure — see that class in
   * `src/lib/storage/s3.ts`.
   */
  delete(keys: string[]): Promise<void>;
  exists(key: string): Promise<boolean>;
  list(prefix: string): Promise<string[]>;
  /** Like `list`, but carrying each object's own last-modified timestamp. */
  listEntries(prefix: string): Promise<StoredObject[]>;
}
