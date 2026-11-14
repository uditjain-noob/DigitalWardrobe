// Drizzle table definitions.
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  check,
  customType,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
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
export const emailTokens = pgTable(
  "email_tokens",
  {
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
  },
  (table) => [
    // See `photos.status` below for the whole argument. These two were the
    // last columns whose `enum` existed only in TypeScript; they are
    // constrained in the same migration, because leaving one of the pair
    // behind is exactly what made it unclear whether the project constrains
    // these columns or not.
    check(
      "email_tokens_purpose_check",
      sql`${table.purpose} in ('verify', 'reset')`,
    ),
  ],
);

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
 *
 * `archivedAt` is FR-8.2: a piece the user no longer wears but does not want
 * to lose. Non-null means archived, and the archive screen shows the date,
 * which is why it is a timestamp rather than a boolean. **It changes what
 * "the wardrobe" means**: every list of a user's pieces — `listItems`, the
 * `total` beside it, plan 2 Task 6's `queryItems`, and the per-account item
 * cap once it exists (HARDENING H1) — is the pieces whose `archived_at is
 * null`. That predicate lives in exactly one place, `NOT_ARCHIVED` in
 * `src/features/items/list.ts`, because a query that forgets it makes
 * archiving look like it did nothing.
 */
export const items = pgTable(
  "items",
  {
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
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (table) => [
    /**
     * The wardrobe, in its default order (NFR-2.2, plan 2 Task 6).
     *
     * **Partial**, because every list of the wardrobe carries
     * `archived_at is null` (`NOT_ARCHIVED`): the predicate is then absorbed
     * by the index rather than re-checked per row, and the archived pieces
     * are not in it at all. `includeArchived` and the archive screen get no
     * index from this one — HARDENING H5 has the complement.
     *
     * **Ascending, and that is measured rather than assumed.** Both of
     * `queryItems`' date sorts reverse *together* (`created_at desc, id
     * desc` for newest, `asc, asc` for oldest), so one ascending index
     * serves both: at NFR-6.1's ceiling the newest page plans as
     * `Index Scan Backward using items_user_id_created_at_id_active_idx`
     * with **no Sort node** and no `Filter: archived_at IS NULL`, 0.08 ms
     * against 0.96 ms for the `Seq Scan` + top-N heapsort it replaces.
     * (H5's note that the trailing `id` must descend is about a *mixed*
     * ordering — `created_at desc, id asc` — which no single index can serve
     * in either direction. These two are not mixed.)
     */
    index("items_user_id_created_at_id_active_idx")
      .on(table.userId, table.createdAt, table.id)
      .where(sql`${table.archivedAt} is null`),
  ],
);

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
export const photos = pgTable(
  "photos",
  {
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
  },
  (table) => [
    // The enum above is a TypeScript-only narrowing: Drizzle's
    // `text(..., { enum })` emits no SQL at all, and `status = 'banana'`
    // inserted fine until this constraint existed (measured, HARDENING H14).
    // That matters because the UI derives "still processing" from
    // `status === 'pending'` and "could not be rendered" from `'failed'`, so
    // any third value renders as a finished photograph — the one reading
    // nothing downstream checks for. `item_tags.source` carries the same
    // constraint for the same reason.
    check(
      "photos_status_check",
      sql`${table.status} in ('pending', 'ready', 'failed')`,
    ),
  ],
);

/**
 * A dimension the user describes their wardrobe along — Category, Colour,
 * Fabric, Season (FR-5.1). The four built-ins and the General type arrive as
 * **seed rows, not schema** (NFR-9.3): a built-in row has exactly the shape
 * of a user-created one, and `builtin` governs nothing but a label and the
 * refusal to hard-delete. Hiding one (FR-5.4) sets `hidden` and keeps its
 * data.
 *
 * The five rule columns are FR-5.7 (`multiValue` — one tag from this type per
 * piece, or several), FR-5.8 (`appliesToItems` / `appliesToOutfits`) and
 * FR-5.9 (`autofillSuggest` — autofill may propose values here at all;
 * `autofillInvent` — it may propose names that do not exist yet).
 *
 * `position` orders types for display and for reordering (FR-5.3). It is also
 * the only thing that makes the shipped order reproducible: every seeded row
 * is inserted in one transaction, and `now()` is the transaction timestamp,
 * so `created_at` is identical across all of them to the microsecond.
 *
 * The unique index is on `lower(name)`, not on `name`: "Shirt" and "shirt"
 * are the same dimension to a person, and a vocabulary that fragments by
 * capitalisation stops being trustworthy (FR-5.12's reason for existing).
 * Enforcing it here rather than in application code means no read-then-write
 * race can slip a duplicate past it. The index leads with `user_id`, so it
 * also serves the per-account lookups and the `user_id` foreign key.
 */
export const tagTypes = pgTable(
  "tag_types",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    builtin: boolean("builtin").notNull().default(false),
    hidden: boolean("hidden").notNull().default(false),
    position: integer("position").notNull().default(0),
    multiValue: boolean("multi_value").notNull().default(true),
    appliesToItems: boolean("applies_to_items").notNull().default(true),
    appliesToOutfits: boolean("applies_to_outfits").notNull().default(false),
    autofillSuggest: boolean("autofill_suggest").notNull().default(true),
    autofillInvent: boolean("autofill_invent").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("tag_types_user_id_lower_name_unique").on(
      table.userId,
      sql`lower(${table.name})`,
    ),
  ],
);

/**
 * One value inside a tag type (FR-5.5, FR-5.6). `description` is the user's
 * own words for what the tag means — the thing that makes "work-ok" legible
 * to a person later and to autofill at all (FR-6.3). It is deliberately not
 * sanitised: it is user text that plan 3 places into a provider request, and
 * escaping is that adapter's job (NFR-4.10); stripping characters here would
 * corrupt legitimate descriptions.
 *
 * Unique on `(user_id, tag_type_id, lower(name))`: the same name may exist in
 * two different types ("black" is a Colour and could be a Pattern), but not
 * twice in one, case-insensitively. Leading with `user_id` and `tag_type_id`
 * also serves "every tag in this type for this account", which is how the
 * tagging sheet reads the vocabulary.
 *
 * `position` carries the shipped order of a built-in type's values — see
 * `tagTypes.position` for why `created_at` cannot. User-created tags all take
 * the default and are ordered by the caller (`listTags` ranks by item count).
 */
export const tags = pgTable(
  "tags",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tagTypeId: uuid("tag_type_id")
      .notNull()
      .references(() => tagTypes.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    position: integer("position").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("tags_user_id_tag_type_id_lower_name_unique").on(
      table.userId,
      table.tagTypeId,
      sql`lower(${table.name})`,
    ),
    // The unique index above leads with `user_id`, so it cannot serve the
    // `tag_type_id` foreign key's own lookups — deleting a tag type has to
    // find its children, and so does any "tags of this type" read that does
    // not already know the owner.
    index("tags_tag_type_id_idx").on(table.tagTypeId),
  ],
);

/**
 * Which tags sit on which piece. The primary key `(item_id, tag_id)` is what
 * makes `addItemTag` idempotent and what makes a merge of two tags that both
 * sit on one piece an `on conflict do nothing` rather than a crash.
 *
 * `source` records whether the user set the tag or autofill did (FR-5.14), so
 * the UI can show which is which. It carries a CHECK constraint as well as
 * the TypeScript enum, because Drizzle's `text(..., { enum })` emits no SQL
 * at all — measured on this project's own `photos.status`, which accepts
 * `'banana'` and then reads as a legitimate state. One column deciding "the
 * user confirmed this" must not be able to hold a value no branch handles.
 *
 * There is no `user_id` here: ownership comes from `items.user_id` and
 * `tags.user_id`, both of which the use cases check at one boundary before
 * writing. Denormalising a third copy would create a way for the three to
 * disagree.
 */
export const itemTags = pgTable(
  "item_tags",
  {
    itemId: uuid("item_id")
      .notNull()
      .references(() => items.id, { onDelete: "cascade" }),
    tagId: uuid("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
    source: text("source", { enum: ["user", "auto"] })
      .notNull()
      .default("user"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.itemId, table.tagId] }),
    /**
     * The primary key leads with `item_id`, so the `tag_id` foreign key has
     * no index of its own. Tag delete and merge (FR-5.12) both re-point or
     * remove every row for one tag, and so does every `exists` probe in
     * `tagFilterCondition` — "which pieces carry this tag".
     *
     * `item_id` is the second column rather than nothing (it was
     * `item_tags_tag_id_idx` until plan 2 Task 6) because that probe asks
     * for exactly this pair and for no other column: the index then answers
     * it without touching the heap. Measured at NFR-6.1's ceiling: every
     * filter plan that used `item_tags_tag_id_idx` uses this one, since
     * `tag_id` is still its leading column, so nothing that worked before
     * lost an index.
     */
    index("item_tags_tag_id_item_id_idx").on(table.tagId, table.itemId),
    check("item_tags_source_check", sql`${table.source} in ('user', 'auto')`),
  ],
);
