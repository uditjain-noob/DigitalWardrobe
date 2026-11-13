"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

import { HitArea } from "./HitArea";
import styles from "./nav.module.css";

/**
 * The bottom bar — UI design doc §2.4's "Bottom tabs", on every signed-in
 * screen.
 *
 * This was not in any plan task. It came from using the app on a phone: the
 * wardrobe linked to `/add` only from its empty state, so the moment the
 * wardrobe had anything in it there was no way to reach the capture screen
 * short of typing the URL, and there was no sign-out control anywhere in the
 * UI at all even though `POST /api/auth/signout` has been built and tested
 * since Task 6.
 *
 * Three destinations, and deliberately only three:
 *
 * - **Filtering is not a tab.** The design doc puts it inside the wardrobe as
 *   a sheet reached from that screen, because a filter is a state of the
 *   wardrobe rather than a place to be — a filter tab would have to decide
 *   what it shows when nothing is filtered.
 * - **Outfits is not a tab yet.** It arrives in plan 4. A tab that leads to a
 *   404 is worse than a tab that is not there, and the bar is a list rather
 *   than a fixed four-column grid precisely so adding the fourth later is a
 *   one-line change that re-divides the width.
 *
 * `usePathname` is why this is a client component; it is also what keeps the
 * mark correct across a client-side navigation, which a server component
 * reading the URL once could not do.
 */
export const DESTINATIONS = [
  { href: "/wardrobe", label: "Wardrobe" },
  { href: "/add", label: "Add" },
  { href: "/you", label: "You" },
] as const;

/**
 * Whether `pathname` is at or inside `href`.
 *
 * Prefix-matching, not equality: plan 2 adds `/wardrobe/<id>`, and a bar that
 * un-marks itself as soon as the user opens a piece would be wrong on most of
 * the screens in the app. The boundary is a `/` so that a future `/added`
 * does not light up `/add`.
 */
export function isCurrent(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}

export function BottomNav() {
  // `usePathname` is typed non-null but returns null during an unusual
  // render; an empty string simply marks nothing, which is the safe answer.
  const pathname = usePathname() ?? "";

  return (
    <nav className={styles.bar} aria-label="Main">
      <ul className={styles.tabs}>
        {DESTINATIONS.map(({ href, label }) => {
          const current = isCurrent(pathname, href);
          return (
            <li key={href} className={styles.slot}>
              {/*
                `HitArea` rather than padding: NFR-8.2's geometry lives in one
                component, and the tab is drawn at 44 anyway, so the two agree
                instead of one compensating for the other.
              */}
              <HitArea
                as={Link}
                href={href}
                className={`${styles.tab} ${current ? styles.current : ""}`}
                // The current destination, for assistive tech. The 2px rule
                // above the label is the same fact for everybody else.
                aria-current={current ? "page" : undefined}
              >
                <span className={styles.label}>{label}</span>
              </HitArea>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
