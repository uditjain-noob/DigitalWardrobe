// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TagTypeForm } from "../../src/components/TagTypeForm";
import type { TagType } from "../../src/features/vocabulary/types";

/**
 * The One-tag-type screen's form (FR-5.3, FR-5.4, FR-5.7–FR-5.9).
 *
 * Three things are load-bearing and all three are asserted here rather than
 * read off the markup:
 *
 * - **autofill-may-invent is off by default, and the screen says why.**
 *   FR-6.5's whole point is that autofill into a free-form dimension sprawls
 *   the vocabulary the user is trying to keep tidy; a default of on would make
 *   that the normal case, silently.
 * - **hide is offered above delete, and each says what it costs.** FR-5.4
 *   exists because "I don't use Pattern" is almost never "destroy my pattern
 *   tags", and the cheaper answer has to be the one the eye reaches first.
 * - **a built-in type offers no delete at all.** `deleteTagType` refuses one,
 *   so a delete control on a built-in would be a button whose only outcome is
 *   an error.
 *
 * `@testing-library/jest-dom` is not installed, so these are plain Vitest
 * assertions over `textContent`, attributes and DOM order.
 */

const push = vi.fn();
const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh }),
}));

const FABRIC: TagType = {
  id: "33333333-3333-4333-8333-333333333333",
  userId: "44444444-4444-4444-8444-444444444444",
  name: "Fabric",
  description: "what it is made of",
  builtin: false,
  hidden: false,
  position: 1,
  multiValue: true,
  appliesToItems: true,
  appliesToOutfits: false,
  autofillSuggest: true,
  autofillInvent: true,
};

/** FR-5.3's confirmation, with numbers that are each wrong under a swap. */
const COST = { tagsRemoved: 9, itemsAffected: 54 };

function switches(): HTMLElement[] {
  return screen.getAllByRole("switch");
}

function switchNamed(name: RegExp): HTMLElement {
  return screen.getByRole("switch", { name });
}

/** True when `first` is drawn before `second` in the document. */
function precedes(first: Node, second: Node): boolean {
  return (
    (first.compareDocumentPosition(second) &
      Node.DOCUMENT_POSITION_FOLLOWING) !==
    0
  );
}

beforeEach(() => {
  push.mockReset();
  refresh.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(FABRIC), { status: 200 })),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("TagTypeForm", () => {
  it("renders the four rules as switches", () => {
    render(<TagTypeForm />);
    expect(switches()).toHaveLength(4);
    // Named, so the four are the four rules rather than four unlabelled
    // toggles that happen to number four.
    const names = switches().map((control) =>
      (control.textContent ?? "").toLowerCase(),
    );
    expect(names.some((name) => name.includes("pieces"))).toBe(true);
    expect(names.some((name) => name.includes("outfits"))).toBe(true);
    expect(names.filter((name) => name.includes("autofill"))).toHaveLength(2);

    /*
     * The fifth rule, FR-5.7's one-or-several, is deliberately **not** a
     * switch: "one value" and "several values" are two named states rather
     * than a thing that is on or off, which is §2.4's segmented switch and is
     * a radio group to a screen reader. It is asserted here so that the count
     * above can never be satisfied by having dropped it.
     */
    const group = screen.getByRole("radiogroup");
    expect(group).not.toBeNull();
    expect(screen.getAllByRole("radio")).toHaveLength(2);
  });

  it("defaults autofill-may-invent to off and says why", () => {
    render(<TagTypeForm />);
    expect(switchNamed(/invent/i).getAttribute("aria-checked")).toBe("false");
    // The reason, on the control that would turn it on (§2.5).
    expect(screen.getByText(/keeps the vocabulary yours/i)).not.toBeNull();
    /*
     * And the restraint is *this* rule, not a form that ships every switch
     * off: autofill may suggest into a new dimension from the start, because
     * FR-5.9's caution is about inventing vocabulary, not about proposing
     * values the user already defined. Without this second half, a form that
     * defaulted everything to off would pass the assertion above for the
     * wrong reason.
     */
    expect(switchNamed(/suggest/i).getAttribute("aria-checked")).toBe("true");
    expect(switchNamed(/pieces/i).getAttribute("aria-checked")).toBe("true");
    // Outfits are opt-in, which is the clutter FR-5.8 exists to prevent.
    expect(switchNamed(/outfits/i).getAttribute("aria-checked")).toBe("false");
  });

  it("offers hide above delete, with what each costs", () => {
    render(<TagTypeForm type={FABRIC} cost={COST} />);

    const hide = screen.getByRole("button", { name: /hide/i });
    const remove = screen.getByRole("button", { name: /delete this type/i });
    // The cheaper, reversible answer first (FR-5.4).
    expect(precedes(hide, remove)).toBe(true);

    // What each costs, counted from the account rather than described
    // (§2.5). `nothing is deleted` is hiding's whole selling point.
    expect(screen.getByText(/nothing is deleted/i)).not.toBeNull();
    expect(screen.getByText(/removes 9 tags from 54 pieces/i)).not.toBeNull();
  });

  it("a builtin type offers hide and no delete", () => {
    render(
      <TagTypeForm type={{ ...FABRIC, builtin: true }} cost={COST} />,
    );
    // `deleteTagType` refuses a built-in, so a delete control here would be a
    // button that can only ever produce an error.
    expect(screen.queryByText(/delete this type/i)).toBeNull();
    expect(screen.getByRole("button", { name: /hide/i })).not.toBeNull();
    // Still editable in every other way (NFR-9.3): `builtin` is a label and
    // the refusal to hard-delete, nothing else.
    expect(switches()).toHaveLength(4);
    expect(
      screen.getByLabelText(/name/i).getAttribute("value") ??
        (screen.getByLabelText(/name/i) as HTMLInputElement).value,
    ).toBe("Fabric");
  });

  it("says built in or yours, rather than leaving it to be guessed", () => {
    // Exact strings, not `/yours/i`: the autofill explanation ends in "keeps
    // the vocabulary yours", so a loose match would find two elements and
    // pass for the wrong one.
    render(<TagTypeForm type={{ ...FABRIC, builtin: true }} cost={COST} />);
    expect(screen.getByText("Built in")).not.toBeNull();
    expect(screen.queryByText("Yours")).toBeNull();
    cleanup();
    render(<TagTypeForm type={FABRIC} cost={COST} />);
    expect(screen.getByText("Yours")).not.toBeNull();
    expect(screen.queryByText("Built in")).toBeNull();
  });

  it("shows an existing type's rules rather than the defaults", () => {
    render(<TagTypeForm type={FABRIC} cost={COST} />);
    expect(switchNamed(/invent/i).getAttribute("aria-checked")).toBe("true");
    expect(switchNamed(/outfits/i).getAttribute("aria-checked")).toBe("false");
    expect(switchNamed(/pieces/i).getAttribute("aria-checked")).toBe("true");
  });

  it("posts the rules it is showing, to the route for what it is doing", async () => {
    render(<TagTypeForm />);
    // `fireEvent.change` rather than assigning `.value` and dispatching:
    // React tracks the node's value and would dedupe the synthetic change,
    // leaving the component's state empty and the name posted as "".
    fireEvent.change(screen.getByLabelText(/name/i), {
      target: { value: "Season" },
    });
    switchNamed(/invent/i).click();
    await Promise.resolve();
    screen.getByRole("button", { name: /^(create|save)/i }).click();
    await Promise.resolve();
    await Promise.resolve();

    const [url, init] = (fetch as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, RequestInit];
    expect(url).toBe("/api/vocabulary/types");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      name: "Season",
      description: "",
      // Several values by default: a dimension somebody invented for
      // themselves is more often Season or Fit than Category, and a
      // one-value default makes the app refuse the second tag they add.
      multiValue: true,
      appliesToItems: true,
      appliesToOutfits: false,
      autofillSuggest: true,
      // Turned on by the click above, so a form that posted the defaults
      // rather than its own state would fail here.
      autofillInvent: true,
    });
  });

  it("patches an existing type rather than creating a second one", async () => {
    render(<TagTypeForm type={FABRIC} cost={COST} />);
    switchNamed(/invent/i).click();
    await Promise.resolve();
    screen.getByRole("button", { name: /^(create|save)/i }).click();
    await Promise.resolve();
    await Promise.resolve();

    const [url, init] = (fetch as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, RequestInit];
    expect(url).toBe(`/api/vocabulary/types/${FABRIC.id}`);
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toMatchObject({
      name: "Fabric",
      autofillInvent: false,
    });
  });
});
