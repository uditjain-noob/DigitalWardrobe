/**
 * **One spelling of the long date the app shows a person**, used by every
 * placeholder name there is: `placeholderName`'s "Piece added 3 November
 * 2026" (FR-2.5) and `outfitPlaceholderName`'s "Outfit, 3 November 2026"
 * (FR-9.4).
 *
 * It lives in `shared/` rather than in either feature because both need it
 * and neither owns it — an outfit name importing the items feature's
 * formatter, or a second `Intl.DateTimeFormat` with the same four options
 * written out again, are the two ways the wardrobe comes to print one date in
 * two styles on one screen.
 *
 * Pure: no database, no schema. The editing screens are client components
 * that re-derive a placeholder as the user types, so anything on this path
 * has to be reachable from a browser bundle (see `features/items/name.ts`).
 *
 * **UTC, deliberately.** The string is then the same wherever it is rendered
 * — server, client, or a test's assertion — which is what makes a placeholder
 * assertable at all. The cost is that something created just after midnight
 * at a positive offset reads as the previous day, and that is not worth a
 * timezone preference on the account to fix for a placeholder.
 */
const LONG_DATE = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

export function longDateUtc(date: Date): string {
  return LONG_DATE.format(date);
}
