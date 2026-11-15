// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TagEditor } from "../../src/components/TagEditor";
import item from "../../src/components/item.module.css";
import type { TagOnItem } from "../../src/features/items/tagging";
import type { TagType } from "../../src/features/vocabulary/types";
import type { PickerTag } from "../../src/components/TagPicker";
import { installStylesheets } from "../helpers/styles";

/**
 * **Editing a piece** — its tags by dimension with each dimension's rule, and
 * FR-2.5's derived name as the name field's placeholder (FR-5.13, FR-8.1,
 * FR-2.5).
 *
 * What is load-bearing on this screen, and why each is asserted rather than
 * read off the markup:
 *
 * - **Nothing is written before the user is asked** when a second value
 *   arrives in a one-value dimension (FR-5.7, FR-6.6). That is the whole
 *   safety model of the screen, so the test asserts the *absence* of a
 *   request as well as the question.
 * - **Removing a tag here is not deleting the tag.** `removeItemTag` and
 *   `deleteTag` are one letter apart in intent and a wardrobe apart in
 *   consequence, so the test pins the route in both directions: the
 *   item-scoped one was called, and the vocabulary one was not.
 * - **Dashed means machine-derived, solid means user-set** (§2.4, FR-5.14).
 *   Nothing in the app produces `source: 'auto'` yet — plan 3's autofill is
 *   scheduled last — so the fixture constructs one directly and this test is
 *   the only thing standing behind that styling until autofill arrives.
 * - **The placeholder is derived, not handed over.** The fixture's derived
 *   name ("Beige shirt") appears nowhere else on the screen, so a component
 *   echoing a prop, hard-coding a string, or falling back to the date fails.
 *
 * `@testing-library/jest-dom` is not installed, so these are plain Vitest
 * assertions over `textContent`, attributes and the real cascade — the
 * stylesheets are in the document, which is the only arrangement under which
 * `getComputedStyle` answers with anything but a default.
 */

const refresh = vi.fn();
const push = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh }),
}));

const ITEM = "eeeeeeee-0000-4000-8000-000000000001";
const USER = "99999999-9999-4999-8999-999999999999";

const CATEGORY = "11111111-1111-4111-8111-111111111111";
const COLOUR = "22222222-2222-4222-8222-222222222222";
const SEASON = "44444444-4444-4444-8444-444444444444";
const GENERAL = "55555555-5555-4555-8555-555555555555";

const SHIRT = "aaaaaaaa-0000-4000-8000-000000000001";
const DRESS = "aaaaaaaa-0000-4000-8000-000000000002";
const BEIGE = "cccccccc-0000-4000-8000-000000000001";
const ECRU = "cccccccc-0000-4000-8000-000000000002";

function type(id: string, name: string, multiValue: boolean): TagType {
  return {
    id,
    userId: USER,
    name,
    description: null,
    builtin: true,
    hidden: false,
    position: 0,
    multiValue,
    appliesToItems: true,
    appliesToOutfits: false,
    autofillSuggest: true,
    autofillInvent: false,
  };
}

/** `listTagTypes`' order: Category one-value, then the several-value ones. */
const TYPES: TagType[] = [
  type(CATEGORY, "Category", false),
  type(COLOUR, "Colour", true),
  type(SEASON, "Season", true),
  type(GENERAL, "General", true),
];

function onItem(
  id: string,
  tagTypeId: string,
  typeName: string,
  name: string,
  source: "user" | "auto" = "user",
): TagOnItem {
  return {
    id,
    userId: USER,
    tagTypeId,
    typeName,
    name,
    description: null,
    source,
  };
}

/**
 * What `listItemTags` returns: keyed by dimension id, **every** visible
 * items-applicable dimension a key, empty ones included.
 *
 * The one `'auto'` row is constructed here because nothing in the app writes
 * one yet. `ecru` rather than a second colour the user might plausibly have
 * set, so the two chips in the same group differ only in provenance.
 */
function tagsOnItem(): Record<string, TagOnItem[]> {
  return {
    [CATEGORY]: [onItem(SHIRT, CATEGORY, "Category", "shirt")],
    [COLOUR]: [
      onItem(BEIGE, COLOUR, "Colour", "beige"),
      onItem(ECRU, COLOUR, "Colour", "ecru", "auto"),
    ],
    [SEASON]: [],
    [GENERAL]: [],
  };
}

const VOCABULARY: PickerTag[] = [
  { id: SHIRT, userId: USER, tagTypeId: CATEGORY, name: "shirt", description: null, itemCount: 7 },
  { id: DRESS, userId: USER, tagTypeId: CATEGORY, name: "dress", description: null, itemCount: 4 },
  { id: BEIGE, userId: USER, tagTypeId: COLOUR, name: "beige", description: null, itemCount: 5 },
  { id: ECRU, userId: USER, tagTypeId: COLOUR, name: "ecru", description: null, itemCount: 2 },
];

/** 3 November 2026, the date the placeholder falls back to with no tags. */
const CREATED_AT = new Date(Date.UTC(2026, 10, 3, 9, 30)).toISOString();

let uninstallStyles: (() => void) | null = null;

/** Lets a request round trip settle: the fetch, and the setState after it. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function serve(status = 204): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status })),
  );
}

function fetchCalls(): Array<[string, RequestInit | undefined]> {
  return (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls as Array<
    [string, RequestInit | undefined]
  >;
}

function editor(tags = tagsOnItem()) {
  return (
    <TagEditor
      item={{ id: ITEM, name: null, createdAt: CREATED_AT }}
      types={TYPES}
      tags={tags}
      vocabulary={VOCABULARY}
      /*
       * `kindDimension`/`qualifierDimension`'s picks over `TYPES`, which is
       * the server's decision and not a second copy of the rule made in the
       * component. What the editor still has to do with them is the whole of
       * FR-2.5's derivation — look the tags up, put the colour first, lower
       * the words and capitalise the phrase — which is what the placeholder
       * test can falsify.
       */
      kindTypeId={CATEGORY}
      qualifierTypeId={COLOUR}
    />
  );
}

/** The section drawn for one dimension. */
function group(tagTypeId: string): HTMLElement {
  const section = document.querySelector<HTMLElement>(
    `[data-group="${tagTypeId}"]`,
  );
  if (section === null) throw new Error(`no group for ${tagTypeId}`);
  return section;
}

/** A tag chip by the value it carries, found through its accessible name. */
function chip(name: RegExp): HTMLElement {
  return screen.getByRole("listitem", { name });
}

beforeEach(() => {
  refresh.mockReset();
  push.mockReset();
  serve();
  uninstallStyles = installStylesheets([
    { path: "src/styles/tokens.css" },
    { path: "src/components/item.module.css", classNames: item },
  ]);
});

afterEach(() => {
  cleanup();
  uninstallStyles?.();
  uninstallStyles = null;
  vi.unstubAllGlobals();
});

describe("TagEditor", () => {
  it("groups tags by type and states each rule", () => {
    render(editor());

    // FR-5.7 said on the screen where it bites, in one text node: a heading
    // split across two spans has no element whose text reads the sentence.
    expect(screen.getByText(/colour · several allowed/i)).not.toBeNull();
    expect(screen.getByText(/category · one only/i)).not.toBeNull();

    // Grouped, not a flat strip: the Colour values are inside the Colour
    // section and the Category value is not.
    expect(within(group(COLOUR)).getByText("beige")).not.toBeNull();
    expect(within(group(COLOUR)).queryByText("shirt")).toBeNull();
    expect(within(group(CATEGORY)).getByText("shirt")).not.toBeNull();
  });

  it("shows empty types with an add affordance", () => {
    render(editor());
    // Season holds nothing on this piece. The affordance is how the user sees
    // the dimension is there to be filled at all (FR-5.13).
    const season = group(SEASON);
    expect(within(season).getByText(/\+ add/i)).not.toBeNull();
    // And it is per dimension rather than one button for the screen, so the
    // add lands where the user tapped.
    expect(within(season).queryAllByRole("listitem")).toHaveLength(0);
    expect(within(group(COLOUR)).getByText(/\+ add/i)).not.toBeNull();
  });

  it("distinguishes autofilled tags from ones you set", () => {
    render(editor());
    const auto = chip(/ecru/);
    const mine = chip(/beige/);

    // §2.4: dashed means machine-derived, solid means user-set.
    expect(auto.getAttribute("class")).toContain(item.auto);
    expect(mine.getAttribute("class")).not.toContain(item.auto);
    // Measured through the real cascade, not inferred from the class name —
    // a class that styled nothing would satisfy the two lines above.
    expect(getComputedStyle(auto).borderStyle).toBe("dashed");
    expect(getComputedStyle(mine).borderStyle).toBe("solid");

    // And said in words too (FR-5.14): a dash is not something a screen
    // reader announces, so provenance cannot live in the border alone.
    expect(auto.getAttribute("aria-label")).toMatch(/autofilled/i);
    expect(mine.getAttribute("aria-label")).not.toMatch(/autofilled/i);
  });

  it("removing a tag calls removeItemTag, not deleteTag", async () => {
    render(editor());
    fireEvent.click(
      within(chip(/beige/)).getByRole("button", { name: /remove beige/i }),
    );
    await flush();

    const urls = fetchCalls().map(([url]) => url);
    // The item-scoped route, which is `removeItemTag`…
    expect(urls).toContain(`/api/items/${ITEM}/tags/${BEIGE}`);
    expect(fetchCalls()[0][1]?.method).toBe("DELETE");
    /*
     * …and *not* the vocabulary route, which is `deleteTag` and would take
     * the tag off every piece in the wardrobe. Both directions are asserted
     * because either one alone is satisfiable by the wrong call: a component
     * calling `/api/vocabulary/tags/:id` would pass a test that only looked
     * for a DELETE, and a component calling both would pass a test that only
     * looked for the right URL.
     */
    expect(urls).not.toContain(`/api/vocabulary/tags/${BEIGE}`);
    expect(urls.some((url) => url.includes("/api/vocabulary/"))).toBe(false);
    expect(urls).toHaveLength(1);
  });

  it("says removing a tag here does not delete it from the vocabulary", () => {
    render(editor());
    // §2.5: say the consequence on the screen that causes it.
    expect(screen.getByText(/only from this piece/i)).not.toBeNull();
  });

  it("adding a second value in a one-value type replaces, after asking", async () => {
    render(editor());

    /*
     * `fireEvent.click` rather than `.click()` on the node: `fireEvent` wraps
     * the dispatch in `act`, so React has flushed the state change by the
     * time the next query runs. A bare `.click()` leaves the picker unmounted
     * and the next line fails looking for its field.
     */
    fireEvent.click(within(group(CATEGORY)).getByText(/\+ add/i));
    const search = screen.getByLabelText(/find or add/i);
    fireEvent.change(search, { target: { value: "dress" } });
    fireEvent.click(screen.getByRole("option", { name: /dress/i }));
    await flush();

    /*
     * **Nothing has been written.** This is the assertion the task turns on
     * (FR-5.7, FR-6.6): `addItemTag` refuses a second value in a one-value
     * dimension with `'needs_replace'` precisely so that the swap is the
     * user's decision, and a screen that posted first and asked afterwards
     * would have already removed the Category they set.
     */
    expect(fetchCalls()).toHaveLength(0);

    // And the question names what goes, rather than saying "this will replace
    // the existing value" (§2.5: count what is at stake).
    const asking = screen.getByText(/shirt/, { selector: "p" });
    expect(asking.textContent).toMatch(/dress/);

    /*
     * `getByRole` rather than the plan's `getByText(/replace/i)`: the
     * question and the button both have to carry the word for the sentence to
     * read, so a text match finds two nodes and fails for the wrong reason.
     */
    fireEvent.click(screen.getByRole("button", { name: /replace shirt/i }));
    await flush();

    // One call, and it is `replaceItemTag` — the only function that may
    // remove a tag the caller did not name.
    expect(fetchCalls()).toHaveLength(1);
    const [url, init] = fetchCalls()[0];
    expect(url).toBe(`/api/items/${ITEM}/tags`);
    expect(init?.method).toBe("PUT");
    expect(JSON.parse(init?.body as string)).toEqual({
      tagTypeId: CATEGORY,
      tagId: DRESS,
    });
  });

  it("shows the derived name as placeholder text in the name field", () => {
    render(editor());
    /*
     * FR-2.5. "Beige shirt" is the Colour and Category this piece carries,
     * run through `derivedName` — and it appears **nowhere else** on the
     * screen: the chips say "beige" and "shirt" separately, and the piece has
     * no name of its own. So an editor that echoed a prop, hard-coded a
     * string, or fell back to `placeholderName`'s date fails here.
     */
    const field = screen.getByLabelText(/name/i) as HTMLInputElement;
    expect(field.getAttribute("placeholder")).toBe("Beige shirt");
    // Empty, not pre-filled: an empty field means "no name of my own", and a
    // field pre-filled with the derived name would freeze it as a literal the
    // moment the user saved anything.
    expect(field.value).toBe("");
  });

  it("renders a one-value type that already holds two, rather than hiding one", () => {
    /*
     * Reachable today, and deliberately so: Task 2 lets a dimension be
     * narrowed from several values to one without culling the pairs that
     * already exist, because deleting somebody's tags because they changed a
     * setting is data loss nobody asked for. `listItemTags` returns both, so
     * the screen has to draw both and say what is outstanding.
     */
    const tags = tagsOnItem();
    tags[CATEGORY] = [
      onItem(SHIRT, CATEGORY, "Category", "shirt"),
      onItem(DRESS, CATEGORY, "Category", "dress"),
    ];
    render(editor(tags));

    expect(within(group(CATEGORY)).getByText("shirt")).not.toBeNull();
    expect(within(group(CATEGORY)).getByText("dress")).not.toBeNull();
    // And the state is named rather than drawn as though it were normal.
    expect(
      within(group(CATEGORY)).getByText(/holds one value, and this piece has two/i),
    ).not.toBeNull();
  });

  it("saves a name of the user's own against the piece, not the placeholder", async () => {
    render(editor());
    fireEvent.change(screen.getByLabelText(/name/i), {
      target: { value: "The linen one" },
    });
    fireEvent.click(screen.getByRole("button", { name: /save the name/i }));
    await flush();

    const [url, init] = fetchCalls()[0];
    expect(url).toBe(`/api/items/${ITEM}`);
    expect(init?.method).toBe("PATCH");
    expect(JSON.parse(init?.body as string)).toEqual({ name: "The linen one" });
  });

  it("invents no colour of its own", () => {
    // Every colour is a theme token, so these screens are right in all four
    // palettes by construction rather than by inspection (NFR-3.7).
    const css = readFileSync(
      resolve(process.cwd(), "src/components/item.module.css"),
      "utf8",
    ).replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/\brgba?\(/i);
    expect(css).not.toMatch(/\bhsla?\(/i);
  });
});
