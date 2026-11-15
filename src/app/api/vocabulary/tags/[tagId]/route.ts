import { NextResponse, type NextRequest } from "next/server";

import { deleteTag, updateTag } from "../../../../../features/vocabulary/tags";
import { getUserForRequest } from "../../../../../lib/auth/cookies";
import {
  CACHE_CONTROL,
  notFound,
  readBody,
  refused,
  stringField,
  unauthorized,
} from "../../vocabulary-request";

/** `pg` is native; nothing in this app runs on the Edge runtime (CLAUDE.md). */
export const runtime = "nodejs";

/**
 * One tag, across the whole wardrobe at once: rename it, re-describe it, move
 * it to another dimension (FR-5.12), or delete it (FR-5.11).
 *
 * "Across the whole wardrobe at once" is a property of `updateTag` rather
 * than of this route: `item_tags` holds the tag's id, so there is exactly one
 * row carrying its name and its dimension and every piece reads through it.
 * This handler must therefore not be rewritten as a create-and-delete pair,
 * which would silently drop every link.
 *
 * **`description: null` clears it; an absent `description` leaves it.** The
 * feature function reads that difference, so the route must preserve it —
 * which is why `null` is accepted explicitly rather than being folded into
 * "not a string, so ignore it". An emptied text box has to be able to mean
 * "I no longer want these words", and a route that lost the distinction would
 * make a description permanent once written.
 */
export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ tagId: string }> },
): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return unauthorized();
  }

  const { tagId } = await context.params;
  const body = await readBody(request);
  const name = stringField(body, "name");
  const tagTypeId = stringField(body, "tagTypeId");
  const description =
    body.description === null ? null : stringField(body, "description");

  if (
    name === undefined &&
    tagTypeId === undefined &&
    description === undefined
  ) {
    return refused(
      "unsupported_change",
      "That request did not say what to change about the tag.",
      400,
    );
  }

  const result = await updateTag({
    userId: user.id,
    tagId,
    patch: {
      ...(name === undefined ? {} : { name }),
      ...(tagTypeId === undefined ? {} : { tagTypeId }),
      ...(description === undefined ? {} : { description }),
    },
  });

  if (!result.ok) {
    if (result.error === "name_taken") {
      return refused(
        "name_taken",
        "That dimension already has a tag with this name. Merge the two instead of keeping both spellings.",
        409,
      );
    }
    if (result.error === "invalid_name") {
      return refused("invalid_name", "A tag needs a name.", 400);
    }
    // `not_found` and `type_not_found` are the same empty 404: one is the tag
    // and one is the dimension it was to move to, and neither may confirm
    // that an id somebody else owns exists.
    return notFound();
  }

  return NextResponse.json(result.value, {
    headers: { "Cache-Control": CACHE_CONTROL },
  });
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ tagId: string }> },
): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return unauthorized();
  }

  const { tagId } = await context.params;
  const result = await deleteTag({ userId: user.id, tagId });
  if (!result.ok) {
    return notFound();
  }

  return new NextResponse(null, { status: 204 });
}
