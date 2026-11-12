import { and, eq } from "drizzle-orm";

import { db } from "../../../db";
import { photos } from "../../../db/schema";
import {
  measureUpright,
  renderDisplay,
  renderThumbnail,
} from "../../images/render";
import { getObjectStore, photoKey } from "../../storage";

/**
 * Renders a captured photo's `display` and `thumb` versions from its stored
 * master and marks the row `ready` (FR-4.8, NFR-2.3).
 *
 * This is the whole reason capture is asynchronous: `createItemFromPhoto`
 * stores one master and returns, so the upload request stays inside NFR-2.3's
 * five seconds, and the two smaller renditions are rendered here.
 *
 * **Idempotent, deliberately and load-bearing.** Every recovery path in this
 * task re-runs it: the stranded-photo sweep (`src/lib/jobs/sweep.ts`), a
 * pg-boss retry, and a job redelivered after a worker died mid-processing all
 * end up calling this again for a photo that may be partly or fully
 * processed. What makes that safe:
 *
 * - the two object keys are derived from the photo id, so a second run
 *   overwrites rather than accumulating (`photoKey` has no nonce in it);
 * - the renditions are deterministic — the same master, the same sharp
 *   settings, the same bytes — so an overwrite is a no-op in content;
 * - the row update is unconditional and sets every column it owns, so it does
 *   not matter what the row said before.
 *
 * It therefore re-renders an already-`ready` photo rather than returning
 * early. That costs one job's work — measured 61-63 ms for the largest master
 * this app stores, a 2560x1920 one — and buys the one property the sweep
 * needs: a photo whose row says `ready` but
 * whose renditions are missing — a worker killed between the puts and the
 * update — heals on the next pass. An early return on `ready` would make that
 * state permanent.
 *
 * **It rethrows after marking the row `failed`, which is a departure from the
 * plan's sketch** (the plan's test awaited it plainly). Without a throw the
 * job completes successfully in pg-boss's eyes and the three retries the plan
 * configures in Step 4 are unreachable — so a transient object-store blip
 * would leave the photo `failed` with nothing ever re-attempting it. With the
 * throw, pg-boss retries with backoff and a later success sets the row back
 * to `ready`; the cost is that the row reads `failed` during the retry window
 * rather than `pending`, which is the honest report of the last attempt.
 *
 * A failure never costs the user their photograph: the master is never
 * deleted or overwritten here, and `displayBytes`/`thumbBytes` are left null
 * so Task 13's cap never charges for renditions that do not exist.
 */
export async function processPhoto(photoId: string): Promise<void> {
  // The job payload carries only the photo id, so this row is the single
  // boundary that decides whose photo this is (CLAUDE.md's one-boundary
  // rule): `userId` comes from it and every object key below is derived from
  // that, never from anything the job carried.
  const [photo] = await db
    .select({ id: photos.id, userId: photos.userId })
    .from(photos)
    .where(eq(photos.id, photoId));

  if (!photo) {
    // A photo deleted between the enqueue and the dequeue, or a job left over
    // from a previous life of the database. Resolving is correct: there is
    // nothing to do and nothing wrong, and throwing would burn three retries
    // on it and then park it in the job history forever.
    return;
  }

  const store = getObjectStore();
  const owned = and(eq(photos.id, photoId), eq(photos.userId, photo.userId));

  try {
    const original = await store.get(photoKey(photo.userId, photoId, "original"));
    if (original === null) {
      // The row says `pending` and the object it names is gone. Not
      // recoverable by retrying, but it still has to end as `failed` rather
      // than as an exception that leaves the row `pending` forever.
      throw new Error(`photo ${photoId}: the stored original is missing`);
    }

    // `photos.width`/`height` describe the MASTER, not the display rendition:
    // they sit beside `originalBytes`, which is the master's size, so the two
    // must describe the same stored object. Aspect ratio is identical either
    // way, so nothing in the UI reads differently — but a storage report that
    // paired 1600x1200 with 2.2 MB would be describing an object that does
    // not exist.
    const master = await measureUpright(original);
    const display = await renderDisplay(original);
    const thumb = await renderThumbnail(original);

    await store.put(
      photoKey(photo.userId, photoId, "display"),
      display.buffer,
      display.contentType,
    );
    await store.put(
      photoKey(photo.userId, photoId, "thumb"),
      thumb.buffer,
      thumb.contentType,
    );

    // Last, so the row only claims `ready` once both objects are really
    // there. The reverse order would make a photo look renderable the moment
    // before a storage failure.
    await db
      .update(photos)
      .set({
        status: "ready",
        width: master.width,
        height: master.height,
        displayBytes: display.bytes,
        thumbBytes: thumb.bytes,
      })
      .where(owned);
  } catch (error) {
    // Only `status`. Leaving the byte columns alone keeps a previous
    // successful run's numbers truthful if this is a re-run, and keeps them
    // null on a first failure.
    //
    // Guarded, because the database is one of the things that can be broken
    // here: an unguarded `await` would throw its *own* error and replace the
    // one being handled, losing the diagnosis in the one place anybody reads
    // it. The row then stays `pending` and the stranded sweep picks it up,
    // which is the right outcome for a database outage anyway.
    try {
      await db.update(photos).set({ status: "failed" }).where(owned);
    } catch {
      // Deliberately swallowed: `error` below is the better report.
    }
    // The rethrow is what makes pg-boss retry (see the doc comment). Note
    // what it also does, because plan 3 inherits it: **pg-boss persists
    // whatever a handler throws into `pgboss.job.output`**, verbatim —
    // `message`, `stack` and the error's own enumerable properties (measured:
    // `{"name":"Error","stack":"Error: boom\n    at ..."}`). Nothing thrown
    // above carries a secret, so that is fine today. Plan 3's provider
    // handlers will build errors from HTTP responses made on the user's own
    // credential, and CLAUDE.md's "secrets never reach a log, an error
    // message, or the job history" (NFR-4.4) applies to this column: an error
    // thrown from a handler must carry nothing it would be wrong to store.
    throw error;
  }
}
