"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";

import type { Tag } from "../features/vocabulary/types";

import styles from "./vocabulary.module.css";

/**
 * One tag: its name, the description in the user's own words, the dimension
 * it lives in, and deleting it (FR-5.5, FR-5.6, FR-5.11, FR-5.12).
 *
 * Not in the plan's file list, and added because the screen table is above
 * the plan in CLAUDE.md's precedence order: "One tag — rename, describe,
 * move, suggested merge" is a designed screen, and three of those four verbs
 * are this form. Creating a tag uses the same one — the fields are identical,
 * and FR-5.5's "the shipped vocabularies are extendable" needs a way in from
 * the dimension's own screen.
 *
 * **Every edit here is one statement across the whole wardrobe** (FR-5.12),
 * which is a property of `updateTag` rather than of this form: `item_tags`
 * holds the tag's id, so renaming or moving it reaches every piece at once
 * and this screen does not have to say "this will update 11 pieces" — the
 * pieces keep the tag they already had. Deleting is the one that costs
 * something, so that is the one with a number on it.
 */

export type TagCost = { itemsAffected: number };

export function TagForm({
  tag,
  tagTypeId,
  types,
  cost,
}: {
  /** The tag being edited. Absent means this is a new one. */
  tag?: Tag;
  /** The dimension a new tag lands in. */
  tagTypeId?: string;
  /** Every dimension the account owns, hidden ones included, for the move. */
  types: Array<{ id: string; name: string }>;
  /** How many pieces lose this tag if it is deleted. */
  cost?: TagCost;
}) {
  const router = useRouter();
  const nameId = useId();
  const descriptionId = useId();
  const typeId = useId();

  const [name, setName] = useState(tag?.name ?? "");
  const [description, setDescription] = useState(tag?.description ?? "");
  const [chosenType, setChosenType] = useState(
    tag?.tagTypeId ?? tagTypeId ?? types[0]?.id ?? "",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  async function send(
    url: string,
    method: "POST" | "PATCH" | "DELETE",
    body?: unknown,
  ): Promise<Response | null> {
    setBusy(true);
    setError(null);
    const response = await fetch(url, {
      method,
      ...(body === undefined
        ? {}
        : {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }),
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
          : "That change did not save, and nothing was altered.",
      );
      return null;
    }
    return response;
  }

  async function save() {
    if (tag === undefined) {
      const response = await send("/api/vocabulary/tags", "POST", {
        tagTypeId: chosenType,
        name,
        description,
      });
      if (response === null) {
        return;
      }
      setName("");
      setDescription("");
      router.refresh();
      return;
    }

    const response = await send(`/api/vocabulary/tags/${tag.id}`, "PATCH", {
      name,
      // `null` clears it, `undefined` would leave it — `updateTag` reads the
      // difference, so an emptied box has to arrive as null rather than "".
      description: description.trim() === "" ? null : description,
      tagTypeId: chosenType,
    });
    if (response !== null) {
      router.refresh();
    }
  }

  async function remove() {
    if (tag === undefined) {
      return;
    }
    const response = await send(
      `/api/vocabulary/tags/${tag.id}`,
      "DELETE",
    );
    if (response !== null) {
      router.push(`/vocabulary/${tag.tagTypeId}`);
      router.refresh();
    }
  }

  return (
    <div className={styles.band}>
      <section className={styles.panel}>
        {tag === undefined ? <h2>Add a tag</h2> : null}

        <div className={styles.field}>
          <label className={styles.label} htmlFor={nameId}>
            Tag name
          </label>
          <input
            id={nameId}
            className={styles.input}
            value={name}
            placeholder="linen"
            onChange={(event) => setName(event.target.value)}
          />
        </div>

        <div className={styles.field}>
          <label className={styles.label} htmlFor={descriptionId}>
            What it means, in your words
          </label>
          <textarea
            id={descriptionId}
            className={styles.textarea}
            value={description}
            placeholder="Loose weave, creases easily"
            onChange={(event) => setDescription(event.target.value)}
          />
          {/*
            FR-5.6 and FR-6.3 in one sentence: the description is both the
            reminder to the user and the only thing that makes a tag like
            "work-ok" mean anything to autofill.
          */}
          <p className={styles.quiet}>
            This is what reminds you later, and what autofill reads to know
            what the tag means.
          </p>
        </div>

        <div className={styles.field}>
          <label className={styles.label} htmlFor={typeId}>
            Dimension
          </label>
          <select
            id={typeId}
            className={styles.select}
            value={chosenType}
            onChange={(event) => setChosenType(event.target.value)}
          >
            {types.map((type) => (
              <option key={type.id} value={type.id}>
                {type.name}
              </option>
            ))}
          </select>
          {tag === undefined ? null : (
            <p className={styles.quiet}>
              Moving it takes it with every piece that carries it. Nothing is
              retagged by hand.
            </p>
          )}
        </div>

        {error === null ? null : <p className={styles.error}>{error}</p>}

        <button
          type="button"
          className={`${styles.button} ${styles.primary}`}
          onClick={save}
          disabled={busy || name.trim() === "" || chosenType === ""}
        >
          {tag === undefined ? "Add this tag" : "Save this tag"}
        </button>
      </section>

      {tag === undefined ? null : (
        <section className={styles.panel}>
          <h2>Deleting it</h2>
          {confirming ? (
            <button
              type="button"
              className={styles.button}
              onClick={remove}
              disabled={busy}
            >
              Yes, delete this tag
            </button>
          ) : (
            <button
              type="button"
              className={styles.button}
              onClick={() => setConfirming(true)}
              disabled={busy}
            >
              Delete this tag
            </button>
          )}
          <p className={styles.quiet}>
            {cost === undefined
              ? "The pieces carrying it keep everything else."
              : `Removes it from ${cost.itemsAffected} ${
                  cost.itemsAffected === 1 ? "piece" : "pieces"
                }, and keeps the pieces. This cannot be undone.`}
          </p>
        </section>
      )}
    </div>
  );
}
