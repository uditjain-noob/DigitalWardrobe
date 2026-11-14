/**
 * `%`, `_` and `\` are literal characters in a user's search string, not
 * wildcards (plan 2's Review Focus 5). Escaped with a backslash, which every
 * `like` in this project declares as its escape character explicitly rather
 * than relying on Postgres's default.
 *
 * Shared rather than copied: `listTags`' prefix match (plan 2 Task 3), the
 * filter query's search narrowing (Task 6) and Task 7's `searchItems` all
 * take the same user text, and two spellings of this is how one of them ends
 * up treating `50%` as "anything".
 *
 * The backslash doubling has to come first, or the backslash this function
 * introduces for `%` would itself be escaped.
 */
export function escapeLike(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("%", "\\%")
    .replaceAll("_", "\\_");
}
