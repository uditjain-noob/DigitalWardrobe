// Drizzle table definitions.
import {
  type AnyPgColumn,
  customType,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * Postgres `citext` — a case-insensitive text type. Used for `email` so a
 * unique constraint on the column rejects case-only collisions ("a@b.com"
 * vs "A@b.com") at the database level, not just in application code.
 * `drizzle-kit generate` cannot emit `CREATE EXTENSION`, so the migration
 * that creates the `users` table enables the extension explicitly before
 * using this type.
 */
const citext = customType<{ data: string }>({
  dataType() {
    return "citext";
  },
});

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: citext("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
});

/**
 * `id` is the SHA-256 hash (hex) of the session token, not the token itself
 * — so a database leak (backup, replica, SQL injection) does not hand out
 * usable session tokens. The raw token only ever exists in the cookie and
 * in memory between `createSession` and `setSessionCookie`.
 */
export const sessions = pgTable("sessions", {
  id: text("id").primaryKey(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/**
 * Fixed-window rate-limit counters (NFR-4.8). `key` identifies the action
 * plus the thing being limited (e.g. `signin:a@b.com`, `signup:1.2.3.4`);
 * `windowStart` is the start of the fixed window the count applies to. The
 * composite primary key is what makes the increment in
 * `src/lib/limits/rate-limit.ts` atomic: a single
 * `insert ... on conflict (key, window_start) do update set count = count + 1`
 * can only ever race with itself, not read-then-write in application code.
 */
export const rateLimits = pgTable(
  "rate_limits",
  {
    key: text("key").notNull(),
    windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
    count: integer("count").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.key, table.windowStart] })],
);

/**
 * Single-use tokens emailed to a user to prove control of their address —
 * for signup verification (`purpose: 'verify'`) and, from a later task,
 * password reset (`purpose: 'reset'`). `id` is the SHA-256 hash (hex) of the
 * raw token, for the same reason as `sessions.id`: a database leak must not
 * hand out usable tokens. `usedAt` being non-null (or `expiresAt` being in
 * the past, or `purpose` not matching what the caller expected) all make a
 * token equally unusable — callers must treat every rejection identically.
 */
export const emailTokens = pgTable("email_tokens", {
  id: text("id").primaryKey(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  purpose: text("purpose", { enum: ["verify", "reset"] }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/**
 * One thing the user owns to wear (FR-2.1). Created by the upload itself, so
 * it starts with no name and gets one later from the review screen or from
 * autofill — `name` being null is the normal state of a freshly captured
 * item, not an error.
 *
 * `primaryPhotoId` is the photo shown wherever the item appears. It is
 * nullable and set in the same transaction that inserts the item's first
 * photo, because the two tables reference each other: an item points at its
 * primary photo and every photo points at its item. Inserting the item with
 * a null primary photo, then the photo, then updating the item is what makes
 * that cycle satisfiable without deferred constraints.
 */
export const items = pgTable("items", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  name: text("name"),
  // The thunk's return type has to be annotated: `photos` is declared below
  // this table, so TypeScript cannot infer the column type here without
  // circularity.
  primaryPhotoId: uuid("primary_photo_id").references(
    (): AnyPgColumn => photos.id,
    { onDelete: "set null" },
  ),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/**
 * A captured photo of an item, in up to three renditions in object storage
 * (`original`, `display`, `thumb` — see `photoKey`).
 *
 * Only `original` exists when the row is first written: `status` is
 * `'pending'` and the rendition columns are null until the Task 11 worker
 * renders them, which is what keeps capture off the 5-second critical path
 * (NFR-2.3). `status` is `'failed'` if rendering could not complete; the
 * original is kept either way, so a failed rendition never costs the user
 * their photo.
 *
 * `originalBytes` is the length of the bytes actually *stored*, which is
 * never the upload: `original` is a downscaled master, 2560 px on the long
 * edge, upright and EXIF-free (NFR-3.2, and `renderMaster`). For a HEIC
 * upload it is rendered from the converted JPEG rather than from the
 * container (see `createItemFromPhoto`). `width`/`height` are the **stored
 * master's** post-rotation dimensions — the same object `originalBytes`
 * measures, so the three columns describe one thing rather than two. Not the
 * `display` rendition's, which is capped at a smaller edge: a storage report
 * pairing 1600x1200 with the master's 2.2 MB would be describing an object
 * that does not exist. (Aspect ratio is identical either way, so nothing in
 * the UI reads differently.) They are the worker's to fill in because the
 * pre-rotation values `decodeUpload` reports would be wrong for every
 * sideways photo.
 *
 * `userId` is denormalised onto the photo (it is reachable through `itemId`)
 * so that every ownership check, every storage key and every cap sum reads
 * it from one place without a join.
 */
export const photos = pgTable("photos", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  itemId: uuid("item_id")
    .notNull()
    .references(() => items.id, { onDelete: "cascade" }),
  originalBytes: integer("original_bytes").notNull(),
  displayBytes: integer("display_bytes"),
  thumbBytes: integer("thumb_bytes"),
  width: integer("width"),
  height: integer("height"),
  status: text("status", { enum: ["pending", "ready", "failed"] })
    .notNull()
    .default("pending"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});
