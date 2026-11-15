import { NextResponse, type NextRequest } from "next/server";

import { mergeTags } from "../../../../../../features/vocabulary/tags";
import { getUserForRequest } from "../../../../../../lib/auth/cookies";
import {
  CACHE_CONTROL,
  notFound,
  readBody,
  refused,
  stringField,
  unauthorized,
} from "../../../vocabulary-request";

/** `pg` is native; nothing in this app runs on the Edge runtime (CLAUDE.md). */
export const runtime = "nodejs";

/**
 * Absorbing one tag into another (FR-5.12).
 *
 * **The surviving tag is the one in the URL and the absorbed one is in the
 * body**, not the other way round. It reads oddly for a moment — the id in
 * the path is the one that is *not* destroyed — and it is the right way
 * round: a URL names the resource being acted on, the tag that ends up
 * carrying every piece, and the id that is deleted is a detail of how. It
 * also means a mistyped body can only ever fail to find a tag to absorb,
 * never delete the tag the caller was looking at.
 *
 * `itemsAfter` comes back because the screen said a number before the merge
 * (the union of the two tags' pieces) and the user is owed the same number
 * afterwards. It is the one count in this feature that cannot be recomputed
 * from either side alone.
 */
export async function POST(
  request: NextRequest,
  context: { params: Promise<{ tagId: string }> },
): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return unauthorized();
  }

  const { tagId } = await context.params;
  const body = await readBody(request);
  const absorbTagId = stringField(body, "absorbTagId");
  if (absorbTagId === undefined) {
    return refused(
      "unsupported_change",
      "That request did not say which tag to absorb.",
      400,
    );
  }

  const result = await mergeTags({
    userId: user.id,
    keepTagId: tagId,
    absorbTagId,
  });

  if (!result.ok) {
    if (result.error === "same_tag") {
      /*
       * Decided on the inputs alone, before anything is read, so answering it
       * with a sentence reveals nothing about what exists — which is why this
       * one is not the blanket 404. It is also a request no screen can make:
       * `suggestMerges` excludes the subject.
       */
      return refused(
        "same_tag",
        "A tag cannot absorb itself. Pick the other tag to merge with.",
        400,
      );
    }
    if (result.error === "different_types") {
      // Both tags are the caller's own — ownership was settled first — so
      // there is nothing to hide and the message can say what to do.
      return refused(
        "different_types",
        "Those two tags are in different dimensions, and merging them would move a value into a dimension it does not belong to. Move one of them first, so they are in the same dimension.",
        409,
      );
    }
    return notFound();
  }

  return NextResponse.json(result.value, {
    headers: { "Cache-Control": CACHE_CONTROL },
  });
}
