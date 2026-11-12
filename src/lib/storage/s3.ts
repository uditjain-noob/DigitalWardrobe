import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import { env } from "../../env";
import type { ObjectStore, StoredObject } from "./types";

/**
 * The most keys one `DeleteObjects` request may carry.
 *
 * Not a tuning choice — a protocol limit. The SDK's own documentation for the
 * command says so in this repo's `node_modules`
 * (`@aws-sdk/client-s3/dist-types/commands/DeleteObjectsCommand.d.ts`: "The
 * request can contain a list of up to 1,000 keys that you want to delete"),
 * and S3 and R2 both reject a larger request outright.
 *
 * It is chunked here rather than at each caller because **Garage does not
 * enforce it** — measured, 1,005 keys in one request succeeded locally — so
 * no test against the dev stack can discriminate an unchunked `delete` and
 * the first thing to notice would be production. What it would cost there is
 * not one failed request: the orphan sweep passes its whole reclaimable set
 * in one call, so once a backlog crosses 1,000 the daily sweep throws every
 * time and reclaims nothing, and the backlog only grows — the path stops
 * working permanently at exactly the scale it exists for. Tasks 16 and 17
 * build account and item deletion on this same method, where a user with
 * ~333 photos is already over the limit.
 */
const DELETE_BATCH = 1_000;

/**
 * Thrown by `delete` when a later chunk fails after one or more earlier
 * chunks genuinely succeeded.
 *
 * `delete` awaits each chunk in order, so a failure on chunk *n* propagates
 * only after chunks `1..n-1`'s objects are really gone — the task-11
 * re-review measured this directly (a throw on chunk 2 of 3, after chunk 1's
 * 1,000 keys had already been deleted) and found that the plain throw this
 * used to be lost that fact completely: `reclaimOrphanedPhotoObjects`'s own
 * contract is "returns the keys deleted", and a caller that only sees an
 * exception has no way to learn that some of the deletion it asked for did
 * happen. Harmless for the orphan sweep specifically — these are rows with
 * no `photos` entry, so the next pass simply re-lists and finds whatever is
 * left — but Tasks 16 and 17 build account and item deletion on this same
 * method, where "deleted some of it and then failed" is a materially
 * different thing to tell a user than "deleted none of it".
 *
 * `deletedKeys` is a plain enumerable property, deliberately, not a getter
 * or a method: pg-boss's `serialize-error` (see `process-photo.ts`'s closing
 * comment) persists every own-enumerable property of a thrown error into
 * `pgboss.job.output`, so this reaches the job history for free, with no
 * logger and no change to how `reclaimOrphanedPhotoObjects` or any future
 * caller invokes `delete`.
 */
export class PartialDeleteFailure extends Error {
  readonly name = "PartialDeleteFailure";
  readonly deletedKeys: string[];
  readonly failedChunkKeys: string[];

  constructor(
    deletedKeys: string[],
    failedChunkKeys: string[],
    totalRequested: number,
    cause: unknown,
  ) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    // `totalRequested` rather than `deletedKeys.length + failedChunkKeys.length`:
    // a backlog of more than two chunks leaves a third category — keys that
    // were never attempted at all, because the loop stopped at the failing
    // chunk — and silently folding those into "failed" would overstate what
    // is known about them.
    const unattempted = totalRequested - deletedKeys.length - failedChunkKeys.length;
    super(
      `deleted ${deletedKeys.length} of ${totalRequested} requested key(s) before a chunk failed (${failedChunkKeys.length} in the failing chunk, ${unattempted} never attempted): ${reason}`,
      { cause },
    );
    this.deletedKeys = deletedKeys;
    this.failedChunkKeys = failedChunkKeys;
  }
}

/**
 * S3-compatible object store. `forcePathStyle: true` and a hardcoded
 * `region: "auto"` let the exact same client configuration serve both
 * Garage locally (configured with `s3_region = "auto"` in
 * `docker/garage.toml`) and Cloudflare R2 in production, which also uses
 * `"auto"` — the region never needs to be a per-environment setting.
 */
export class S3ObjectStore implements ObjectStore {
  private client: S3Client;
  private bucket: string;

  constructor(
    config: {
      endpoint: string;
      bucket: string;
      accessKeyId: string;
      secretAccessKey: string;
    } = {
      endpoint: env.S3_ENDPOINT,
      bucket: env.S3_BUCKET,
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    },
  ) {
    this.bucket = config.bucket;
    this.client = new S3Client({
      endpoint: config.endpoint,
      region: "auto",
      forcePathStyle: true,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
    });
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  async get(key: string): Promise<Buffer | null> {
    try {
      const result = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      if (!result.Body) {
        return null;
      }
      // `transformToByteArray` buffers the whole object, which is what every
      // caller wants (sharp needs a complete buffer) and is bounded by what
      // this app stores: a 2560 px master, measured at ~2.2 MB for a 12 MP
      // photo (NFR-3.2). It is not a general-purpose download.
      return Buffer.from(await result.Body.transformToByteArray());
    } catch (error) {
      // `NoSuchKey` is the S3 code; Garage and R2 both surface it as the
      // error's `name`. Anything else — a transport failure, a credential
      // problem — is a real failure and must not be reported as "absent",
      // because a caller that renders from this would then treat a storage
      // outage as a permanently unrenderable photo.
      if (error instanceof Error && error.name === "NoSuchKey") {
        return null;
      }
      throw error;
    }
  }

  async signedGetUrl(key: string, ttlSeconds: number): Promise<string> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn: ttlSeconds },
    );
  }

  async delete(keys: string[]): Promise<void> {
    // Keys already confirmed deleted, chunk by chunk — kept so a failure on
    // a *later* chunk can report what earlier chunks genuinely finished,
    // rather than losing that fact to a plain throw. See
    // `PartialDeleteFailure`.
    const deletedKeys: string[] = [];
    for (let from = 0; from < keys.length; from += DELETE_BATCH) {
      const chunk = keys.slice(from, from + DELETE_BATCH);
      try {
        await this.deleteBatch(chunk);
      } catch (error) {
        throw new PartialDeleteFailure(deletedKeys, chunk, keys.length, error);
      }
      deletedKeys.push(...chunk);
    }
  }

  private async deleteBatch(keys: string[]): Promise<void> {
    if (keys.length === 0) {
      return;
    }
    // `DeleteObjectsCommand` does not error on an already-absent key — it
    // reports it in `.Errors` with code `NoSuchKey` alongside the
    // successfully-deleted ones, which is exactly the "tolerate a mix of
    // present and absent keys" behaviour this method promises. A
    // `NoSuchKey` entry means the end state (the key is gone) already
    // matches what the caller asked for, so those are filtered out. Any
    // other code in `.Errors` — throttling, an internal error, access
    // denied on one key — is a genuine per-object failure: the request as a
    // whole did not throw, but that key was NOT deleted, so we must not
    // resolve as though it was (NFR-5.2: no orphaned photo).
    const result = await this.client.send(
      new DeleteObjectsCommand({
        Bucket: this.bucket,
        Delete: { Objects: keys.map((Key) => ({ Key })) },
      }),
    );
    const realErrors = (result.Errors ?? []).filter(
      (error) => error.Code !== "NoSuchKey",
    );
    if (realErrors.length > 0) {
      const codes = realErrors.map((error) => error.Code).join(", ");
      throw new Error(`delete failed for ${realErrors.length} key(s): ${codes}`);
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return true;
    } catch (error) {
      if (error instanceof Error && error.name === "NotFound") {
        return false;
      }
      throw error;
    }
  }

  async list(prefix: string): Promise<string[]> {
    return (await this.listEntries(prefix)).map((entry) => entry.key);
  }

  async listEntries(prefix: string): Promise<StoredObject[]> {
    const entries: StoredObject[] = [];
    let continuationToken: string | undefined;
    do {
      const result = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );
      for (const object of result.Contents ?? []) {
        if (object.Key !== undefined) {
          entries.push({
            key: object.Key,
            // Measured against Garage v1.1.0: `LastModified` comes back on
            // every listed object, with millisecond precision. It is still
            // typed optional by the SDK, and the orphan sweep refuses to act
            // without it, so a server that omits it costs an unreclaimed
            // object rather than a deleted photograph.
            lastModified: object.LastModified ?? null,
          });
        }
      }
      if (result.IsTruncated && result.NextContinuationToken === undefined) {
        // A truncated page with no token to continue from. Returning what we
        // have would be a silently partial listing, which is survivable for
        // the orphan sweep (it would reclaim fewer objects) and not at all
        // for the prefix deletes Tasks 16 and 17 build on `list` — a user
        // asked to delete their account would be told it was done while some
        // of their photographs stayed in the bucket. A listing that cannot be
        // completed is an error, not a short answer.
        throw new Error(
          `listing ${prefix} came back truncated with no continuation token; refusing to report a partial listing`,
        );
      }
      continuationToken = result.IsTruncated
        ? result.NextContinuationToken
        : undefined;
    } while (continuationToken !== undefined);
    return entries;
  }
}
