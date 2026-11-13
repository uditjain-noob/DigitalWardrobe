import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { POST } from "../../src/app/api/items/upload/route";
import {
  UPLOAD_FAILURES,
  UPLOAD_RATE_LIMIT,
  UPLOAD_RATE_WINDOW_SECONDS,
  uploadFailure,
} from "../../src/app/api/items/upload/failure";
import { db } from "../../src/db";
import { items, photos, rateLimits, users } from "../../src/db/schema";
import type { CreateItemError } from "../../src/features/items/create";
import { createSession } from "../../src/lib/auth/session";
import { getObjectStore, photoKey } from "../../src/lib/storage";
import { resetTestDb } from "../helpers/db";
import { routePost } from "../helpers/route";

const UPLOAD_URL = "http://localhost:3000/api/items/upload";

function fixture(name: string): Buffer {
  return readFileSync(resolve(process.cwd(), "tests/fixtures", name));
}

/**
 * Prefixes to sweep out of object storage after each test.
 *
 * Not optional tidiness. `resetTestDb` truncates the tables but cannot
 * touch Garage, so a stored master whose rows have been truncated is, by
 * definition, an orphaned object — and `tests/lib/jobs/sweep.test.ts`
 * asserts `reclaimOrphanedPhotoObjects()` returns *exactly* the one orphan
 * it planted. Measured: without this `afterEach`, this file's three
 * successful uploads turned that test red with
 * `expected [ …(3) ] to deeply equal [ Array(1) ]`. Every file in this
 * suite that puts an object cleans up after itself for the same reason
 * (`tests/features/items/create.test.ts` does it first).
 */
const userPrefixes: string[] = [];

async function signedInUser(
  email: string,
  options: { verified?: boolean } = {},
): Promise<{ userId: string; token: string }> {
  const [row] = await db
    .insert(users)
    .values({
      email,
      passwordHash: "not-a-real-hash",
      emailVerifiedAt: options.verified === false ? null : new Date(),
    })
    .returning({ id: users.id });
  const { token } = await createSession(row.id);
  userPrefixes.push(`users/${row.id}/`);
  return { userId: row.id, token };
}

type UploadBody = { error?: string; message?: string } & Record<
  string,
  unknown
>;

async function upload(
  file: { bytes: Buffer; name?: string; type?: string } | null,
  options: { sessionToken?: string } = {},
): Promise<{ status: number; headers: Headers; body: UploadBody }> {
  const form = new FormData();
  if (file) {
    form.set(
      "photo",
      new File([new Uint8Array(file.bytes)], file.name ?? "piece.jpg", {
        type: file.type ?? "image/jpeg",
      }),
    );
  }
  const response = await POST(
    routePost(UPLOAD_URL, { body: form, sessionToken: options.sessionToken }),
  );
  return {
    status: response.status,
    headers: response.headers,
    body: (await response.clone().json()) as UploadBody,
  };
}

/** The window `consumeRateLimit` aligns to, for a given width. */
function windowStart(windowSeconds: number): Date {
  const windowMs = windowSeconds * 1000;
  return new Date(Math.floor(Date.now() / windowMs) * windowMs);
}

describe("POST /api/items/upload", () => {
  beforeEach(async () => {
    await resetTestDb();
  });

  afterEach(async () => {
    const store = getObjectStore();
    for (const prefix of userPrefixes.splice(0)) {
      const keys = await store.list(prefix);
      if (keys.length > 0) await store.delete(keys);
    }
  });

  it("creates an item from a multipart upload", async () => {
    const { userId, token } = await signedInUser("capture@example.com");

    // The declared type and the filename are deliberately wrong. NFR-4.9
    // says an upload is validated by inspecting its content, so a real JPEG
    // announced as a text file still becomes an item — and, in the other
    // direction, the test below shows a PDF named `.jpg` does not.
    const { status, body } = await upload(
      { bytes: fixture("upright.jpg"), name: "not-really.txt", type: "text/plain" },
      { sessionToken: token },
    );

    expect(status).toBe(201);
    expect(typeof body.itemId).toBe("string");
    expect(typeof body.photoId).toBe("string");

    // The item, its photo row and its bytes all exist — the route is wired
    // to the real use case, not to a stub that answers 201.
    const rows = await db.select().from(items).where(eq(items.userId, userId));
    expect(rows).toHaveLength(1);
    expect(rows[0].primaryPhotoId).toBe(body.photoId);
    const [photo] = await db
      .select()
      .from(photos)
      .where(eq(photos.id, String(body.photoId)));
    expect(photo.status).toBe("pending");
    expect(photo.originalBytes).toBeGreaterThan(0);
    const stored = await getObjectStore().get(
      photoKey(userId, String(body.photoId), "original"),
    );
    expect(stored?.length).toBe(photo.originalBytes);
  });

  it("returns 401 when signed out", async () => {
    const { status, body } = await upload({ bytes: fixture("upright.jpg") });

    expect(status).toBe(401);
    expect(body.error).toBe("unauthorized");
    expect(body.message).toMatch(/sign in/i);
    // Nothing was created, and no account's upload budget was spent by an
    // anonymous request: the limiter is keyed on the user, so it is consumed
    // after the session is resolved and never before.
    expect(await db.select().from(items)).toHaveLength(0);
    expect(await db.select().from(rateLimits)).toHaveLength(0);
  });

  it("returns a plain-language message and a stable error code for each CreateItemError", async () => {
    // NFR-5.8, asserted as a pure function over the whole union rather than
    // by provoking each code. Two of the eight — `item_cap_reached` and
    // `storage_cap_reached` — are **not reachable today**: `checkCaps` is
    // parked (HARDENING H1) and `createItemFromPhoto` has a commented seam
    // where it will go. A test that pretended to provoke them would be a
    // test that cannot fail, which this project has already found four of.
    // `UPLOAD_FAILURES` is a `Record<CreateItemError, ...>`, so a ninth
    // member of the union fails `tsc` rather than slipping through with no
    // message at all.
    const codes = Object.keys(UPLOAD_FAILURES) as CreateItemError[];
    expect(codes).toHaveLength(8);
    expect(codes).toContain("storage_cap_reached");

    for (const code of codes) {
      const { status, body } = uploadFailure(code);
      expect(body.error).toBe(code);
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(500);
      // Plain language: a sentence a person can act on, never the code
      // itself and never a raw technical error.
      expect(body.message).not.toContain(code);
      expect(body.message).not.toMatch(/_|\berror\b|exception|status \d/i);
      expect(body.message).toMatch(/^[A-Z].*[.?]$/);
      expect(body.message.split(" ").length).toBeGreaterThan(4);
    }

    // The code the plan names, with its message, exactly as the client reads
    // it off the wire.
    expect(uploadFailure("storage_cap_reached").body).toEqual({
      error: "storage_cap_reached",
      message: expect.stringMatching(/storage/i),
    });

    // The four codes that *are* reachable, provoked end to end against the
    // real decoder so the mapping above is wired to something.
    const unverified = await signedInUser("unverified@example.com", {
      verified: false,
    });
    expect(
      await upload({ bytes: fixture("upright.jpg") }, {
        sessionToken: unverified.token,
      }),
    ).toMatchObject({
      status: UPLOAD_FAILURES.not_verified.status,
      body: { error: "not_verified" },
    });

    const { token } = await signedInUser("reachable@example.com");
    const cases: { file: Parameters<typeof upload>[0]; error: CreateItemError }[] =
      [
        {
          file: { bytes: Buffer.alloc(15 * 1024 * 1024 + 1, 1) },
          error: "too_large",
        },
        {
          // A PDF with a photograph's name: refused on content (NFR-4.9).
          file: { bytes: fixture("not-an-image.pdf"), name: "piece.jpg" },
          error: "unsupported_format",
        },
        { file: { bytes: fixture("truncated.jpg") }, error: "corrupt_image" },
      ];
    for (const { file, error } of cases) {
      const { status, body } = await upload(file, { sessionToken: token });
      expect({ status, error: body.error }).toEqual({
        status: UPLOAD_FAILURES[error].status,
        error,
      });
      expect(body.message).toBe(UPLOAD_FAILURES[error].message);
    }

    // None of the refusals left an item, a photo row or an object behind.
    expect(await db.select().from(items)).toHaveLength(0);
    expect(await db.select().from(photos)).toHaveLength(0);
  });

  it("rate limits uploads per account", async () => {
    // NFR-4.8. Seeded rather than driven: 200 real uploads would be 200
    // decodes, and the limiter's own counting is already tested in
    // `tests/lib/limits/rate-limit.test.ts`. What is under test here is that
    // this route consumes the right key, with the right limit, before it
    // reads the body.
    const { userId, token } = await signedInUser("busy@example.com");
    const other = await signedInUser("calm@example.com");
    expect(UPLOAD_RATE_LIMIT).toBe(200);
    expect(UPLOAD_RATE_WINDOW_SECONDS).toBe(3_600);
    await db.insert(rateLimits).values({
      key: `upload:${userId}`,
      windowStart: windowStart(UPLOAD_RATE_WINDOW_SECONDS),
      count: UPLOAD_RATE_LIMIT,
    });

    const refused = await upload(
      { bytes: fixture("upright.jpg") },
      { sessionToken: token },
    );

    expect(refused.status).toBe(429);
    expect(refused.body.error).toBe("rate_limited");
    expect(refused.body.message).toMatch(/hour/i);
    // A 429 has to say when to come back, or a client can only guess.
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await db.select().from(items)).toHaveLength(0);

    // Per account, not per app: the next person's first upload is fine.
    const allowed = await upload(
      { bytes: fixture("upright.jpg") },
      { sessionToken: other.token },
    );
    expect(allowed.status).toBe(201);
  });
});
