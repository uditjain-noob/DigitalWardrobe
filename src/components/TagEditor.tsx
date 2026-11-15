"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";

import { derivedName } from "../features/items/name";
import type { TagOnItem } from "../features/items/tagging";
import type { Tag, TagType } from "../features/vocabulary/types";

import { HitArea } from "./HitArea";
import { TagPicker, type PickerTag } from "./TagPicker";
import styles from "./item.module.css";

/**
 * **Editing a piece** — its name, and its tags grouped by dimension with each
 * dimension's rule stated (FR-5.13, FR-8.1, FR-2.5, FR-5.14).
 *
 * ## The one-value question is the screen's safety model
 *
 * `addItemTag` refuses a second value in a one-value dimension with
 * `'needs_replace'` rather than swapping quietly, and this screen is the other
 * half of that decision: picking a second Category **asks first, naming what
 * goes**, and writes nothing until the user says so (FR-5.7, FR-6.6,
 * NFR-5.8). A screen that posted and then reported "that replaced your
 * Category" would have already removed something the user set.
 *
 * The awkward state is honoured rather than assumed away. Task 2 lets a
 * dimension be narrowed from several values to one *without* culling the pairs
 * that already exist — deleting somebody's tags because they changed a
 * setting is data loss nobody asked for — so a one-value dimension can
 * legitimately already hold two tags on a piece. `listItemTags` returns both,
 * this screen draws both and says what is outstanding, and every add into
 * that dimension goes through the question until it is settled.
 *
 * ## Removing a tag here is not deleting the tag
 *
 * Two different verbs one letter apart in intent and a wardrobe apart in
 * consequence: `removeItemTag` takes the tag off this piece,
 * `deleteTag` takes it off every piece the account owns. The screen says
 * which one it is doing (§2.5: say the consequence on the screen that causes
 * it) and the route it calls is the item-scoped one.
 *
 * ## The name field's placeholder is derived, and stays derived
 *
 * FR-2.5: a piece with no name of its own is shown under one built from its
 * Category and Colour tags. The field is **empty** and the derived name is
 * its placeholder, so "no name of my own" stays expressible — pre-filling the
 * field would freeze the derivation as a literal the first time the user
 * saved anything. It re-derives as tags change, which is why `derivedName`
 * is called here rather than handed over as a string: the placeholder has to
 * agree with the tags visible above it.
 *
 * `kindTypeId` and `qualifierTypeId` arrive as props because *which*
 * dimension is the kind and which the qualifier is one decision made in one
 * place (`src/features/vocabulary/dimensions.ts`), on the server, from the
 * declarations the user controls. A second copy of that rule here is how the
 * tile and the editor come to call the same piece two different things.
 */

export type TagEditorProps = {
  item: {
    id: string;
    /** The name the user typed, or `null` — never the derived one. */
    name: string | null;
    /** ISO-8601. The last resort for a piece carrying no tags at all. */
    createdAt: string;
  };
  /** `listTagTypes` — display order, hidden dimensions already dropped. */
  types: TagType[];
  /** `listItemTags` — keyed by dimension id, empty dimensions included. */
  tags: Record<string, TagOnItem[]>;
  /** `listTags` — the whole vocabulary, for the picker. */
  vocabulary: readonly PickerTag[];
  /** `kindDimension`'s pick — Category in the shipped vocabulary. */
  kindTypeId?: string | null;
  /** `qualifierDimension`'s pick — Colour. */
  qualifierTypeId?: string | null;
};

/** What the user is being asked about before anything is written. */
type Replacement = {
  type: TagType;
  /** The value they just picked. */
  arriving: Tag;
  /** What this piece holds in that dimension today, and would lose. */
  leaving: TagOnItem[];
};

function and(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function TagEditor({
  item,
  types,
  tags,
  vocabulary,
  kindTypeId,
  qualifierTypeId,
}: TagEditorProps) {
  const router = useRouter();
  const nameId = useId();

  const [onPiece, setOnPiece] = useState(tags);
  const [name, setName] = useState(item.name ?? "");
  /** Which dimension's picker is open; `null` for the free-form one. */
  const [picking, setPicking] = useState<string | null | undefined>(undefined);
  const [asking, setAsking] = useState<Replacement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dimensions = types.filter((type) => type.appliesToItems);

  const placeholder = derivedName({
    category:
      typeof kindTypeId === "string"
        ? (onPiece[kindTypeId] ?? [])[0]?.name ?? null
        : null,
    colours:
      typeof qualifierTypeId === "string"
        ? (onPiece[qualifierTypeId] ?? []).map((tag) => tag.name)
        : null,
    createdAt: new Date(item.createdAt),
  });

  async function send(
    url: string,
    method: "POST" | "PUT" | "PATCH" | "DELETE",
    body?: unknown,
  ): Promise<boolean> {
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
      const payload: unknown =
        response === null ? null : await response.json().catch(() => null);
      const message =
        typeof payload === "object" && payload !== null && "message" in payload
          ? (payload as { message?: unknown }).message
          : null;
      setError(
        typeof message === "string"
          ? message
          : "That change did not save, and nothing was altered.",
      );
      return false;
    }
    return true;
  }

  /** A `Tag` as it sits on this piece, once the user has put it there. */
  function asOnItem(tag: Tag, type: TagType): TagOnItem {
    return {
      id: tag.id,
      userId: tag.userId,
      tagTypeId: type.id,
      typeName: type.name,
      name: tag.name,
      description: tag.description,
      // Set by the user, because the user is the one who just tapped it.
      source: "user",
    };
  }

  async function add(tag: Tag, type: TagType): Promise<void> {
    if (
      await send(`/api/items/${item.id}/tags`, "POST", { tagId: tag.id })
    ) {
      setOnPiece((current) => ({
        ...current,
        [type.id]: [...(current[type.id] ?? []), asOnItem(tag, type)],
      }));
      setPicking(undefined);
      router.refresh();
    }
  }

  async function replace(asked: Replacement): Promise<void> {
    if (
      await send(`/api/items/${item.id}/tags`, "PUT", {
        tagTypeId: asked.type.id,
        tagId: asked.arriving.id,
      })
    ) {
      // `replaceItemTag` sets the dimension to *exactly* this tag, which is
      // also how the inherited two-value state is escaped.
      setOnPiece((current) => ({
        ...current,
        [asked.type.id]: [asOnItem(asked.arriving, asked.type)],
      }));
      setAsking(null);
      setPicking(undefined);
      router.refresh();
    }
  }

  async function remove(type: TagType, tagId: string): Promise<void> {
    if (await send(`/api/items/${item.id}/tags/${tagId}`, "DELETE")) {
      setOnPiece((current) => ({
        ...current,
        [type.id]: (current[type.id] ?? []).filter((tag) => tag.id !== tagId),
      }));
      router.refresh();
    }
  }

  async function saveName(): Promise<void> {
    if (await send(`/api/items/${item.id}`, "PATCH", { name })) {
      router.refresh();
    }
  }

  /**
   * The user picked a tag. Whether that is an add or a question is decided
   * from **the piece**, not from the input: a one-value dimension already
   * holding something else is the only case that asks, and re-picking the tag
   * that is already there adds nothing and asks nothing.
   */
  function picked(tag: Tag, scope?: TagType): void {
    const type =
      scope ?? dimensions.find((candidate) => candidate.id === tag.tagTypeId);
    if (type === undefined) {
      setError(
        "That tag belongs to a dimension this piece cannot carry. Open it from your vocabulary to move it.",
      );
      return;
    }

    const held = onPiece[type.id] ?? [];
    const others = held.filter((existing) => existing.id !== tag.id);
    if (!type.multiValue && others.length > 0) {
      setPicking(undefined);
      setAsking({ type, arriving: tag, leaving: others });
      return;
    }
    void add(tag, type);
  }

  return (
    <div className={styles.band}>
      <section className={styles.panel}>
        <div className={styles.field}>
          <label className={styles.label} htmlFor={nameId}>
            Name
          </label>
          <input
            id={nameId}
            className={styles.input}
            value={name}
            placeholder={placeholder}
            onChange={(event) => setName(event.target.value)}
          />
          {/*
            FR-2.5, said rather than left to be inferred from an empty box
            that shows a name anyway.
          */}
          <p className={styles.quiet}>
            Leave it empty and the piece is named from its own tags.
          </p>
        </div>
        <button
          type="button"
          className={`${styles.button} ${styles.primary}`}
          disabled={busy}
          onClick={saveName}
        >
          Save the name
        </button>
      </section>

      {error === null ? null : <p className={styles.error}>{error}</p>}

      {asking === null ? null : (
        <section className={styles.panel}>
          <h2>{`${asking.type.name} holds one value`}</h2>
          {/*
            §2.5: count what is at stake, and name it. "This will replace the
            existing value" is the sentence this exists instead of.
          */}
          <p>
            {`Putting ${asking.arriving.name} here takes ${and(
              asking.leaving.map((tag) => tag.name),
            )} off this piece.`}
          </p>
          <div className={styles.actions}>
            <button
              type="button"
              className={`${styles.button} ${styles.primary}`}
              disabled={busy}
              onClick={() => void replace(asking)}
            >
              {`Replace ${and(asking.leaving.map((tag) => tag.name))}`}
            </button>
            <button
              type="button"
              className={styles.button}
              disabled={busy}
              onClick={() => setAsking(null)}
            >
              {`Keep ${and(asking.leaving.map((tag) => tag.name))}`}
            </button>
          </div>
        </section>
      )}

      {/*
        FR-5.13, and §2.5's rule about saying the consequence where it is
        caused: this is the one sentence that separates taking a tag off a
        piece from deleting it out of the vocabulary.
      */}
      <p className={styles.quiet}>
        Removing a tag takes it only from this piece. It stays in your
        vocabulary, on every other piece carrying it.
      </p>

      {dimensions.map((type) => {
        const held = onPiece[type.id] ?? [];
        return (
          <section className={styles.group} data-group={type.id} key={type.id}>
            {/*
              The dimension and its rule in one text node (FR-5.7): a heading
              split across two spans has no element whose text reads the whole
              sentence, which is both how a screen reader announces it and how
              a test has to find it.
            */}
            <h3 className={styles.groupName}>
              {`${type.name} · ${
                type.multiValue ? "several allowed" : "one only"
              }`}
            </h3>

            {!type.multiValue && held.length > 1 ? (
              <p className={styles.quiet}>
                {`${type.name} holds one value, and this piece has two. Remove one, or replace both from here.`}
              </p>
            ) : null}

            <ul className={styles.chips}>
              {held.map((tag) => (
                <li
                  key={tag.id}
                  className={`${styles.chip}${
                    tag.source === "auto" ? ` ${styles.auto}` : ""
                  }`}
                  /*
                    FR-5.14. The dashed border says it to the eye (§2.4) and
                    this says it to a screen reader, which announces no
                    border at all.
                  */
                  aria-label={
                    tag.source === "auto" ? `${tag.name}, autofilled` : tag.name
                  }
                >
                  <span className={styles.chipLabel}>{tag.name}</span>
                  <HitArea
                    as="button"
                    type="button"
                    className={styles.remove}
                    aria-label={`Remove ${tag.name} from this piece`}
                    disabled={busy}
                    onClick={() => void remove(type, tag.id)}
                  >
                    <span aria-hidden="true">×</span>
                  </HitArea>
                </li>
              ))}
            </ul>

            <button
              type="button"
              className={styles.add}
              aria-label={`Add a ${type.name} tag`}
              disabled={busy}
              onClick={() =>
                setPicking((current) =>
                  current === type.id ? undefined : type.id,
                )
              }
            >
              + Add
            </button>

            {picking === type.id ? (
              <TagPicker
                tags={vocabulary}
                types={types}
                tagTypeId={type.id}
                onPick={(tag) => picked(tag, type)}
                onClose={() => setPicking(undefined)}
              />
            ) : null}
          </section>
        );
      })}

      <section className={styles.band}>
        <button
          type="button"
          className={styles.add}
          aria-label="Add a tag without choosing a dimension"
          disabled={busy}
          onClick={() =>
            setPicking((current) => (current === null ? undefined : null))
          }
        >
          + Add a tag of any kind
        </button>
        {picking === null ? (
          <TagPicker
            tags={vocabulary}
            types={types}
            onPick={(tag) => picked(tag)}
            onClose={() => setPicking(undefined)}
          />
        ) : null}
      </section>
    </div>
  );
}
