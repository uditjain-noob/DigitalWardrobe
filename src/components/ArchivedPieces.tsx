"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { ArchivedItem } from "../features/items/lifecycle";
import { altTextFor } from "../lib/alt-text";

import { LoadFailed } from "./LoadFailed";
import styles from "./rows.module.css";

/**
 * **The archive** (FR-8.3, FR-8.4) — every piece that has left the wardrobe,
 * when it left, how many outfits still use it, and the two things that can be
 * done about it.
 *
 * ## Restoring is one tap; deleting is not
 *
 * FR-8.3 says restore, and restoring is reversible — the piece goes back into
 * the wardrobe and can be archived again — so a confirmation would be
 * ceremony. Deleting is final, so FR-8.4 requires one that says what will go,
 * and this screen's own `previewDeleteItem`-shaped sentence is below.
 *
 * ## The outfit column, and what the bulk action may touch
 *
 * §6 lists the column as one of the design's twelve additions, with the
 * reason: *"the only place that can tell you which are safe to delete."*
 * That is exactly how it is used here — the bulk action offers **only** the
 * pieces no outfit uses, and names the ones it is leaving behind rather than
 * quietly excluding them.
 *
 * **Every count is zero until plan 4**, because outfits do not exist yet:
 * `listArchived` sets `outfitCount: 0` on every row. So today the bulk action
 * covers the whole archive and the confirmation says, truthfully, that
 * nothing here is in an outfit. The moment plan 4 fills that field the
 * screen starts splitting the archive without a line of change — which is
 * why the rule is written now rather than left as "delete everything".
 *
 * At plan 4 one sentence gets better: a piece an outfit uses can then be
 * deleted from its own screen, where FR-8.4's confirmation *names* those
 * outfits (`previewDeleteItem`'s `affectedOutfits`). This screen does not
 * offer that route today because `/items/[itemId]` does not exist yet, and a
 * sentence promising an affordance the screen does not have is the dead end
 * `tests/app/auth-navigation.test.tsx` exists to prevent.
 *
 * ## Unpaginated, deliberately and temporarily
 *
 * `listArchived` has no cursor, so an account with thousands of archived
 * pieces renders all of them. It is recorded in HARDENING rather than solved
 * here: the fix is `listItems`' cursor applied to `archived_at`, which is a
 * change to the read and not to this screen.
 */

const ARCHIVED_ENDPOINT = "/api/items/archived";
const ITEM_ENDPOINT = "/api/items";

/** "12 November 2026" — the day it left the wardrobe, in the user's own locale form. */
const DAY = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
});

type ArchiveState = "loading" | "ready" | "error";

type ArchivedPayload = { items?: ArchivedItem[] };

function pieces(count: number): string {
  return `${count} ${count === 1 ? "piece" : "pieces"}`;
}

/** "In no outfits" / "In 2 outfits" — plan 4's number, zero until then. */
function outfitsLabel(count: number): string {
  if (count === 0) return "In no outfits";
  return `In ${count} ${count === 1 ? "outfit" : "outfits"}`;
}

function Thumb({ item }: { item: ArchivedItem }) {
  const alt = altTextFor(item, {
    category: item.category,
    colour: item.colour,
  });
  return (
    <span className={styles.thumb}>
      {item.processing ? (
        <span
          className={styles.thumbBlank}
          role="img"
          aria-label={`${alt} — still processing`}
        >
          <span aria-hidden="true">…</span>
        </span>
      ) : item.thumbnailUrl === null ? (
        <span
          className={styles.thumbBlank}
          role="img"
          aria-label={`${alt} — no photograph`}
        >
          <span aria-hidden="true">·</span>
        </span>
      ) : (
        // `next/image` is deliberately not used — see `ItemTile` for the
        // argument (NFR-3.6).
        // eslint-disable-next-line @next/next/no-img-element
        <img
          className={styles.thumbPhoto}
          src={item.thumbnailUrl}
          alt={alt}
          width={34}
          height={44}
          loading="lazy"
          decoding="async"
        />
      )}
    </span>
  );
}

export function ArchivedPieces() {
  const [items, setItems] = useState<ArchivedItem[]>([]);
  const [state, setState] = useState<ArchiveState>("loading");
  const [attempt, setAttempt] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // React's development double-effect would otherwise fetch the archive
  // twice on every open — the same guard `useItems` and `CategoryBands` use.
  const loaded = useRef<number | null>(null);

  useEffect(() => {
    if (loaded.current === attempt) return;
    loaded.current = attempt;
    let live = true;
    setState("loading");
    void (async () => {
      try {
        const response = await fetch(ARCHIVED_ENDPOINT, {
          headers: { accept: "application/json" },
          // The route answers a signed-out request with 401, so the cookie
          // has to go with it.
          credentials: "same-origin",
        });
        if (!response.ok) {
          throw new Error(
            `GET ${ARCHIVED_ENDPOINT} answered ${response.status}`,
          );
        }
        const body = (await response.json()) as ArchivedPayload;
        if (!live) return;
        setItems(body.items ?? []);
        setState("ready");
      } catch {
        // Nothing of the failure reaches the screen: a status code is not
        // plain language (NFR-5.8). And "nothing is archived" is the wrong
        // thing to say when the request never arrived.
        if (live) setState("error");
      }
    })();
    return () => {
      live = false;
    };
  }, [attempt]);

  const restore = useCallback(async (item: ArchivedItem) => {
    setFailure(null);
    setBusy(true);
    try {
      const response = await fetch(`${ITEM_ENDPOINT}/${item.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ archived: false }),
      });
      if (!response.ok) {
        throw new Error(`PATCH answered ${response.status}`);
      }
      // It is in the wardrobe now, so it is not in the archive. The row is
      // dropped rather than the list refetched: one `PATCH` and one `GET`
      // for one tap is a round trip the answer does not need.
      setItems((before) => before.filter((other) => other.id !== item.id));
    } catch {
      // Kept on screen, deliberately: a row that vanished on a failed
      // request would read as a restore that worked.
      setFailure(
        `“${item.displayName}” could not be restored. It is still archived — try again.`,
      );
    } finally {
      setBusy(false);
    }
  }, []);

  const safe = items.filter((item) => item.outfitCount === 0);
  const held = items.filter((item) => item.outfitCount > 0);

  const deleteSafe = useCallback(async () => {
    setFailure(null);
    setBusy(true);
    const gone: string[] = [];
    const kept: string[] = [];
    // One at a time, in the order the screen listed them, so a failure
    // halfway leaves a state the user can read: these went, those did not.
    for (const item of safe) {
      try {
        const response = await fetch(`${ITEM_ENDPOINT}/${item.id}`, {
          method: "DELETE",
          credentials: "same-origin",
        });
        if (!response.ok) throw new Error(`DELETE answered ${response.status}`);
        gone.push(item.id);
      } catch {
        kept.push(item.displayName);
      }
    }
    setItems((before) => before.filter((item) => !gone.includes(item.id)));
    setConfirming(false);
    setBusy(false);
    if (kept.length > 0) {
      setFailure(
        `${pieces(kept.length)} could not be deleted and ${
          kept.length === 1 ? "is" : "are"
        } still archived: ${kept.join(", ")}.`,
      );
    }
  }, [safe]);

  if (state === "error") {
    return <LoadFailed onRetry={() => setAttempt((n) => n + 1)} />;
  }

  if (state === "loading") {
    return <p className={styles.quiet}>Opening your archive…</p>;
  }

  if (items.length === 0) {
    return (
      <div className={styles.empty}>
        <div className={styles.markEmpty} aria-hidden="true">
          ⌁
        </div>
        <h2>Nothing is archived</h2>
        {/*
          §2.5 — the consequence on the screen that causes it. Archiving is
          the honest answer to a full wardrobe precisely because nothing is
          deleted (NFR-7.3), and this is the screen where that has to be said.
        */}
        <p className={styles.quiet}>
          Archiving takes a piece out of your wardrobe — out of the grid, the
          filters and the count — and nothing is deleted: its photographs, its
          tags and its name all stay exactly as they are.
        </p>
      </div>
    );
  }

  return (
    <>
      <p className={styles.count}>
        {pieces(items.length)}, most recently archived first
      </p>

      {failure === null ? null : (
        <p className={styles.failure} role="status">
          {failure}
        </p>
      )}

      <ul className={styles.list}>
        {items.map((item) => (
          <li className={styles.row} data-archived="" key={item.id}>
            <Thumb item={item} />
            <span className={styles.body}>
              <span className={styles.name} data-row-name="">
                {item.displayName}
              </span>
              <span className={styles.meta}>
                <span data-archived-at="">
                  Archived {DAY.format(new Date(item.archivedAt))}
                </span>
                <span data-outfits="">{outfitsLabel(item.outfitCount)}</span>
              </span>
            </span>
            <button
              className={styles.rowAction}
              type="button"
              // The name says which piece: "Restore" four times over is four
              // identical controls to a screen reader (NFR-8.4).
              aria-label={`Restore ${item.displayName}`}
              disabled={busy}
              onClick={() => void restore(item)}
            >
              Restore
            </button>
          </li>
        ))}
      </ul>

      {confirming ? (
        <div
          className={styles.confirm}
          role="dialog"
          aria-modal="false"
          aria-label="Delete these pieces for good"
        >
          <h2>Delete {pieces(safe.length)} for good?</h2>
          {/* Counted, and named: §2.5 wants the real numbers from the account
              rather than "all your data". */}
          <ul className={styles.names}>
            {safe.map((item) => (
              <li key={item.id}>{item.displayName}</li>
            ))}
          </ul>
          <p className={styles.quiet}>
            {safe.length === 1 ? "Its" : "Their"} photographs go too, and the
            tags come off. This cannot be undone.
          </p>
          <p className={styles.quiet}>
            {/*
              FR-8.4's outfit consequence, before the deletion rather than
              after it. Said as a fact about these pieces — which is what the
              column it is read from makes checkable — rather than as a
              reassurance.
            */}
            {safe.length === 1
              ? "It is in no outfit, so no outfit changes."
              : "None of these is in an outfit, so no outfit changes."}
          </p>
          {held.length === 0 ? null : (
            <p className={styles.quiet}>
              {held.length === 1 ? "One piece stays" : `${held.length} pieces stay`}
              , because an outfit still uses{" "}
              {held.length === 1 ? "it" : "them"}:{" "}
              {held
                .map(
                  (item) =>
                    `${item.displayName} (${outfitsLabel(
                      item.outfitCount,
                    ).toLowerCase()})`,
                )
                .join(", ")}
              .
            </p>
          )}
          <div className={styles.actions}>
            <button
              className={styles.action}
              type="button"
              disabled={busy}
              onClick={() => void deleteSafe()}
            >
              Delete {safe.length} for good
            </button>
            <button
              className={`${styles.action} ${styles.ghost}`}
              type="button"
              disabled={busy}
              onClick={() => setConfirming(false)}
            >
              Keep them
            </button>
          </div>
        </div>
      ) : safe.length > 0 ? (
        <div className={styles.actions}>
          {/* §2.4's counted action: the control names the size of what it is
              about to do, and the number is the one the column justifies. */}
          <button
            className={`${styles.action} ${styles.ghost}`}
            type="button"
            disabled={busy}
            onClick={() => setConfirming(true)}
          >
            Delete the {safe.length} in no outfits
          </button>
        </div>
      ) : (
        <p className={styles.quiet}>
          Every piece here is in an outfit, so there is nothing to delete in one
          go. Archiving keeps them all without deleting anything.
        </p>
      )}
    </>
  );
}
