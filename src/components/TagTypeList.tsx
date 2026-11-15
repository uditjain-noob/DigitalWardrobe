"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import type { TagType } from "../features/vocabulary/types";

import styles from "./vocabulary.module.css";

/**
 * The vocabulary's dimensions as a list, in the user's own display order,
 * with the two controls that change that order (FR-5.3, FR-5.15, FR-5.4).
 *
 * **Why this is a client component and the screen around it is not.**
 * Reordering is the one thing on the Your-tags screen that writes, and
 * `reorderTagTypes` takes the account's *whole* list — hidden dimensions
 * included, because they come back when unhidden and would otherwise carry
 * stale positions. So the control needs the full list in hand, which is
 * exactly what this component is handed.
 *
 * **Up and down, not drag.** A drag handle is the obvious phone gesture and
 * the wrong first version: it needs pointer capture, an auto-scroll near the
 * edges, and a live preview of the gap, and it has no keyboard story at all.
 * Two buttons are reachable by thumb, by keyboard and by a screen reader, and
 * they produce exactly the same `orderedIds` a drag would. Recorded in
 * HARDENING rather than built.
 *
 * **A move swaps with the nearest neighbour in the same group.** The list is
 * drawn in two groups — in use, then hidden (FR-5.4) — and `reorderTagTypes`
 * writes `position` from the array index, so swapping two entries of the
 * array is precisely the reorder. Swapping across the groups would be a
 * button that visibly does nothing: the moved row would jump a hidden
 * dimension the reader cannot see.
 */
export function TagTypeList({
  types,
}: {
  /** Every dimension the account owns, hidden included, in display order. */
  types: Array<TagType & { tagCount: number }>;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const visible = types.filter((type) => !type.hidden);
  const hidden = types.filter((type) => type.hidden);

  async function move(id: string, direction: -1 | 1) {
    const from = types.findIndex((type) => type.id === id);
    if (from === -1) {
      return;
    }
    // The nearest row in the same group, which is the one the reader can see
    // this row trading places with.
    let to = from + direction;
    while (to >= 0 && to < types.length && types[to].hidden !== types[from].hidden) {
      to += direction;
    }
    if (to < 0 || to >= types.length) {
      return;
    }

    const orderedIds = types.map((type) => type.id);
    [orderedIds[from], orderedIds[to]] = [orderedIds[to], orderedIds[from]];

    setBusy(true);
    setError(null);
    const response = await fetch("/api/vocabulary/types/order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orderedIds }),
    }).catch(() => null);
    setBusy(false);

    if (response === null || !response.ok) {
      setError("That order did not save, and nothing was moved.");
      return;
    }
    router.refresh();
  }

  /** Whether this row has anywhere to go in `direction`, within its group. */
  function canMove(id: string, direction: -1 | 1): boolean {
    const group = types.filter(
      (type) => type.hidden === types.find((row) => row.id === id)?.hidden,
    );
    const at = group.findIndex((type) => type.id === id);
    return at + direction >= 0 && at + direction < group.length;
  }

  return (
    <>
      {error === null ? null : <p className={styles.error}>{error}</p>}
      <Group types={visible} move={move} canMove={canMove} busy={busy} />
      {hidden.length === 0 ? null : (
        <section className={styles.band}>
          <h2>Hidden</h2>
          {/*
            FR-5.4's promise, said where the consequence is (§2.5). The tag
            counts beside each one are the proof of it: a hidden dimension
            still holds everything it held.
          */}
          <p className={styles.quiet}>
            These do not appear when you tag or filter. Nothing was deleted —
            open one to bring it back.
          </p>
          <Group types={hidden} move={move} canMove={canMove} busy={busy} />
        </section>
      )}
    </>
  );
}

function Group({
  types,
  move,
  canMove,
  busy,
}: {
  types: Array<TagType & { tagCount: number }>;
  move: (id: string, direction: -1 | 1) => void;
  canMove: (id: string, direction: -1 | 1) => boolean;
  busy: boolean;
}) {
  return (
    <ul className={styles.list}>
      {types.map((type) => (
        <li key={type.id} className={styles.band}>
          <Link className={styles.row} href={`/vocabulary/${type.id}`}>
            <span className={styles.rowName}>{type.name}</span>
            <span className={styles.rowMeta}>{metaOf(type)}</span>
            {type.description === null ? null : (
              <span className={styles.rowMeta}>{type.description}</span>
            )}
          </Link>
          {/*
            The label a screen reader hears names the dimension; the label
            the eye reads does not, because the row above it already does and
            "Move Fabric up" twice over on every row is noise. Two buttons,
            each drawn at the 44px minimum (NFR-8.2).
          */}
          <div className={styles.segmented}>
            <button
              type="button"
              className={styles.button}
              aria-label={`Move ${type.name} up`}
              onClick={() => move(type.id, -1)}
              disabled={busy || !canMove(type.id, -1)}
            >
              Up
            </button>
            <button
              type="button"
              className={styles.button}
              aria-label={`Move ${type.name} down`}
              onClick={() => move(type.id, 1)}
              disabled={busy || !canMove(type.id, 1)}
            >
              Down
            </button>
          </div>
        </li>
      ))}
    </ul>
  );
}

/**
 * What FR-5.15 asks for, in the order a reader wants it: how much is in it,
 * whose it is, then the rule that changes what tagging feels like.
 */
function metaOf(type: TagType & { tagCount: number }): string {
  return [
    `${type.tagCount} ${type.tagCount === 1 ? "tag" : "tags"}`,
    type.builtin ? "built in" : "yours",
    type.multiValue ? "several values" : "one value",
  ].join(" · ");
}
