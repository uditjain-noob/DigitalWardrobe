/**
 * The vocabulary's domain types. One mechanism describes everything (FR-5.1),
 * so these shapes are the same whether a row was shipped as a built-in or
 * typed in by the user.
 */

/**
 * What a tag type declares about itself. Each of the five is a spec
 * requirement rather than a preference:
 *
 * - `multiValue` (FR-5.7) — may a piece hold several tags from this type, or
 *   exactly one? Category is naturally one, Colour and Season several.
 * - `appliesToItems` / `appliesToOutfits` (FR-5.8) — which surfaces offer it,
 *   so Category does not clutter outfit tagging and an outfit-only dimension
 *   like Occasion does not clutter item tagging.
 * - `autofillSuggest` (FR-5.9) — may autofill propose values in this type at
 *   all.
 * - `autofillInvent` (FR-5.9, FR-6.5) — may it propose a *new* tag here, or
 *   only tags that already exist. Without this, autofill into free-form types
 *   sprawls the vocabulary the user is trying to keep tidy.
 */
export type TagTypeRules = {
  multiValue: boolean;
  appliesToItems: boolean;
  appliesToOutfits: boolean;
  autofillSuggest: boolean;
  autofillInvent: boolean;
};

/**
 * A dimension. `builtin` is a label and the reason a hard delete is refused;
 * it confers no other privilege (NFR-9.3). `hidden` is FR-5.4 — a built-in
 * the user does not want stops appearing without its data being destroyed.
 * `position` is display order (FR-5.3).
 */
export type TagType = {
  id: string;
  userId: string;
  name: string;
  description: string | null;
  builtin: boolean;
  hidden: boolean;
  position: number;
} & TagTypeRules;

/**
 * A value inside a type. `description` is the user's own words for what the
 * tag means (FR-5.6) — both a reminder to themselves and the only thing that
 * makes a tag like "work-ok" legible to autofill (FR-6.3).
 */
export type Tag = {
  id: string;
  userId: string;
  tagTypeId: string;
  name: string;
  description: string | null;
};

/** Who put a tag on a piece (FR-5.14). */
export type ItemTagSource = "user" | "auto";
