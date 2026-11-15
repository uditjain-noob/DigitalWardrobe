import { env } from "../../env";

/**
 * Whether an account is exempt from the per-account caps — NFR-7.3's "the
 * author's own account can be exempted", which is what makes open signup and
 * a personal wardrobe the same deployment.
 *
 * Compared case-insensitively on both sides: `users.email` is `citext`, so
 * the stored address keeps whatever case it was typed in, and an operator
 * writing `Udit@Example.com` in the env file means the same account.
 *
 * **One definition, shared.** It was private to `vocab-caps.ts` until plan 4
 * Task 1 added a third cap in a second file; two copies of this is how an
 * exemption comes to apply to tags but not to outfits, which would read as
 * the cap misfiring rather than as the exemption being half-wired.
 */
export function isCapExempt(email: string): boolean {
  const normalised = email.trim().toLowerCase();
  return env.CAP_EXEMPT_EMAILS.some(
    (exempt) => exempt.toLowerCase() === normalised,
  );
}
