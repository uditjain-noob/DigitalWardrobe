import { longDateUtc } from "../../shared/date";

/**
 * **What an outfit is called** (FR-9.4), as pure functions — no database, no
 * schema, no Drizzle.
 *
 * The same split, for the same reason, as `features/items/name.ts`: the
 * screens that name a thing are client components whose name field shows the
 * derived name as its placeholder and re-derives it the moment the user
 * clears the box, and importing this from a module that touches the schema
 * would pull `db`, `pg` and every table definition into the browser bundle.
 *
 * It is also deliberately **the same shape** as the item rule rather than a
 * second mechanism: the user's own name if they set one, otherwise a
 * derivation, and the derivation ends at a date. What an outfit does *not*
 * have is the middle step — a piece can be named from its Category and
 * Colour tags, and an outfit's tags ("summer", "work") describe the occasion
 * rather than the thing, so "Summer work" would be a name for an idea rather
 * than for the clothes. FR-9.4 asks for the date, and the date is what this
 * gives.
 *
 * `displayName` is never written to `outfits.name`. It is a rendering, so a
 * stored copy would freeze at creation and a user who types a name takes it
 * back over.
 */

/** The name an unnamed outfit is shown under (FR-9.4). */
export function outfitPlaceholderName(createdAt: Date): string {
  return `Outfit, ${longDateUtc(createdAt)}`;
}

export type OutfitNameInput = {
  /** The user's own name for it, if they have given one. */
  name?: string | null;
  createdAt: Date;
};

/**
 * The user's name for the outfit, else the placeholder.
 *
 * A name of nothing but whitespace is **not** a name, the same rule
 * `toItemSummary` applies to `items.name`: `renameOutfit` already stores
 * `null` for one, but a row written by anything else (a fixture, a future
 * import, a migration) must not be able to show a person a blank label.
 */
export function outfitDisplayName(input: OutfitNameInput): string {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  return name.length > 0 ? name : outfitPlaceholderName(input.createdAt);
}
