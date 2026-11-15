import { NextResponse, type NextRequest } from "next/server";

import {
  deleteTagType,
  setTagTypeHidden,
  updateTagType,
} from "../../../../../features/vocabulary/tag-types";
import { getUserForRequest } from "../../../../../lib/auth/cookies";
import {
  CACHE_CONTROL,
  booleanField,
  notFound,
  readBody,
  refused,
  ruleFields,
  stringField,
  unauthorized,
} from "../../vocabulary-request";

/** `pg` is native; nothing in this app runs on the Edge runtime (CLAUDE.md). */
export const runtime = "nodejs";

/**
 * One dimension: rename it, re-describe it, change its rules, hide it
 * (FR-5.3, FR-5.4, FR-5.7–FR-5.9), or delete it.
 *
 * Both handlers name a row in their URL, so every refusal that could confirm
 * an id is the same empty 404 — ownership is decided inside the feature
 * functions, before `builtin` is even read, so refusing a delete can never
 * tell a stranger that somebody else's dimension exists.
 */
export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ tagTypeId: string }> },
): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return unauthorized();
  }

  const { tagTypeId } = await context.params;
  const body = await readBody(request);
  const hidden = booleanField(body, "hidden");
  const name = stringField(body, "name");
  const description = stringField(body, "description");
  const rules = ruleFields(body);

  if (
    hidden === undefined &&
    name === undefined &&
    description === undefined &&
    Object.keys(rules).length === 0
  ) {
    // A body shape that ignores what it does not understand is how a request
    // that did nothing comes to report success — the same refusal
    // `PATCH /api/items/[itemId]` gives.
    return refused(
      "unsupported_change",
      "That request did not say what to change about the dimension.",
      400,
    );
  }

  /*
   * `hidden` goes through `setTagTypeHidden` rather than `updateTagType`'s
   * patch, because it is not one of the fields that function accepts: FR-5.4
   * is a different operation from renaming, and the feature module draws that
   * line deliberately (hiding is what is *offered* when a delete is refused).
   *
   * The cost is that a request setting `hidden` **and** a rule is two
   * statements rather than one, so a crash between them could leave the
   * dimension hidden and un-renamed. Both halves are idempotent and the form
   * sends them from separate controls, so the combination only arises from a
   * hand-written request; a transaction spanning two feature functions would
   * mean passing a `tx` through both of their signatures, which is a wider
   * change than this buys.
   */
  if (hidden !== undefined) {
    const hiding = await setTagTypeHidden({
      userId: user.id,
      tagTypeId,
      hidden,
    });
    if (!hiding.ok) {
      return notFound();
    }
  }

  // An empty patch is a read, which is exactly what is wanted when `hidden`
  // was the only thing in the body: one response shape either way.
  const result = await updateTagType({
    userId: user.id,
    tagTypeId,
    patch: {
      ...(name === undefined ? {} : { name }),
      ...(description === undefined ? {} : { description }),
      ...rules,
    },
  });

  if (!result.ok) {
    if (result.error === "name_taken") {
      return refused(
        "name_taken",
        "You already have a dimension with that name. Pick another.",
        409,
      );
    }
    if (result.error === "invalid_name") {
      return refused(
        "invalid_name",
        "A dimension needs a name — Fabric, Season, Fit.",
        400,
      );
    }
    return notFound();
  }

  return NextResponse.json(result.value, {
    headers: { "Cache-Control": CACHE_CONTROL },
  });
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ tagTypeId: string }> },
): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return unauthorized();
  }

  const { tagTypeId } = await context.params;
  const result = await deleteTagType({ userId: user.id, tagTypeId });

  if (!result.ok) {
    if (result.error === "builtin") {
      /*
       * FR-5.4's other half. The caller owns this dimension — ownership was
       * settled before `builtin` was read — so there is nothing to hide and
       * the message can name the thing to do instead, which is almost always
       * what was meant: "I don't use Pattern" is not "destroy my pattern
       * tags".
       */
      return refused(
        "builtin",
        "This dimension came with the app, so it cannot be deleted. Hide it instead and its tags stay exactly as they are.",
        409,
      );
    }
    return notFound();
  }

  return new NextResponse(null, { status: 204 });
}
