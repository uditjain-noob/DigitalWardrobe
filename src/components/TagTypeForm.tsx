"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";

import {
  DEFAULT_TAG_TYPE_RULES,
  type TagType,
  type TagTypeRules,
} from "../features/vocabulary/types";

import styles from "./vocabulary.module.css";

/**
 * A dimension: its name, its words for itself, its five rules, and the two
 * ways to stop using it (FR-5.3, FR-5.4, FR-5.7–FR-5.9).
 *
 * One component for creating and for editing, because the two differ only in
 * where the form posts and in whether there is anything yet to hide or
 * delete. A second component would be the same four rules written twice, and
 * rules that disagree between the creating screen and the editing screen are
 * the kind of difference nobody notices until a type behaves unlike the way
 * it was set up.
 *
 * **Four switches and one segmented control, not five switches.** FR-5.7's
 * rule is "one value or several" — two named states, which §2.4 draws as a
 * segmented switch and which ARIA calls a radio group. The other four
 * (applies to pieces, applies to outfits, autofill may suggest, autofill may
 * invent) genuinely are on or off, and are ARIA switches. A switch labelled
 * "multi value" would be asking the reader to work out what its off state
 * means.
 *
 * **Defaults, and why each one is what it is:**
 *
 * | rule | default | reason |
 * |---|---|---|
 * | several values | on | a dimension somebody invents for themselves is more often Season or Fit than Category, and a one-value default makes the app refuse the second tag they add |
 * | applies to pieces | on | it is the surface they are standing on when they create one |
 * | applies to outfits | off | FR-5.8 exists to keep a garment dimension out of outfit tagging; opt in |
 * | autofill may suggest | on | FR-5.9's caution is about inventing vocabulary, not about proposing values the user already defined |
 * | autofill may invent | **off** | FR-6.5. Without it, autofill into a free-form dimension sprawls the vocabulary the user is trying to keep tidy — and it would do it quietly |
 *
 * The table itself is `DEFAULT_TAG_TYPE_RULES`, in the feature module, shared
 * with `POST /api/vocabulary/types` — the filter sheet's quick create may
 * send a name alone, and two copies of these defaults is how a dimension
 * created there comes to behave unlike one created here.
 */

/** What `previewDeleteTagType` returns — FR-5.3's confirmation, counted. */
export type TagTypeCost = { tagsRemoved: number; itemsAffected: number };

export function TagTypeForm({
  type,
  cost,
}: {
  /** The type being edited. Absent means this is a new one. */
  type?: TagType;
  /** What deleting it would remove. Absent while there is nothing to delete. */
  cost?: TagTypeCost;
}) {
  const router = useRouter();
  const nameId = useId();
  const descriptionId = useId();

  const [name, setName] = useState(type?.name ?? "");
  const [description, setDescription] = useState(type?.description ?? "");
  const [rules, setRules] = useState<TagTypeRules>(
    type === undefined
      ? DEFAULT_TAG_TYPE_RULES
      : {
          multiValue: type.multiValue,
          appliesToItems: type.appliesToItems,
          appliesToOutfits: type.appliesToOutfits,
          autofillSuggest: type.autofillSuggest,
          autofillInvent: type.autofillInvent,
        },
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  function setRule(key: keyof TagTypeRules, value: boolean) {
    setRules((current) => ({ ...current, [key]: value }));
  }

  /**
   * Reads the route's own sentence where it has one. Every refusal these
   * routes produce is either a 404 that must not be elaborated on or a 409
   * that carries a message written for the user (`name_taken`, `builtin`, a
   * cap) — so the fallback is a plain statement rather than an apology
   * (§2.5).
   */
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

    if (response === null || !response.ok) {
      const said = response === null ? null : await readMessage(response);
      setBusy(false);
      setError(said ?? "That change did not save, and nothing was altered.");
      return null;
    }
    setBusy(false);
    return response;
  }

  async function save() {
    const body = { name, description, ...rules };
    const response =
      type === undefined
        ? await send("/api/vocabulary/types", "POST", body)
        : await send(
            `/api/vocabulary/types/${type.id}`,
            "PATCH",
            body,
          );
    if (response === null) {
      return;
    }
    if (type === undefined) {
      const created = (await response.json()) as TagType;
      router.push(`/vocabulary/${created.id}`);
    }
    router.refresh();
  }

  async function setHidden(hidden: boolean) {
    if (type === undefined) {
      return;
    }
    const response = await send(
      `/api/vocabulary/types/${type.id}`,
      "PATCH",
      { hidden },
    );
    if (response !== null) {
      router.refresh();
    }
  }

  async function remove() {
    if (type === undefined) {
      return;
    }
    const response = await send(
      `/api/vocabulary/types/${type.id}`,
      "DELETE",
    );
    if (response !== null) {
      router.push("/vocabulary");
      router.refresh();
    }
  }

  return (
    <div className={styles.band}>
      <section className={styles.panel}>
        {type === undefined ? (
          <h2>A dimension of your own</h2>
        ) : (
          <p className={styles.tag}>{type.builtin ? "Built in" : "Yours"}</p>
        )}

        <div className={styles.field}>
          <label className={styles.label} htmlFor={nameId}>
            Name
          </label>
          <input
            id={nameId}
            className={styles.input}
            value={name}
            placeholder="Season"
            onChange={(event) => setName(event.target.value)}
          />
        </div>

        <div className={styles.field}>
          <label className={styles.label} htmlFor={descriptionId}>
            What this dimension is for
          </label>
          <textarea
            id={descriptionId}
            className={styles.textarea}
            value={description}
            placeholder="When in the year I would wear it"
            onChange={(event) => setDescription(event.target.value)}
          />
        </div>

        {/* FR-5.7, as two named states rather than an on and an off. */}
        <div className={styles.field}>
          <span className={styles.label} id={`${nameId}-values`}>
            How many values a piece may hold
          </span>
          <div
            className={styles.segmented}
            role="radiogroup"
            aria-labelledby={`${nameId}-values`}
          >
            <Segment
              checked={!rules.multiValue}
              label="One value"
              onSelect={() => setRule("multiValue", false)}
            />
            <Segment
              checked={rules.multiValue}
              label="Several values"
              onSelect={() => setRule("multiValue", true)}
            />
          </div>
          {/*
            Narrowing this is safe and the screen says so, because the obvious
            fear is the one thing it does not do: `updateTagType` changes no
            data, and a piece already carrying two values keeps both.
          */}
          <p className={styles.quiet}>
            Changing this leaves every piece exactly as it is. It decides what
            can be added next.
          </p>
        </div>

        <RuleSwitch
          label="Use this when tagging pieces"
          checked={rules.appliesToItems}
          onToggle={(value) => setRule("appliesToItems", value)}
        />
        <RuleSwitch
          label="Use this when tagging outfits"
          checked={rules.appliesToOutfits}
          onToggle={(value) => setRule("appliesToOutfits", value)}
        />
        <RuleSwitch
          label="Autofill may suggest values here"
          checked={rules.autofillSuggest}
          onToggle={(value) => setRule("autofillSuggest", value)}
        />
        <RuleSwitch
          label="Autofill may invent new tags here"
          checked={rules.autofillInvent}
          onToggle={(value) => setRule("autofillInvent", value)}
        />
        {/* FR-6.5, said on the control that would turn it on. */}
        <p className={styles.quiet}>
          Off by default, so autofill can only use tags you already have. That
          keeps the vocabulary yours.
        </p>

        {error === null ? null : <p className={styles.error}>{error}</p>}

        <button
          type="button"
          className={`${styles.button} ${styles.primary}`}
          onClick={save}
          disabled={busy || name.trim() === ""}
        >
          {type === undefined ? "Create this dimension" : "Save this dimension"}
        </button>
      </section>

      {type === undefined ? null : (
        <section className={styles.panel}>
          {/*
            Hiding first, and deliberately: "I don't use Pattern" is almost
            never "destroy my pattern tags" (FR-5.4), so the reversible answer
            is the one the eye reaches before the irreversible one.
          */}
          <h2>Stopping using it</h2>
          <button
            type="button"
            className={styles.button}
            onClick={() => setHidden(!type.hidden)}
            disabled={busy}
          >
            {type.hidden ? "Show this dimension again" : "Hide this dimension"}
          </button>
          <p className={styles.quiet}>
            {type.hidden
              ? "It is hidden, so it does not appear when you tag or filter. Nothing is deleted while it is hidden."
              : "It stops appearing when you tag or filter, and nothing is deleted — its tags and every piece carrying them stay exactly as they are."}
          </p>

          {type.builtin ? (
            <p className={styles.quiet}>
              This one came with the app, so it cannot be deleted. Hiding it
              does everything deleting would, without losing the tags.
            </p>
          ) : (
            <>
              {confirming ? (
                <button
                  type="button"
                  className={styles.button}
                  onClick={remove}
                  disabled={busy}
                >
                  Yes, delete this type
                </button>
              ) : (
                <button
                  type="button"
                  className={styles.button}
                  onClick={() => setConfirming(true)}
                  disabled={busy}
                >
                  Delete this type
                </button>
              )}
              {/*
                §2.4's counted action, and the only numbers on this screen
                that come from the account rather than from the design:
                `previewDeleteTagType` counts exactly the rows the delete
                removes.
              */}
              <p className={styles.quiet}>
                {cost === undefined
                  ? "Deleting a type removes its tags from every piece carrying them."
                  : `Removes ${cost.tagsRemoved} ${
                      cost.tagsRemoved === 1 ? "tag" : "tags"
                    } from ${cost.itemsAffected} ${
                      cost.itemsAffected === 1 ? "piece" : "pieces"
                    }, and keeps the pieces. This cannot be undone.`}
              </p>
            </>
          )}
        </section>
      )}
    </div>
  );
}

/** One rule, as ARIA's switch: a button whose `aria-checked` is its value. */
function RuleSwitch({
  label,
  checked,
  onToggle,
}: {
  label: string;
  checked: boolean;
  onToggle: (value: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      className={styles.switch}
      onClick={() => onToggle(!checked)}
    >
      <span>{label}</span>
      <span
        aria-hidden="true"
        className={`${styles.track} ${checked ? styles.trackOn : ""}`}
      >
        <span className={styles.knob} />
      </span>
    </button>
  );
}

/** One half of §2.4's segmented switch — a radio, to a screen reader. */
function Segment({
  label,
  checked,
  onSelect,
}: {
  label: string;
  checked: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      className={`${styles.segment} ${checked ? styles.segmentOn : ""}`}
      onClick={onSelect}
    >
      {label}
    </button>
  );
}

/**
 * The sentence a route wrote for the user, if it wrote one. A 404 carries no
 * body by design (it must not confirm an id exists), so this returns `null`
 * for it and the caller says something plain instead.
 */
async function readMessage(response: Response): Promise<string | null> {
  const body: unknown = await response.json().catch(() => null);
  if (typeof body === "object" && body !== null && "message" in body) {
    const message = (body as { message?: unknown }).message;
    return typeof message === "string" ? message : null;
  }
  return null;
}
