"use client";

import { useId, useState } from "react";

import { landingDimension } from "../features/vocabulary/dimensions";
import type { Tag, TagType } from "../features/vocabulary/types";

import styles from "./item.module.css";

/**
 * **Adding a tag** — autocomplete over the vocabulary the user already has,
 * with each candidate's description and how many pieces carry it (FR-5.10,
 * FR-5.11).
 *
 * ## The descriptions and the counts are the screen
 *
 * A plain filtered list of names is how one idea fragments into *linen*,
 * *Linen* and *linen-ish*: by the time the list is long enough to need
 * typing, the names alone no longer say which one the user meant. So every
 * row carries the user's own words for the tag (FR-5.6) and the number of
 * pieces already carrying it — "loose weave, creases easily · 11 pieces" —
 * which is the whole reason FR-5.11 exists. The description is searched as
 * well as shown, which is the half that makes a tag like "work-ok" findable
 * at all (FR-6.3's reasoning applied to the user rather than to a model).
 *
 * ## Creation sits last, and is labelled
 *
 * FR-5.10 lets the user invent a tag without leaving the screen, and the
 * order is the safeguard: an existing tag is what the eye reaches first, and
 * the create row is marked "New tag" so inventing a word is a deliberate act
 * rather than what happens when the list is short. An exact name match offers
 * no creation at all — there is nothing to invent.
 *
 * ## The vocabulary arrives as a prop
 *
 * Exactly as the filter sheet's does, and for the same two reasons. The
 * screen needs names, descriptions, counts and grouping, which no existing
 * route answers with; and CLAUDE.md allows one way to read the vocabulary —
 * `listTags`/`listTagTypes` from a server component — so a `GET` invented
 * here would be a second reader to keep in step. `POST
 * /api/vocabulary/tags` (Task 13) is the only call this component makes.
 *
 * ## Why this is a panel and not a second overlay
 *
 * The filter sheet is the app's one full-height overlay and it has no focus
 * trap, no Escape key and no scroll lock yet (HARDENING H33). A second copy
 * of that gap, on the screen where the user is typing, would double it; this
 * draws in the flow, under the dimension it is adding to, so the tags already
 * on the piece stay visible while the user picks.
 */

/** A candidate, as `listTags` returns it. */
export type PickerTag = Tag & { itemCount: number };

export type TagPickerProps = {
  /** The account's tags with descriptions and counts (`listTags`). */
  tags: readonly PickerTag[];
  /** The account's dimensions in display order (`listTagTypes`). */
  types: TagType[];
  /**
   * The dimension this picker is adding into. Absent is FR-5.10's free-form
   * add, whose creations land in the landing dimension — General in the
   * shipped vocabulary.
   */
  tagTypeId?: string;
  /**
   * The user chose a tag, existing or just created. The caller decides what
   * putting it on the piece means, because only the caller knows whether
   * that is an add or a replace (FR-5.7).
   */
  onPick: (tag: Tag) => void;
  onClose: () => void;
};

function pieces(count: number): string {
  return `${count} ${count === 1 ? "piece" : "pieces"}`;
}

function matches(tag: PickerTag, query: string): boolean {
  if (query === "") return true;
  const needle = query.toLowerCase();
  return (
    tag.name.toLowerCase().includes(needle) ||
    (tag.description ?? "").toLowerCase().includes(needle)
  );
}

export function TagPicker({
  tags,
  types,
  tagTypeId,
  onPick,
  onClose,
}: TagPickerProps) {
  const searchId = useId();
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /*
   * Where a created tag goes. Inside a dimension it is that dimension — the
   * user tapped "+ Add" under Fabric, and a tag that landed anywhere else
   * would be an add they then could not see. Otherwise it is the landing
   * dimension, which is `landingDimension`'s decision and not a second copy
   * of it made here.
   */
  const destination =
    tagTypeId === undefined
      ? landingDimension(types)
      : types.find((type) => type.id === tagTypeId);

  const inScope =
    tagTypeId === undefined
      ? tags
      : tags.filter((tag) => tag.tagTypeId === tagTypeId);

  const typed = query.trim();
  const found = inScope.filter((tag) => matches(tag, typed));
  const exact = inScope.some(
    (tag) => tag.name.toLowerCase() === typed.toLowerCase(),
  );
  const canCreate = typed !== "" && !exact && destination !== undefined;

  async function create(): Promise<void> {
    if (destination === undefined) return;
    setBusy(true);
    setError(null);
    const response = await fetch("/api/vocabulary/tags", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tagTypeId: destination.id, name: typed }),
    }).catch(() => null);
    setBusy(false);

    if (response === null || !response.ok) {
      const body: unknown =
        response === null ? null : await response.json().catch(() => null);
      const message =
        typeof body === "object" && body !== null && "message" in body
          ? (body as { message?: unknown }).message
          : null;
      setError(
        typeof message === "string"
          ? message
          : "That tag was not created, and nothing was changed.",
      );
      return;
    }

    // One tap does both halves (FR-5.10): the tag now exists, and it goes
    // straight onto the piece rather than leaving the user to find what they
    // just created in the list again.
    const tag = (await response.json()) as Tag;
    onPick(tag);
  }

  return (
    <div className={styles.picker}>
      <div className={styles.field}>
        <label className={styles.label} htmlFor={searchId}>
          Find or add a tag
        </label>
        <input
          id={searchId}
          className={styles.input}
          value={query}
          autoComplete="off"
          placeholder="linen"
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>

      {error === null ? null : <p className={styles.error}>{error}</p>}

      <ul className={styles.options} role="listbox" aria-label="Tags">
        {found.map((tag) => (
          <li key={tag.id}>
            <button
              type="button"
              role="option"
              aria-selected="false"
              className={styles.option}
              aria-label={`${tag.name}, ${pieces(tag.itemCount)}`}
              disabled={busy}
              onClick={() => onPick(tag)}
            >
              <span className={styles.optionName}>{tag.name}</span>
              {tag.description === null ||
              tag.description.trim() === "" ? null : (
                <span className={styles.optionDescription}>
                  {tag.description}
                </span>
              )}
              <span className={styles.optionMeta}>
                {pieces(tag.itemCount)}
              </span>
            </button>
          </li>
        ))}

        {canCreate ? (
          <li>
            <button
              type="button"
              role="option"
              aria-selected="false"
              className={`${styles.option} ${styles.optionNew}`}
              aria-label={`New tag ${typed}, lands in ${destination.name}`}
              disabled={busy}
              onClick={create}
            >
              <span className={styles.optionName}>{`New tag “${typed}”`}</span>
              {/*
                FR-5.10: an inline tag with no dimension chosen lands in
                General, and the row says so *before* it is used — a default
                discovered afterwards is a default the user has to undo.
              */}
              <span className={styles.optionMeta}>
                {`Lands in ${destination.name}`}
              </span>
            </button>
          </li>
        ) : null}
      </ul>

      {found.length === 0 && !canCreate ? (
        <p className={styles.quiet}>
          {typed === ""
            ? "Nothing in here yet. Type a word to add the first one."
            : "Nothing matches, and that word is already a tag here."}
        </p>
      ) : null}

      <button type="button" className={styles.button} onClick={onClose}>
        Done
      </button>
    </div>
  );
}
