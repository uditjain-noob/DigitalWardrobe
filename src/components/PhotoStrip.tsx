"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

import type { ItemPhoto } from "../features/items/photos";

import styles from "./item.module.css";

/**
 * **Several photographs — which one is shown** (FR-2.4, FR-8.1).
 *
 * A piece may hold more than one photograph and exactly one of them is the
 * cover: the thumbnail everywhere the piece is listed. This is the only
 * screen where that choice is visible, so it draws them all and promoting one
 * is a tap on it.
 *
 * **`isPrimary` is read, never inferred from the order.** `listPhotos` sorts
 * by `created_at` and the first photograph is the cover by default, which
 * makes "the oldest one is the cover" look true right up until somebody
 * promotes another — so the mark comes from `items.primary_photo_id` and the
 * strip simply reports it.
 *
 * Each frame is an app URL (`/api/photos/<id>/thumb`), not a signed storage
 * URL: the route checks ownership on every request and 302s to a freshly
 * signed one, so the bytes never pass through the app process (NFR-3.6) and
 * nothing here holds a credential with five minutes on it.
 *
 * There is no delete control. `deletePhoto` exists and refuses a piece's last
 * photograph, but FR-2.6's delete belongs with the archive-or-delete screen
 * where the consequences are counted; a destructive control dropped into a
 * strip whose other taps are reversible is the wrong place for the one that
 * is not.
 */
export type PhotoStripProps = {
  itemId: string;
  photos: readonly ItemPhoto[];
  /** The piece's name, so each frame says what it is a photograph *of*. */
  pieceName: string;
};

export function PhotoStrip({ itemId, photos, pieceName }: PhotoStripProps) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function promote(photoId: string): Promise<void> {
    setBusy(true);
    setError(null);
    const response = await fetch(`/api/items/${itemId}/photos/${photoId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ primary: true }),
    }).catch(() => null);
    setBusy(false);

    if (response === null || !response.ok) {
      setError("That photograph did not become the cover, and nothing changed.");
      return;
    }
    // The cover is `items.primary_photo_id`, which every list reads — so the
    // server component is what re-renders rather than a local copy of the
    // answer kept here.
    router.refresh();
  }

  if (photos.length === 0) {
    return (
      <p className={styles.quiet}>
        This piece has no photographs. That should not be possible, and it is
        worth telling whoever runs this app.
      </p>
    );
  }

  return (
    <div className={styles.band}>
      <h2>Photographs</h2>
      {photos.length === 1 ? (
        <p className={styles.quiet}>
          One photograph, so it is the one shown everywhere this piece is
          listed.
        </p>
      ) : (
        <p className={styles.quiet}>
          Tap one to make it the photograph shown everywhere this piece is
          listed.
        </p>
      )}

      {error === null ? null : <p className={styles.error}>{error}</p>}

      <ul className={styles.strip}>
        {photos.map((photo, index) => (
          <li key={photo.id}>
            <button
              type="button"
              className={`${styles.frame}${
                photo.isPrimary ? ` ${styles.frameOn}` : ""
              }`}
              aria-pressed={photo.isPrimary}
              aria-label={
                photo.isPrimary
                  ? `Photograph ${index + 1} of ${pieceName}, the one shown`
                  : `Show photograph ${index + 1} of ${pieceName} instead`
              }
              disabled={busy || photo.isPrimary}
              onClick={() => void promote(photo.id)}
            >
              {photo.status === "ready" ? (
                // `next/image` is deliberately not used — see `ItemTile` for
                // the argument; the rendition was already sized by the worker.
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  className={styles.frameImage}
                  src={`/api/photos/${photo.id}/thumb`}
                  alt=""
                  width={74}
                  height={96}
                  loading="lazy"
                  decoding="async"
                />
              ) : (
                <span className={styles.frameImage} />
              )}
              <span className={styles.frameLabel}>
                {photo.isPrimary
                  ? "Shown"
                  : photo.status === "pending"
                    ? "Processing"
                    : photo.status === "failed"
                      ? "Not cut out"
                      : "Use this"}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
