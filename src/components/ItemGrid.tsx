"use client";

import { useItems } from "../hooks/useItems";

import { EmptyWardrobe } from "./EmptyWardrobe";
import { ItemTile } from "./ItemTile";
import { LoadFailed } from "./LoadFailed";
import styles from "./wardrobe.module.css";

/** "1,000 pieces", not "1000 pieces". */
const COUNT = new Intl.NumberFormat("en-GB");

/**
 * FR-7.7's count. The wardrobe's size, not the page's — plan 2 makes this
 * the *matching* count once filters exist, which is the same sentence with a
 * different number.
 */
export function countLine(total: number): string {
  return `${COUNT.format(total)} ${total === 1 ? "piece" : "pieces"}, newest first`;
}

/**
 * The wardrobe, as a grid of pieces (FR-7.1).
 *
 * Four states, all of them designed: loading, the grid, the empty wardrobe
 * and a load failure. The empty one is not a blank and the failed one is not
 * a stack trace — see `EmptyWardrobe` and `LoadFailed`.
 */
export function ItemGrid() {
  const { items, total, loadMore, hasMore, state, retry } = useItems();

  // A first load that failed has nothing to show behind the message.
  if (items.length === 0) {
    if (state === "error") return <LoadFailed onRetry={retry} />;
    if (state === "loading") {
      return <p className={styles.quiet}>Opening your wardrobe…</p>;
    }
    return <EmptyWardrobe />;
  }

  const remaining = Math.max(total - items.length, 0);

  return (
    <>
      <p className={styles.count}>{countLine(total)}</p>
      <ul className={styles.grid}>
        {items.map((item) => (
          <ItemTile key={item.id} item={item} />
        ))}
      </ul>
      {/*
        A failure *after* the first page keeps what was already loaded on
        screen — throwing away forty tiles because the forty-first page did
        not arrive would be the app losing the user's place over a dropped
        connection.
      */}
      {state === "error" ? <LoadFailed onRetry={retry} /> : null}
      {hasMore && state !== "error" ? (
        <div className={styles.actions}>
          <button
            className={`${styles.action} ${styles.ghost}`}
            type="button"
            onClick={loadMore}
            disabled={state === "loading"}
          >
            {/* A counted action, per the design system: the control says the
                size of what it is about to do. */}
            {state === "loading"
              ? "Fetching…"
              : `Show ${COUNT.format(remaining)} more`}
          </button>
        </div>
      ) : null}
    </>
  );
}
