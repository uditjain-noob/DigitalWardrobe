"use client";

import styles from "./wardrobe.module.css";

/**
 * The wardrobe would not load (NFR-5.8).
 *
 * Copy verbatim from the UI design doc's "Could not load" state. It names
 * the cause, says what is *not* at stake — the pieces are on the server —
 * and offers the one action worth offering. No apology, and no raw error:
 * the status code or `TypeError: Failed to fetch` behind this screen never
 * reaches it.
 *
 * The second line is the honest one. Offline browsing is a later phase, so
 * this screen does not imply a cached wardrobe exists.
 */
export function LoadFailed({ onRetry }: { onRetry: () => void }) {
  return (
    <div className={styles.centred}>
      <div className={styles.mark} aria-hidden="true">
        ↗
      </div>
      <h2>Could not reach your wardrobe</h2>
      <p>
        The connection dropped partway. Nothing is lost — your pieces are on the
        server, not on this phone.
      </p>
      <p>
        If you are somewhere with no signal, this will keep failing until you
        have one.
      </p>
      <div className={styles.actions}>
        <button className={styles.action} type="button" onClick={onRetry}>
          Try again
        </button>
      </div>
    </div>
  );
}
