"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { SEARCH_PARAM } from "../features/query/filter-params";
import type { MatchedOn, SearchHit } from "../features/query/search";
import { altTextFor } from "../lib/alt-text";

import { LoadFailed } from "./LoadFailed";
import styles from "./rows.module.css";

/**
 * **Search, with the reason each row is here** (FR-7.8) — the UI design's
 * own addition to the screen: *"Search says why each row matched — a
 * description match otherwise looks like a bug."*
 *
 * ## Three sources, and only one of them is self-evident
 *
 * A piece found by its name explains itself. A piece found by a *tag* nearly
 * does. A piece found because the user's own description of one of its tags
 * mentions the word explains nothing at all: the name does not contain it,
 * no tag on it contains it, and the photograph certainly does not. So every
 * row carries its reason, and the description rows carry **the sentence that
 * matched** with the term marked in it — which is why `MatchedOn` gained the
 * description when this screen was built. Naming the tag alone says where to
 * look; the sentence says why.
 *
 * ## The term lives in the URL
 *
 * FR-7.12's argument is about filters, but it applies here for free and for
 * the same reasons: a search is reachable again by its link, the back button
 * undoes it, and the term travels into the wardrobe's own `q` unchanged (the
 * grid runs it through the same engine as one more condition). The box keeps
 * its own value as local state so typing is never a round trip, and the URL
 * is written with `replace` rather than `push` — one history entry per
 * keystroke would make the back button useless, which is the opposite of
 * what putting it in the URL is for.
 *
 * ## It is debounced, not throttled, and nothing is sanitised
 *
 * One request per settled term. `%`, `_` and `\` reach `searchItems` exactly
 * as typed — CLAUDE.md forbids sanitising user text and there is nothing to
 * sanitise: the engine escapes them as literals inside the `like`, so "50%"
 * finds the piece called "50% linen" rather than the whole wardrobe.
 *
 * A generation counter, not an abort: a response for a term the user has
 * moved on from is dropped rather than rendered, which is the same guarantee
 * `useItems` gives its list.
 */

const SEARCH_ENDPOINT = "/api/search";

/**
 * How long after the last keystroke the request goes out.
 *
 * Short enough to feel like search-as-you-type on a phone, long enough that
 * a six-letter word is one statement against Postgres rather than six.
 */
const DEBOUNCE_MS = 150;

/** How much of a long description is shown around the matched term. */
const SNIPPET_PADDING = 60;

type SearchState = "idle" | "loading" | "ready" | "error";

type SearchPayload = { hits?: SearchHit[] };

/** `linen` -> `/linen/gi`, with the user's own punctuation kept literal. */
function termPattern(term: string): RegExp {
  return new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
}

/**
 * `text` with every occurrence of `term` wrapped in a `<mark>`.
 *
 * Case-insensitively, because the engine matches case-insensitively — a
 * screen that only marked an exact-case hit would leave the user looking for
 * the word in "Linen shirt" after searching "linen".
 */
function marked(text: string, term: string): ReactNode {
  if (term === "") return text;
  const pattern = termPattern(term);
  const out: ReactNode[] = [];
  let at = 0;
  for (let hit = pattern.exec(text); hit !== null; hit = pattern.exec(text)) {
    if (hit.index > at) out.push(text.slice(at, hit.index));
    out.push(
      <mark className={styles.mark} key={`${hit.index}-${hit[0]}`}>
        {hit[0]}
      </mark>,
    );
    at = hit.index + hit[0].length;
    // A zero-length match cannot happen for a non-empty term, but an
    // unguarded `exec` loop on one spins forever.
    if (hit[0] === "") break;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

/**
 * A window of a long description around the first occurrence of the term.
 *
 * A description can be a paragraph, and a row is one or two lines. Clamping
 * it with CSS would hide the very word the row exists to show, so the
 * window is cut around the match and the ellipses say that it was.
 */
export function descriptionSnippet(description: string, term: string): string {
  if (description.length <= SNIPPET_PADDING * 2) return description;
  const at = description.toLowerCase().indexOf(term.toLowerCase());
  if (at === -1) return `${description.slice(0, SNIPPET_PADDING * 2)}…`;
  const from = Math.max(0, at - SNIPPET_PADDING);
  const to = Math.min(description.length, at + term.length + SNIPPET_PADDING);
  return `${from > 0 ? "…" : ""}${description.slice(from, to)}${
    to < description.length ? "…" : ""
  }`;
}

/**
 * The reason, in as few words as will carry it: `name`, `tagged linen`,
 * `description of breathable`.
 *
 * Terse and in the notation face because it is a label *about* the row rather
 * than part of it — the piece's own words are above it, and a sentence here
 * would compete with them on every row.
 */
function reasonOf(matchedOn: MatchedOn): string {
  switch (matchedOn.field) {
    case "name":
      return "name";
    case "tag":
      return `tagged ${matchedOn.tagName}`;
    case "description":
      return `description of ${matchedOn.tagName}`;
  }
}

function HitRow({ hit, term }: { hit: SearchHit; term: string }) {
  const alt = altTextFor(hit, { category: hit.category, colour: hit.colour });
  const matchedOn = hit.matchedOn;

  return (
    <li className={styles.row} data-hit="">
      <span className={styles.thumb}>
        {hit.processing ? (
          // FR-4.8 — no `thumb` rendition exists yet, and at 34x44 there is
          // no room for the grid tile's word.
          <span
            className={styles.thumbBlank}
            role="img"
            aria-label={`${alt} — still processing`}
          >
            <span aria-hidden="true">…</span>
          </span>
        ) : hit.thumbnailUrl === null ? (
          <span
            className={styles.thumbBlank}
            role="img"
            aria-label={`${alt} — no photograph`}
          >
            <span aria-hidden="true">·</span>
          </span>
        ) : (
          // `next/image` is deliberately not used — see `ItemTile` for the
          // argument (NFR-3.6: the bytes must not come back through the app
          // process, and the URL answers 302 to a short-lived credential).
          // eslint-disable-next-line @next/next/no-img-element
          <img
            className={styles.thumbPhoto}
            src={hit.thumbnailUrl}
            alt={alt}
            width={34}
            height={44}
            loading="lazy"
            decoding="async"
          />
        )}
      </span>
      <span className={styles.body}>
        <span className={styles.name} data-hit-name="">
          {marked(hit.displayName, term)}
        </span>
        <span className={styles.meta}>
          {/*
            The piece's category (FR-2.5's kind dimension), said plainly when
            it has none: a blank column would read as a bug in the search
            rather than as a piece nobody has described yet.
          */}
          <span data-hit-category="">
            {hit.category ?? "no category yet"}
          </span>
          <span className={styles.reason} data-reason="">
            {reasonOf(matchedOn)}
          </span>
        </span>
        {matchedOn.field === "description" ? (
          <span className={styles.matched} data-matched-description="">
            “{marked(descriptionSnippet(matchedOn.description, term), term)}”
          </span>
        ) : null}
      </span>
    </li>
  );
}

export function SearchHits() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();

  // The URL is where a search *arrives* from — a link, a bookmark, the back
  // button — and the box is where it is typed. The box owns the value while
  // it is being typed so a keystroke is never a round trip.
  const [term, setTerm] = useState(() => params.get(SEARCH_PARAM) ?? "");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [state, setState] = useState<SearchState>("idle");
  const [attempt, setAttempt] = useState(0);
  // The term the rows on screen are for, so a mark is never drawn against a
  // term the result did not come from.
  const [shown, setShown] = useState("");

  // Bumped on every new term, so a slow response for an abandoned one cannot
  // write into state that has moved on.
  const generation = useRef(0);
  /**
   * The URL's term as of the last time this component looked at it.
   *
   * It is what separates "the URL has not caught up with the box yet", which
   * is every keystroke, from "the URL moved underneath us", which is the back
   * button or a link — and only the second may write into the box. Without
   * the distinction one of the two is always broken: compare the URL with the
   * box alone and typing is clobbered by the stale URL a keystroke later.
   */
  const seen = useRef(params.get(SEARCH_PARAM) ?? "");

  const settled = term.trim();

  useEffect(() => {
    generation.current += 1;
    const mine = generation.current;

    if (settled === "") {
      // A blank box is not a search for everything — see `searchItems`. It is
      // also the one state that issues no request at all.
      setHits([]);
      setShown("");
      setState("idle");
      return;
    }

    setState("loading");
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const response = await fetch(
            `${SEARCH_ENDPOINT}?${new URLSearchParams({
              [SEARCH_PARAM]: settled,
            }).toString()}`,
            {
              headers: { accept: "application/json" },
              // The route answers a signed-out request with 401, so the
              // cookie has to go with it.
              credentials: "same-origin",
            },
          );
          if (!response.ok) {
            throw new Error(`GET ${SEARCH_ENDPOINT} answered ${response.status}`);
          }
          const body = (await response.json()) as SearchPayload;
          if (mine !== generation.current) return;
          setHits(body.hits ?? []);
          setShown(settled);
          setState("ready");
        } catch {
          // Nothing of the failure reaches the screen: a status code is not
          // plain language (NFR-5.8). Crucially this is *not* "nothing
          // matches" — that would be a false statement about the wardrobe.
          if (mine !== generation.current) return;
          setState("error");
        }
      })();
    }, DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
    };
  }, [settled, attempt]);

  // The URL follows the box, on the same settle. `replace`, not `push`: one
  // history entry per keystroke would bury whatever the user was looking at
  // before they started typing.
  useEffect(() => {
    const current = params.get(SEARCH_PARAM) ?? "";
    if (current === settled) return;
    const timer = setTimeout(() => {
      const next = new URLSearchParams(params.toString());
      if (settled === "") next.delete(SEARCH_PARAM);
      else next.set(SEARCH_PARAM, settled);
      const search = next.toString();
      seen.current = settled;
      router.replace(search === "" ? pathname : `${pathname}?${search}`, {
        scroll: false,
      });
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [settled, params, router, pathname]);

  // And the box follows the URL when the URL moves on its own — the back
  // button, or a link into this screen with a term on it. That is the whole
  // point of the term being addressable: a search you can get back to.
  useEffect(() => {
    const fromUrl = params.get(SEARCH_PARAM) ?? "";
    if (fromUrl === seen.current) return;
    seen.current = fromUrl;
    if (fromUrl !== settled) setTerm(fromUrl);
  }, [params, settled]);

  return (
    <>
      <div className={styles.searchBar}>
        <label className={styles.label} htmlFor="wardrobe-search">
          Search your wardrobe
        </label>
        <input
          className={styles.box}
          id="wardrobe-search"
          type="search"
          value={term}
          autoComplete="off"
          // Not `autoFocus`: on a phone it raises the keyboard over the
          // screen the user has just arrived at.
          onChange={(event) => setTerm(event.target.value)}
        />
      </div>

      {/*
        The sentence that makes the third kind of row legible, on screen
        before any row needs it — §6's reason for the whole feature, and §2.5's
        "explain a deliberate vagueness" applied to a result that would
        otherwise look wrong.
      */}
      <p className={styles.quiet}>
        Names, the tags on a piece, and the descriptions you wrote: a piece is
        here when a tag you wrote mentions your search, even when its own name
        does not.
      </p>

      {state === "idle" ? (
        <p className={styles.quiet}>
          Type a word — a piece&rsquo;s name, a tag, or something you wrote in a
          description.
        </p>
      ) : null}

      {state === "loading" ? (
        <p className={styles.quiet}>Searching…</p>
      ) : null}

      {state === "error" ? (
        <LoadFailed onRetry={() => setAttempt((n) => n + 1)} />
      ) : null}

      {state === "ready" && hits.length === 0 ? (
        <p className={styles.quiet}>
          Nothing matches “{shown}”. Try fewer letters, or a word you used in a
          tag.
        </p>
      ) : null}

      {hits.length > 0 ? (
        <>
          <p className={styles.count} data-hit-count="">
            {hits.length} {hits.length === 1 ? "piece" : "pieces"}
          </p>
          <ul className={styles.list}>
            {hits.map((hit) => (
              <HitRow key={hit.id} hit={hit} term={shown} />
            ))}
          </ul>
        </>
      ) : null}
    </>
  );
}
