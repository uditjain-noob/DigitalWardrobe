import { NextResponse, type NextRequest } from "next/server";

import { createTag } from "../../../../features/vocabulary/tags";
import { getUserForRequest } from "../../../../lib/auth/cookies";
import {
  CACHE_CONTROL,
  notFound,
  readBody,
  refused,
  stringField,
  unauthorized,
} from "../vocabulary-request";

/** `pg` is native; nothing in this app runs on the Edge runtime (CLAUDE.md). */
export const runtime = "nodejs";

/**
 * A new value inside a dimension (FR-5.5) — the built-in ones included, which
 * is the requirement: the shipped vocabularies are extendable, not fixed, and
 * a user who needs "overshirt" under Category can add it.
 *
 * **`type_not_found` is the empty 404**, not a sentence. `createTag` checks
 * the destination dimension's ownership in its own statement precisely so a
 * dimension belonging to somebody else reads the same as one that does not
 * exist; answering it with a message naming the dimension would hand that
 * back.
 *
 * No `GET` here. The screens that list tags are server components calling
 * `listTags` directly, and plan 2 Task 12's picker is the task that decides
 * what an HTTP shape for it should look like — a route invented here and used
 * by nothing would be a second reader of the vocabulary to keep in step
 * (CLAUDE.md).
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return unauthorized();
  }

  const body = await readBody(request);
  const tagTypeId = stringField(body, "tagTypeId");
  const name = stringField(body, "name");

  if (tagTypeId === undefined) {
    // No id was named, so there is nothing a 404 could confirm.
    return refused(
      "unsupported_change",
      "That request did not say which dimension the tag belongs to.",
      400,
    );
  }
  if (name === undefined) {
    return refused("invalid_name", "A tag needs a name.", 400);
  }

  const result = await createTag({
    userId: user.id,
    tagTypeId,
    name,
    description: stringField(body, "description"),
  });

  if (!result.ok) {
    if (result.error === "name_taken") {
      return refused(
        "name_taken",
        "That dimension already has a tag with this name. Use that one, so the same idea does not end up spelled two ways.",
        409,
      );
    }
    if (result.error === "invalid_name") {
      return refused("invalid_name", "A tag needs a name.", 400);
    }
    if (result.error === "tag_cap_reached") {
      return refused(
        "tag_cap_reached",
        "You have as many tags as an account can hold. Merge or delete a few first.",
        409,
      );
    }
    return notFound();
  }

  return NextResponse.json(result.value, {
    status: 201,
    headers: { "Cache-Control": CACHE_CONTROL },
  });
}
