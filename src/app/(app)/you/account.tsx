/*
 * The markup lives beside the page rather than inside it, the same reason as
 * the `(auth)` screens' `forms.tsx`: Next 15 rejects a `page.tsx` that exports
 * anything but the route's own fields, and this way the screen can be rendered
 * and inspected directly in a test without awaiting the session the page
 * resolves for it.
 */

import Link from "next/link";

import styles from "../../../components/account.module.css";
import { ResendVerification } from "../../../components/ResendVerification";

/**
 * The account screen — the "You" tab (FR-1.2, FR-1.4).
 *
 * It holds the three facts a signed-in person has no other way to see: which
 * account they are in, whether the address is confirmed, and the way out.
 *
 * Settings proper — the cutout switch, the usage meters, the theme, account
 * deletion — are Task 17 and the design doc's "Settings" and "Delete my
 * account" screens. This is the account screen that has to exist for the app
 * to be navigable, not that one.
 */
export function AccountScreen({
  email,
  verified,
}: {
  email: string;
  verified: boolean;
}) {
  return (
    <main className={styles.screen}>
      <h1>You</h1>

      <section className={styles.band}>
        <p className={styles.label}>Signed in as</p>
        <p className={styles.email}>{email}</p>
        {verified ? (
          <p className={styles.quiet}>This address is confirmed.</p>
        ) : (
          <div className={styles.row}>
            {/*
              The consequence, on the screen that can do something about it
              (§2.5). It is not cosmetic: `createItemFromPhoto` refuses with
              `not_verified` until the address is confirmed, so an unconfirmed
              account cannot add a single photograph.
            */}
            <p className={styles.quiet}>
              This address is not confirmed yet, so photographs will not upload
              until it is. We sent a link when you created the account.
            </p>
            <ResendVerification />
          </div>
        )}
      </section>

      <section className={styles.band}>
        {/*
          The vocabulary screens' only way in, and the reason this section
          exists at all.

          The bottom tabs are Wardrobe, Add and You (UI design §2.4), and
          vocabulary is not one of them — rightly, since it is upkeep rather
          than a destination. But the project has already shipped one
          unreachable feature: `/add` existed for sixteen tasks reachable only
          from the *empty* wardrobe, so a wardrobe with anything in it had no
          way to the capture screen, and the user found it by using the app. A
          screen with no link to it is not built.
        */}
        <h2>Your tags</h2>
        <p className={styles.quiet}>
          Every dimension you describe clothes along, the tags inside them, and
          what each one means in your own words.
        </p>
        <p>
          <Link className={styles.link} href="/vocabulary">
            Browse your vocabulary
          </Link>
        </p>
      </section>

      <section className={styles.band}>
        <h2>Signing out</h2>
        {/*
          Said accurately rather than impressively: `revokeSession` deletes
          this one session, so the design doc's "this signs you out
          everywhere else" would be a promise this code does not keep.
        */}
        <p className={styles.quiet}>
          This signs you out on this device only, and leaves your wardrobe
          exactly as it is.
        </p>
        <form method="post" action="/api/auth/signout" className={styles.row}>
          {/*
            A POST, and a form rather than a link. `sameSite: 'lax'` means the
            session cookie still rides along on a cross-site top-level
            navigation, so a GET sign-out could be fired by somebody else's
            `<a>` or by a link prefetch — see the route's own comment. A
            cross-site POST carries no cookie.
          */}
          <button className={styles.button} type="submit">
            Sign out
          </button>
        </form>
      </section>

      <p>
        {/* FR-1.4's statement was reachable only from signup, which is the one
            screen a signed-in person can never see again. */}
        <Link className={styles.link} href="/privacy">
          Privacy statement: what we store
        </Link>
      </p>
    </main>
  );
}
