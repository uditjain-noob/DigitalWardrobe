import type { CreateItemError } from "../../../../features/items/create";

/**
 * NFR-4.8's upload limit. 200 per hour per account, which is two full
 * first-session batches (FR-2.3's 100) with room to retry.
 *
 * HARDENING H4 is the interaction this number has with the decode timeout:
 * 200 uploads/hour at up to 20 s of decode each is roughly 1.1 CPU-hours per
 * hour from a single account, so the two have to be set together before the
 * app is reachable by strangers. Parked deliberately, not overlooked.
 */
export const UPLOAD_RATE_LIMIT = 200;
export const UPLOAD_RATE_WINDOW_SECONDS = 60 * 60;

/** What the client reads off a refused upload: a stable code, and a sentence. */
export type UploadFailureBody = {
  error: string;
  message: string;
};

/**
 * Every way an upload can be refused, as an HTTP status and a plain-language
 * sentence (NFR-5.8).
 *
 * This is a `Record<CreateItemError, …>` rather than a `switch` on purpose:
 * `CreateItemError` is defined next to the use case, and a ninth member
 * added there has to fail the build rather than fall through to a generic
 * "something went wrong" — which is the error message the design doc's copy
 * rules exist to forbid.
 *
 * Two members are **not reachable today**: `item_cap_reached` and
 * `storage_cap_reached` come from `checkCaps`, which is parked (HARDENING
 * H1) behind a commented seam in `createItemFromPhoto`. They are mapped
 * anyway, because the day that seam is filled is not the day anybody wants
 * to be writing error copy.
 *
 * Each message names the cause and offers the fix, with no apology — and
 * none of them contains its own code, a status number, or anything a
 * decoder said.
 */
export const UPLOAD_FAILURES: Record<
  CreateItemError,
  { status: number; message: string }
> = {
  not_verified: {
    // 403, not 401: the session is perfectly good, the address is not
    // confirmed. A 401 would send the client to sign in again, which fixes
    // nothing.
    status: 403,
    message:
      "Confirm your email address before adding photographs. We sent you a link when you created the account.",
  },
  too_large: {
    status: 413,
    message:
      "That photograph is larger than 15 MB. Most phones are well under that — a photo edited or exported at full quality can go over.",
  },
  unsupported_format: {
    status: 415,
    message:
      "That file is not a photograph this app can read. JPEG, PNG, WebP and HEIC all work.",
  },
  corrupt_image: {
    status: 422,
    message:
      "That photograph could not be opened. It may have been cut short while copying — try sending it again from the original.",
  },
  image_too_large: {
    status: 413,
    message:
      "That photograph has too many pixels to process. Scaling it down before adding it will work.",
  },
  item_cap_reached: {
    status: 409,
    message:
      "This account has reached the most pieces it can hold. Delete a piece to make room for another.",
  },
  storage_cap_reached: {
    status: 409,
    message:
      "This account has used all the storage it has. Deleting a piece frees its photographs.",
  },
  rate_limited: {
    status: 429,
    message:
      "A lot of photographs have gone up from this account in the last hour. Give it a while and carry on — nothing already added is affected.",
  },
};

/**
 * The status and body for one refusal. Pure, and tested as such: two of the
 * eight codes cannot be provoked end to end yet (see above), and a test that
 * cannot reach its own precondition is a test that cannot fail.
 */
export function uploadFailure(error: CreateItemError): {
  status: number;
  body: UploadFailureBody;
} {
  const { status, message } = UPLOAD_FAILURES[error];
  return { status, body: { error, message } };
}
