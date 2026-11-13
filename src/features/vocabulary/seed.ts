import { db } from "../../db";
import { tagTypes, tags } from "../../db/schema";
import type { TagTypeRules } from "./types";

/**
 * One shipped tag type: its rules plus the values it arrives pre-populated
 * with (FR-5.2). `tags` may be empty — General ships as a landing place for
 * quick inline tags (FR-5.10), not as a vocabulary of its own.
 */
export type BuiltInTagType = TagTypeRules & {
  name: string;
  tags: readonly string[];
};

/**
 * The built-in vocabulary, in display order.
 *
 * **These names and values are exact.** Later tasks assert them and the spec
 * lists them (FR-5.2); "t-shirt" is not "tshirt" and "Colour" is not "Color".
 * They are *seed data, not schema* (NFR-9.3): nothing in the app may branch
 * on a built-in's name, and the user may rename, extend, hide or re-rule any
 * of them afterwards.
 *
 * The rules, with their reasons:
 *
 * - **Category** and **Pattern** are one-value (FR-5.7): a garment is a shirt
 *   or it is trousers, and asking a photograph for two patterns produces
 *   noise rather than information. Colour, Style and General take several.
 * - **Category, Colour and Pattern are items-only** (FR-5.8). FR-5.8 names
 *   Category as the example of a dimension that should not clutter outfit
 *   tagging, and the same argument covers the other two garment-level ones: an
 *   outfit is not one colour. **Style** and **General** apply to both, because
 *   "formal" and a free-form note describe a whole outfit as readily as one
 *   piece.
 * - **Every type permits autofill to suggest** (FR-5.9) — the user can turn
 *   any of them off, and a shipped vocabulary autofill may not touch would
 *   make FR-6.3 useless out of the box.
 * - **No type permits autofill to invent** (FR-5.9, FR-6.5). This is the
 *   plan's explicit instruction and the conservative half of the rule: a
 *   provider proposing new names into a vocabulary the user is curating is
 *   how it sprawls. The user opts in per type.
 */
export const BUILT_IN_TYPES: readonly BuiltInTagType[] = [
  {
    name: "Category",
    multiValue: false,
    appliesToItems: true,
    appliesToOutfits: false,
    autofillSuggest: true,
    autofillInvent: false,
    tags: [
      "shirt",
      "t-shirt",
      "trousers",
      "jeans",
      "shorts",
      "skirt",
      "dress",
      "jacket",
      "knitwear",
      "shoes",
      "accessory",
      "other",
    ],
  },
  {
    name: "Colour",
    multiValue: true,
    appliesToItems: true,
    appliesToOutfits: false,
    autofillSuggest: true,
    autofillInvent: false,
    // Deliberately empty of shipped values: FR-5.2 pre-populates Category and
    // Style by name but names no colours, and a wardrobe's useful colour
    // vocabulary ("oatmeal", "petrol") is the user's own. Autofill and the
    // inline creator both fill it (FR-5.10, FR-6.5).
    tags: [],
  },
  {
    name: "Pattern",
    multiValue: false,
    appliesToItems: true,
    appliesToOutfits: false,
    autofillSuggest: true,
    autofillInvent: false,
    tags: [],
  },
  {
    name: "Style",
    multiValue: true,
    appliesToItems: true,
    appliesToOutfits: true,
    autofillSuggest: true,
    autofillInvent: false,
    tags: [
      "casual",
      "formal",
      "business",
      "athletic",
      "loungewear",
      "occasion",
    ],
  },
  {
    name: "General",
    multiValue: true,
    appliesToItems: true,
    appliesToOutfits: true,
    autofillSuggest: true,
    autofillInvent: false,
    tags: [],
  },
];

/**
 * The slice of Drizzle's database interface `seedVocabulary` needs, so it can
 * be handed either `db` or a transaction `tx` — `registerAccount` passes its
 * transaction, a backfill or a test can pass `db`.
 */
type Executor = Pick<typeof db, "insert">;

/**
 * Gives one account the built-in vocabulary (FR-5.2).
 *
 * Called from `registerAccount` **inside the transaction that inserts the
 * user**, so an account either has a vocabulary or does not exist. The
 * alternative — seeding afterwards, or from a job — produces an account that
 * can sign in, reach the wardrobe, and find no dimension to describe anything
 * along: a state no screen is designed for and no retry path exists for.
 * There is nothing expensive here to keep out of the transaction (two
 * `INSERT`s, eighteen rows, no network), which is what makes the atomic
 * choice free.
 *
 * Idempotent it is **not**: a second call for the same user violates
 * `tag_types_user_id_lower_name_unique` and throws. That is deliberate at
 * this point — the only caller is account creation, and a silent
 * `on conflict do nothing` would hide a double-seed rather than surface it.
 */
export async function seedVocabulary(
  userId: string,
  executor: Executor = db,
): Promise<void> {
  const typeRows = await executor
    .insert(tagTypes)
    .values(
      BUILT_IN_TYPES.map((type, index) => ({
        userId,
        name: type.name,
        builtin: true,
        position: index,
        multiValue: type.multiValue,
        appliesToItems: type.appliesToItems,
        appliesToOutfits: type.appliesToOutfits,
        autofillSuggest: type.autofillSuggest,
        autofillInvent: type.autofillInvent,
      })),
    )
    .returning({ id: tagTypes.id, name: tagTypes.name });

  const idByName = new Map(typeRows.map((row) => [row.name, row.id]));

  // `position` carries the shipped order. It has to: every row below is
  // written in one transaction and `created_at` defaults to `now()`, which is
  // the *transaction* timestamp in Postgres — so all twelve Category tags
  // share a `created_at` to the microsecond and could not be ordered by it.
  const tagRows = BUILT_IN_TYPES.flatMap((type) =>
    type.tags.map((name, index) => ({
      userId,
      tagTypeId: idByName.get(type.name) as string,
      name,
      position: index,
    })),
  );

  if (tagRows.length > 0) {
    await executor.insert(tags).values(tagRows);
  }
}
