"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

import styles from "./vocabulary.module.css";

/**
 * Merging two tags that mean the same thing (FR-5.12), and the one screen in
 * the app whose job is mostly to be honest about what it destroys.
 *
 * **The hazard.** `mergeTags` moves every piece from the absorbed tag onto
 * the kept one and then deletes the absorbed row — and the absorbed tag's
 * *description* goes with it. A description is the user's own words for what a
 * tag means (FR-5.6), the thing that makes "work-ok" legible to autofill
 * (FR-6.3), and precisely the sort of sentence nobody remembers having
 * written. So:
 *
 * - **both descriptions are on screen**, in full, before anything happens.
 *   This is the last moment one of them can be read, let alone copied.
 * - **the discard is stated beside the description it discards**, not in a
 *   footnote — §2.5's "say the consequence on the screen that causes it", at
 *   the granularity of the thing it is about.
 * - **which tag survives is a visible, reversible choice**, because the whole
 *   difference between a tidy-up and a loss is which of the two the user
 *   meant to keep. The survivor is drawn first and labelled, rather than
 *   being inferred from the order the app happened to list them in.
 *
 * `itemsAfter` is the union of the two tags' pieces, computed on the server
 * by the screen that renders this (`queryItems` with an any-of filter over
 * both tags) — the same number `mergeTags` returns afterwards, so the preview
 * is not a different count from the result. It is symmetric, which is why
 * swapping the survivor does not move it.
 */

export type MergeSide = {
  id: string;
  name: string;
  description: string | null;
  itemCount: number;
};

export function MergeTags({
  subject,
  candidate,
  itemsAfter,
}: {
  /** The tag whose screen this is. Survives unless the user swaps. */
  subject: MergeSide;
  /** The plausible duplicate, from `suggestMerges`. */
  candidate: MergeSide;
  /** How many pieces carry either tag — what the survivor ends up on. */
  itemsAfter: number;
}) {
  const router = useRouter();
  const [keepSubject, setKeepSubject] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const survivor = keepSubject ? subject : candidate;
  const absorbed = keepSubject ? candidate : subject;

  async function merge() {
    setBusy(true);
    setError(null);
    const response = await fetch(
      `/api/vocabulary/tags/${survivor.id}/merge`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ absorbTagId: absorbed.id }),
      },
    ).catch(() => null);

    if (!response || !response.ok) {
      setBusy(false);
      setError(
        "That merge did not happen, and nothing was changed. Try again in a moment.",
      );
      return;
    }

    // Always to the survivor's own screen: if the user swapped, the tag this
    // screen was about has just been deleted, and refreshing in place would
    // land them on a 404 they did not ask for.
    router.push(`/vocabulary/tag/${survivor.id}`);
    router.refresh();
  }

  return (
    <section className={styles.panel}>
      <h3>{candidate.name} looks like the same thing</h3>

      <div className={styles.sides}>
        <Side side={survivor} role="survivor" />
        <Side side={absorbed} role="absorbed" />
      </div>

      {/*
        The count, in the one place it appears, immediately above the action
        that produces it (§2.4's counted action). It is the union rather than
        a sum: pieces carrying both are one piece afterwards, not two.
      */}
      <p className={styles.quiet}>
        Afterwards {itemsAfter} pieces carry {survivor.name}.
      </p>

      {error === null ? null : <p className={styles.error}>{error}</p>}

      <div className={styles.actions}>
        <button
          type="button"
          className={styles.button}
          onClick={() => setKeepSubject((keeping) => !keeping)}
          disabled={busy}
        >
          Swap which one survives
        </button>
        <button
          type="button"
          className={`${styles.button} ${styles.primary}`}
          onClick={merge}
          disabled={busy}
        >
          Merge into {survivor.name}
        </button>
      </div>
    </section>
  );
}

/**
 * One of the two tags. `data-merge-side` carries which role it is playing, so
 * the screen's meaning is in the markup rather than only in its wording —
 * which is what lets a test assert that swapping actually swapped, rather
 * than that two names are both present.
 */
function Side({
  side,
  role,
}: {
  side: MergeSide;
  role: "survivor" | "absorbed";
}) {
  const survivor = role === "survivor";
  return (
    <div
      data-merge-side={role}
      className={`${styles.side} ${survivor ? styles.sideSurvivor : ""}`}
    >
      <p className={styles.sideLabel}>{survivor ? "Keep" : "Goes away"}</p>
      <p className={styles.sideName}>{side.name}</p>
      {side.description === null ? null : (
        <p className={styles.sideDescription}>{`“${side.description}”`}</p>
      )}
      <p className={styles.count}>
        {side.itemCount} {side.itemCount === 1 ? "piece" : "pieces"} now
      </p>
      {/*
        Only when there is something to lose. A tag with no description loses
        nothing but its name, and saying "its description is discarded" about
        a description that was never written is a warning about nothing — the
        kind that teaches a reader to skip the real one.
      */}
      {!survivor && side.description !== null ? (
        <p className={styles.discard}>
          Its description is discarded. Copy it out first if you still need
          those words.
        </p>
      ) : null}
    </div>
  );
}
