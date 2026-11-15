// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TagPicker, type PickerTag } from "../../src/components/TagPicker";
import type { Tag, TagType } from "../../src/features/vocabulary/types";

/**
 * **Adding a tag** — the autocomplete over the vocabulary the user already
 * has (FR-5.10, FR-5.11).
 *
 * Three things are load-bearing here, and each is a requirement rather than a
 * preference:
 *
 * - **the descriptions and the counts are the screen**, not decoration. A
 *   plain filtered list of names is how one idea fragments into *linen*,
 *   *Linen* and *linen-ish*: "loose weave, creases easily — 11 pieces" is
 *   what tells the user this is the tag they meant.
 * - **creation sits last and is labelled new** (FR-5.10), so inventing a word
 *   is a deliberate act rather than what happens when the list is short.
 * - **an inline tag with no dimension chosen lands in General**, so speed of
 *   capture never requires a decision about taxonomy. The scoped case is
 *   asserted beside it, because a picker that posted its *scope* every time
 *   and a picker that posted *General* every time would each satisfy one half
 *   of that sentence on its own.
 *
 * `@testing-library/jest-dom` is not installed, so these are plain Vitest
 * assertions over `textContent`, attributes and call arguments. `fireEvent.change`
 * rather than assigning `.value` and dispatching an `input` event: React
 * tracks the node's value and dedupes the synthetic event, which leaves the
 * component's state empty and the query posted as "".
 */

const CATEGORY = "11111111-1111-4111-8111-111111111111";
const COLOUR = "22222222-2222-4222-8222-222222222222";
const FABRIC = "33333333-3333-4333-8333-333333333333";
const GENERAL = "55555555-5555-4555-8555-555555555555";

const SHIRT = "aaaaaaaa-0000-4000-8000-000000000001";
const LINEN = "bbbbbbbb-0000-4000-8000-000000000001";
const LINEN_BLEND = "bbbbbbbb-0000-4000-8000-000000000002";
const COTTON = "bbbbbbbb-0000-4000-8000-000000000003";
const BEIGE = "cccccccc-0000-4000-8000-000000000001";
const INVENTED = "dddddddd-0000-4000-8000-000000000009";

const USER = "99999999-9999-4999-8999-999999999999";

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

/**
 * The dimensions in the user's display order, as `listTagTypes` returns them.
 *
 * General is **last and several-valued, exactly like Style would be** — which
 * is the point: no predicate over the rules can tell those two apart (they
 * ship byte-identical), so `landingDimension` matching it by name is the only
 * thing that puts an inline tag in the right place, and this fixture is where
 * that would be caught if it changed.
 */
const TYPES: TagType[] = [
  type(CATEGORY, "Category", false),
  type(COLOUR, "Colour", true),
  type(FABRIC, "Fabric", true),
  type(GENERAL, "General", true),
];

function tag(
  id: string,
  tagTypeId: string,
  name: string,
  description: string | null,
  itemCount: number,
): PickerTag {
  return { id, userId: USER, tagTypeId, name, description, itemCount };
}

const VOCABULARY: PickerTag[] = [
  tag(SHIRT, CATEGORY, "shirt", null, 7),
  tag(LINEN, FABRIC, "linen", "Loose weave, creases easily", 11),
  tag(LINEN_BLEND, FABRIC, "linen blend", "Mostly linen, less creasing", 3),
  tag(COTTON, FABRIC, "cotton", null, 24),
  tag(BEIGE, COLOUR, "beige", null, 5),
];

let created: Record<string, unknown> | null = null;

/** The one call the picker makes: `POST /api/vocabulary/tags` (FR-5.10). */
function serveCreate(): void {
  created = null;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: unknown, init: RequestInit) => {
      created = JSON.parse(init.body as string) as Record<string, unknown>;
      const body: Tag = {
        id: INVENTED,
        userId: USER,
        tagTypeId: created.tagTypeId as string,
        name: created.name as string,
        description: null,
      };
      return new Response(JSON.stringify(body), { status: 201 });
    }),
  );
}

function fetchCalls(): Array<[string, RequestInit]> {
  return (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls as Array<
    [string, RequestInit]
  >;
}

function search(): HTMLElement {
  return screen.getByLabelText(/find or add/i);
}

function options(): HTMLElement[] {
  return screen.getAllByRole("option");
}

function optionNames(): string[] {
  return options().map((option) => option.textContent ?? "");
}

/** Lets the create round trip settle: a fetch, a `json()`, and a setState. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const onPick = vi.fn();
const onClose = vi.fn();

function picker(tagTypeId?: string) {
  return (
    <TagPicker
      tags={VOCABULARY}
      types={TYPES}
      tagTypeId={tagTypeId}
      onPick={onPick}
      onClose={onClose}
    />
  );
}

beforeEach(() => {
  onPick.mockReset();
  onClose.mockReset();
  serveCreate();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("TagPicker", () => {
  it("lists existing tags with their descriptions and counts", () => {
    render(picker());
    // FR-5.11's whole purpose, in the user's own words (FR-5.6).
    expect(screen.getByText(/loose weave, creases easily/i)).not.toBeNull();
    // And how many pieces already carry it — "11 pieces", not "11".
    expect(screen.getByText(/11 pieces/i)).not.toBeNull();
    // Singular where it is one, because a count that says "1 pieces" reads as
    // a template rather than as a fact about the wardrobe.
    expect(screen.getByText(/^7 pieces$/)).not.toBeNull();
    // Every tag the account owns is offered when no dimension is in scope.
    expect(options()).toHaveLength(VOCABULARY.length);
  });

  it("filters as you type", () => {
    render(picker());
    fireEvent.change(search(), { target: { value: "lin" } });

    const names = optionNames();
    // The two linens, and the create row last.
    expect(names).toHaveLength(3);
    expect(names[0]).toMatch(/linen/);
    expect(names.some((name) => /cotton/.test(name))).toBe(false);
    expect(names.some((name) => /beige/.test(name))).toBe(false);

    // The description is searched too, which is the half that makes a tag
    // like "work-ok" findable at all (FR-5.6, FR-6.3). "creases" appears in
    // no tag *name*, so a picker matching names only fails here.
    fireEvent.change(search(), { target: { value: "creases" } });
    const byDescription = optionNames();
    expect(byDescription.some((name) => /loose weave/i.test(name))).toBe(true);
    expect(byDescription.some((name) => /cotton/.test(name))).toBe(false);
    expect(byDescription.some((name) => /beige/.test(name))).toBe(false);
  });

  it("offers creation last, labelled as new", () => {
    render(picker());
    fireEvent.change(search(), { target: { value: "lin" } });

    const opts = options();
    // Last, not first: an existing tag is what the user should reach for, and
    // a create row at the top is how a vocabulary sprawls.
    expect(opts[opts.length - 1].textContent).toMatch(/new tag/i);
    // And the ones above it really are the existing tags, so "last" is a
    // statement about order rather than about a list of one.
    expect(opts).toHaveLength(3);
    expect(opts[0].textContent).toMatch(/linen/);
    expect(opts[0].textContent).not.toMatch(/new tag/i);

    // An exact match offers no creation at all — there is nothing to invent.
    fireEvent.change(search(), { target: { value: "Linen" } });
    expect(
      optionNames().some((name) => /new tag/i.test(name)),
    ).toBe(false);
  });

  it("creating from here adds the tag to the piece in one step", async () => {
    render(picker());
    fireEvent.change(search(), { target: { value: "linen-ish" } });
    screen.getByRole("option", { name: /new tag/i }).click();
    await flush();

    // One tap did both halves: the tag now exists…
    const [url, init] = fetchCalls()[0];
    expect(url).toBe("/api/vocabulary/tags");
    expect(init.method).toBe("POST");
    expect(created).toMatchObject({ name: "linen-ish" });

    // …and it was handed back to be put on the piece, rather than the user
    // being left to find what they just created in the list again.
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick.mock.calls[0][0]).toMatchObject({
      id: INVENTED,
      name: "linen-ish",
    });
  });

  it("an inline tag with no type chosen lands in General", async () => {
    render(picker());
    fireEvent.change(search(), { target: { value: "linen-ish" } });
    screen.getByRole("option", { name: /new tag/i }).click();
    await flush();
    expect(created?.tagTypeId).toBe(GENERAL);
    // Said on screen before it is used, so the default is visible rather than
    // discovered afterwards.
    expect(screen.getByText(/lands in General/i)).not.toBeNull();

    cleanup();

    /*
     * And a picker opened *inside* a dimension creates there instead. Both
     * halves are asserted because either one alone passes for a picker that
     * ignores its input: one that always posted General, and one that always
     * posted its scope, each satisfy the other test and fail this pair.
     */
    render(picker(FABRIC));
    fireEvent.change(search(), { target: { value: "linen-ish" } });
    screen.getByRole("option", { name: /new tag/i }).click();
    await flush();
    expect(created?.tagTypeId).toBe(FABRIC);
    expect(screen.getByText(/lands in Fabric/i)).not.toBeNull();
  });

  it("offers only that dimension's tags when it is opened inside one", () => {
    render(picker(FABRIC));
    const names = optionNames();
    expect(names.some((name) => /linen/.test(name))).toBe(true);
    // A Colour tag in the Fabric group would be an add the server refuses to
    // put where the user asked for it (FR-5.7's one-or-several is per type).
    expect(names.some((name) => /beige/.test(name))).toBe(false);
    expect(names.some((name) => /shirt/.test(name))).toBe(false);
  });
});
