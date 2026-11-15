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

/**
 * What a dimension declares about itself when nobody has said otherwise —
 * used by the vocabulary screen's form and by `POST /api/vocabulary/types`,
 * which is a quick create from the filter sheet that may send a name alone.
 *
 * It lives here, next to the rules themselves, because two copies of this
 * table are how a dimension created from the sheet comes to behave unlike one
 * created from its own screen. Each value is a requirement rather than a
 * preference:
 *
 * - `multiValue: true` — a dimension somebody invents for themselves is more
 *   often Season or Fit than Category, and a one-value default makes
 *   `addItemTag` refuse the second tag they add.
 * - `appliesToItems: true`, `appliesToOutfits: false` — FR-5.8 exists to keep
 *   a garment dimension out of outfit tagging, so outfits are opt in.
 * - `autofillSuggest: true` — FR-5.9's caution is about *inventing*
 *   vocabulary, not about proposing values the user has already defined.
 * - `autofillInvent: false` — FR-6.5. Without this, autofill into a free-form
 *   dimension sprawls the vocabulary the user is trying to keep tidy, and it
 *   does it quietly.
 */
export const DEFAULT_TAG_TYPE_RULES: TagTypeRules = {
  multiValue: true,
  appliesToItems: true,
  appliesToOutfits: false,
  autofillSuggest: true,
  autofillInvent: false,
};
