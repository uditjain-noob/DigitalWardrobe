"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";

import type { ItemSummary } from "../features/items/list";
import type { Band } from "../features/query/bands";
import {
  activeBandOrder,
  countFilterParams,
  filterQueryOf,
  orderBands,
  type FilterVocabulary,
} from "../features/query/filter-params";
import { altTextFor } from "../lib/alt-text";

import { ItemGrid } from "./ItemGrid";
import { LoadFailed } from "./LoadFailed";
import styles from "./wardrobe.module.css";

/**
 * **The wardrobe's landing state: a band per category** (FR-7.1, FR-7.2) —
 * Swatch Deck's Categories screen. Each band is a name, the count of pieces
 * in it *under the active filters*, "See all *n*", and a horizontal fan of
 * its newest few (§2.4).
 *
 * ## The count is the band's, and it is not the fan's length
 *
 * `listBands` answers with both: `count` is how many pieces the band holds
 * under the filters, `preview` is the handful it sends to draw (six). They
 * differ on almost every band, and `preview.length` is the plausible wrong
 * number — "See all 6" on a band of 23 reads as a working screen. The count
 * comes off the payload and nothing here recomputes it.
 *
 * ## A dropped band is named, never silently gone
 *
 * `droppedNames` is this dimension's values that match nothing under the
 * filters, and the sentence under the deck is a requirement rather than a
 * nicety — UI design §6: *"with filters on, a vanished band reads as a
 * bug."* The wording differs by cause, because the cause differs: with
 * filters on a band is *filtered* out; with no filters it is empty, and
 * "nothing matches" would be a strange way to say "you have not photographed
 * any shoes".
 *
 * ## The order the bands are in is the URL's
 *
 * §6's "Category band ordering" — *"eight bands in a fixed order is a layout
 * call the user is better placed to make"* — reached from the Sorting sheet
 * and applied here, client-side. That is honest rather than lazy: the deck
 * holds *every* band (`listBands` is unpaginated) and each one carries its
 * own `count`, so re-ordering them by size is exact and costs no request.
 * `BAND_ORDER_PARAM` is deliberately outside `filterQueryOf` for the same
 * reason `view` is — it changes the order bands are drawn in, not which
 * pieces are in them, so flipping it must not restart the deck.
 *
 * ## No bands at all defers to the flat grid
 *
 * Three different situations produce an empty deck — an empty wardrobe, a
 * filter set nothing matches, and an account whose vocabulary has no
 * one-value dimension to band by (`listBands` returns nothing at all for
 * that one, by design). The flat grid already owns the designed screen for
 * each: the empty wardrobe, nothing-matches, and Everything. So the deck
 * hands over to it rather than keeping a second, divergent copy of three
 * states.
 */
export type CategoryBandsProps = {
  vocabulary: FilterVocabulary;
};

type BandsPayload = {
  bands: Band[];
  droppedNames: string[];
  dropped: string[];
};

const BANDS_ENDPOINT = "/api/items/bands";

/** "Tops, Dresses, Skirts, Shoes and Accessories" — en-GB, so no serial comma. */
const NAMES = new Intl.ListFormat("en-GB", {
  style: "long",
  type: "conjunction",
});

/** The 74x96 chip of §2.3's horizontal fans, as a declared box. */
const CHIP_WIDTH = 74;
const CHIP_HEIGHT = 96;

type DeckState = "loading" | "ready" | "error";

/**
 * **The swatch chip, minus its defining device** — and that is deliberate.
 *
 * §2.4 describes it as "colour field plus knocked-out cutout": a chip that is
 * a field of the garment's own colour with the garment itself cut out of it.
 * Two things it needs do not exist yet, and neither may be faked:
 *
 * - **the cutout** comes from plan 3's background removal, which the user
 *   moved to last (CLAUDE.md records the consequence as knowingly accepted).
 *   A generative or synthesised stand-in is out of the question — FR-4.2 is
 *   matting, never generative editing, because a redrawn garment would make
 *   the wardrobe a record of clothes the user does not own.
 * - **the field** needs a colour *value*, and the payload carries a Colour
 *   tag's *name* ("beige"). Nothing in the vocabulary stores a value for a
 *   tag, so there is no honest colour to paint; inventing a hex for the word
 *   would put a colour in the record that the user never chose.
 *
 * So today the chip is the photograph, drawn on the theme's `--cut` ground —
 * the same ground the grid's plates use, for the same reason (FR-4.1 as
 * amended, NFR-3.7: the ground is a token, never baked into the stored
 * image).
 *
 * What is kept is the *shape* of the two decisions the plan asked for, so
 * plan 3 knocks the cutout in without a redesign:
 *
 * - the field is a CSS custom property, `--field`, defaulting to `var(--cut)`
 *   — which is also the answer for **a piece with no Colour tag**;
 * - **several Colour tags** take the first as the field and give the next a
 *   narrow second band, which is the `second` half below. It never draws
 *   today because `ItemSummary` carries one colour; the element is here so
 *   that the state is decided rather than discovered later.
 *
 * It takes no argument yet, and that is the same point: nothing about a
 * piece can change the answer until a Colour tag carries a value. Plan 3
 * passes the piece in.
 */
function swatchField(): {
  field: string;
  second: string | null;
} {
  return { field: "var(--cut)", second: null };
}

export function SwatchChip({ item }: { item: ItemSummary }) {
  const { field, second } = swatchField();
  // The same two tags the name was derived from, so a chip and a tile never
  // describe one piece differently (NFR-8.3).
  const alt = altTextFor(item, {
    category: item.category,
    colour: item.colour,
  });

  return (
    <span
      className={styles.swatch}
      data-swatch=""
      style={{ "--field": field } as CSSProperties}
    >
      {second === null ? null : (
        <span
          className={styles.swatchSecond}
          style={{ background: second }}
          aria-hidden="true"
        />
      )}
      {item.processing ? (
        // FR-4.8. No `thumb` rendition exists yet, and at 74x96 there is no
        // room for the grid tile's word, so the state is in the accessible
        // name and an ellipsis stands in for it.
        <span
          className={styles.swatchBlank}
          role="img"
          aria-label={`${alt} — still processing`}
        >
          <span aria-hidden="true">…</span>
        </span>
      ) : item.thumbnailUrl === null ? (
        <span
          className={styles.swatchBlank}
          role="img"
          aria-label={`${alt} — no photograph`}
        >
          <span aria-hidden="true">·</span>
        </span>
      ) : (
        // `next/image` is deliberately not used — see `ItemTile` for the
        // whole argument (NFR-3.6: the bytes must not come back through the
        // app process, and the URL answers 302 to a short-lived credential).
        // eslint-disable-next-line @next/next/no-img-element
        <img
          className={styles.swatchPhoto}
          src={item.thumbnailUrl}
          alt={alt}
          width={CHIP_WIDTH}
          height={CHIP_HEIGHT}
          loading="lazy"
          decoding="async"
        />
      )}
    </span>
  );
}

/** Why a band is not on screen — filtered out, or never photographed. */
function droppedSentence(names: string[], filtered: boolean): string | null {
  if (names.length === 0) return null;
  const list = NAMES.format(names);
  return filtered
    ? `Nothing matches in ${list}, so those are not shown.`
    : `Nothing photographed yet in ${list}.`;
}

export function CategoryBands({ vocabulary }: CategoryBandsProps) {
  const params = useSearchParams();
  const query = filterQueryOf(params);
  const [payload, setPayload] = useState<BandsPayload | null>(null);
  const [state, setState] = useState<DeckState>("loading");
  const [attempt, setAttempt] = useState(0);

  // One token for "which deck is this": the filter set, plus the retry
  // counter so "Try again" refetches even though nothing in the URL moved.
  const wanted = `${attempt} ${query}`;
  const loaded = useRef<string | null>(null);

  useEffect(() => {
    // React's development double-effect invokes this twice with the same
    // token; without the guard a wardrobe open would fetch the deck twice.
    if (loaded.current === wanted) return;
    loaded.current = wanted;
    let live = true;
    setState("loading");
    void (async () => {
      try {
        const response = await fetch(
          query === "" ? BANDS_ENDPOINT : `${BANDS_ENDPOINT}?${query}`,
          {
            headers: { accept: "application/json" },
            // The route answers a signed-out request with 401, so the cookie
            // has to go with it.
            credentials: "same-origin",
          },
        );
        if (!response.ok) {
          throw new Error(`GET ${BANDS_ENDPOINT} answered ${response.status}`);
        }
        const body = (await response.json()) as BandsPayload;
        if (!live) return;
        setPayload(body);
        setState("ready");
      } catch {
        // Nothing from the failure reaches the screen: a status code is not
        // plain language (NFR-5.8), and `LoadFailed` says what to do.
        if (live) setState("error");
      }
    })();
    return () => {
      live = false;
    };
  }, [wanted, query]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  if (payload === null) {
    if (state === "error") return <LoadFailed onRetry={retry} />;
    return <p className={styles.quiet}>Opening your wardrobe…</p>;
  }

  if (payload.bands.length === 0) {
    return <ItemGrid vocabulary={vocabulary} />;
  }

  // What the *server* applied, which is what the sentence below is about: a
  // link whose every id was dropped filtered nothing at all.
  const filtered = countFilterParams(params) - payload.dropped.length > 0;
  const sentence = droppedSentence(payload.droppedNames, filtered);
  const bands = orderBands(payload.bands, activeBandOrder(params));

  return (
    <div className={styles.deck}>
      {/* A failure after a deck is already drawn keeps the deck: throwing it
          away over a dropped connection loses the user's place. */}
      {state === "error" ? <LoadFailed onRetry={retry} /> : null}
      {bands.map((band) => (
        <section className={styles.band} key={band.tagId}>
          {/*
            The header is the whole affordance — name, matching count and
            "See all n" inside one link, because three taps into one screen is
            three things to miss on a phone. A real anchor, so it can be
            opened in a new tab and read as a link.
          */}
          <Link
            className={styles.bandHead}
            href={
              query === ""
                ? `/wardrobe/category/${band.tagId}`
                : `/wardrobe/category/${band.tagId}?${query}`
            }
          >
            <h2 className={styles.bandName}>{band.name}</h2>
            <span className={styles.bandCount}>See all {band.count}</span>
          </Link>
          <ul className={styles.fan}>
            {band.preview.map((item) => (
              <li className={styles.fanItem} key={item.id}>
                <SwatchChip item={item} />
              </li>
            ))}
          </ul>
        </section>
      ))}
      {sentence === null ? null : (
        <p className={styles.quiet}>{sentence}</p>
      )}
    </div>
  );
}
