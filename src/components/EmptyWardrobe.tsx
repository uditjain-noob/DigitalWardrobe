import Link from "next/link";

import styles from "./wardrobe.module.css";

/**
 * The first screen every account ever sees (FR-7.7, FR-2.1, FR-2.2).
 *
 * An empty screen is an invitation to act, never a blank — UI design doc
 * §2.5. The copy is that document's, verbatim, and two lines of it are
 * load-bearing rather than filler: *"you can name it and tag it later, or
 * never"* is a promise about how this app works, answering the worry that
 * adding a piece commits you to describing it; and the shelf-onto-the-bed
 * line suggests a method, which is what sets up the bulk session the next
 * screen offers.
 */
export function EmptyWardrobe() {
  return (
    <div className={styles.centred}>
      <div className={styles.mark} aria-hidden="true">
        +
      </div>
      <h2>Nothing in here yet</h2>
      <p>
        Photograph something you own. One photograph is all a piece needs — you
        can name it and tag it later, or never.
      </p>
      <p>
        Most people start by emptying one shelf onto the bed and working through
        it.
      </p>
      <div className={styles.actions}>
        {/* Both routes into the same screen, because half of a wardrobe is
            already photographed. The screen itself is Task 16. */}
        <Link className={styles.action} href="/add">
          Take a photograph
        </Link>
        <Link className={`${styles.action} ${styles.ghost}`} href="/add">
          Choose from my library
        </Link>
      </div>
    </div>
  );
}
