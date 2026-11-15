import { NextResponse, type NextRequest } from "next/server";

import { reorderTagTypes } from "../../../../../features/vocabulary/tag-types";
import { getUserForRequest } from "../../../../../lib/auth/cookies";
import {
  notFound,
  readBody,
  refused,
  unauthorized,
} from "../../vocabulary-request";

/** `pg` is native; nothing in this app runs on the Edge runtime (CLAUDE.md). */
export const runtime = "nodejs";

/**
 * The display order of every dimension the account owns (FR-5.3).
 *
 * A static segment, so Next prefers it over the sibling `[tagTypeId]` and
 * there is no dimension that can be named "order" by accident.
 *
 * **The whole list, hidden dimensions included.** `reorderTagTypes` refuses a
 * partial one, and that is the right refusal rather than a strictness: "the
 * order I dragged things into" is only meaningful as a whole, and a hidden
 * dimension left out would keep a stale position and reappear in the wrong
 * place when it is unhidden.
 *
 * **One empty 404 covers `incomplete_order`**, which is the single answer the
 * feature function gives to a duplicate, a wrong length, and an id this
 * account does not own — including another user's. Collapsing them is the
 * point: a 400 for one and a 404 for another would let a stranger discover
 * which of two ids exists by watching the status change. A client that sends
 * a malformed list gets an answer it cannot distinguish from "not yours",
 * which is a real cost paid for a real property.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return unauthorized();
  }

  const body = await readBody(request);
  const orderedIds = body.orderedIds;
  if (
    !Array.isArray(orderedIds) ||
    !orderedIds.every((id) => typeof id === "string")
  ) {
    return refused(
      "unsupported_change",
      "That request did not say what order to put your dimensions in.",
      400,
    );
  }

  const result = await reorderTagTypes({
    userId: user.id,
    orderedIds: orderedIds as string[],
  });
  if (!result.ok) {
    return notFound();
  }

  return new NextResponse(null, { status: 204 });
}
