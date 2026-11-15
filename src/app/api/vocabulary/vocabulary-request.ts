import { NextResponse, type NextRequest } from "next/server";

import type { TagTypeRules } from "../../../features/vocabulary/types";

/**
 * **What the six vocabulary routes share**, and nothing else.
 *
 * Not a route itself: Next routes `route.ts` and `page.tsx`, so a plain module
 * inside `src/app/api/` is reachable only by import — the same arrangement
 * `api/query-request.ts` and `api/items/upload/failure.ts` already use. It
 * sits beside the routes rather than in `src/lib/` because `lib/*` is
 * infrastructure behind an interface and this reads a *feature*'s types;
 * pointing `lib` at `features` inverts the one layering rule the plans rely
 * on.
 *
 * What is deliberately **not** here: any decision about the vocabulary
 * itself. Every one of those lives in `src/features/vocabulary/`, where it is
 * tested against the database directly — including, and this is the point,
 * every "is this row yours" question. These routes turn a request body into
 * the argument those functions already take and turn their `Result` into a
 * status.
 */

/** One user's private data, revalidated on every use — as `query-request`. */
export const CACHE_CONTROL = "private, max-age=0, must-revalidate";

/**
 * **401 for a missing session, one empty 404 for everything that could
 * confirm an id.**
 *
 * The two are different because the URLs are. Nothing about "sign in" is
 * identifying — `GET /api/vocabulary/types` exists for every account — so the
 * honest answer is the one that tells the client what to do. But every other
 * refusal on these routes is reached through an id in a path or a body, and
 * the feature functions behind them already collapse "not yours" into the
 * same `Result` error as "never existed" (NFR-4.3). A 403, or a 404 carrying
 * a sentence about the row, would undo that at the last inch: the status and
 * the body are the channel.
 *
 * So `notFound()` carries **no body at all**, the same shape
 * `api/items/[itemId]` chose, and every id-shaped refusal uses it —
 * `not_found`, `type_not_found`, and `reorderTagTypes`' `incomplete_order`,
 * which is what an order naming somebody else's dimension produces.
 */
export function unauthorized(): NextResponse {
  return NextResponse.json({ error: "unauthorized" }, { status: 401 });
}

export function notFound(): NextResponse {
  return new NextResponse(null, {
    status: 404,
    headers: { "Cache-Control": CACHE_CONTROL },
  });
}

/**
 * A refusal the caller can act on, because it is about something they own:
 * a name already in use, a built-in that cannot be deleted, a cap reached, a
 * merge across two dimensions. These carry a sentence written for the user
 * (§2.5: name the cause, offer the fix, no apologies).
 */
export function refused(
  error: string,
  message: string,
  status: 400 | 409,
): NextResponse {
  return NextResponse.json({ error, message }, { status });
}

/** The body of a request, or an empty object if there wasn't one. */
export async function readBody(
  request: NextRequest,
): Promise<Record<string, unknown>> {
  const body: unknown = await request.json().catch(() => null);
  return typeof body === "object" && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}

/** `undefined` for absent or wrongly typed, so a patch leaves it alone. */
export function stringField(
  body: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = body[key];
  return typeof value === "string" ? value : undefined;
}

export function booleanField(
  body: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = body[key];
  return typeof value === "boolean" ? value : undefined;
}

export const RULE_KEYS = [
  "multiValue",
  "appliesToItems",
  "appliesToOutfits",
  "autofillSuggest",
  "autofillInvent",
] as const satisfies ReadonlyArray<keyof TagTypeRules>;

/** Only the rules the body actually stated, so a patch is a patch. */
export function ruleFields(
  body: Record<string, unknown>,
): Partial<TagTypeRules> {
  const rules: Partial<TagTypeRules> = {};
  for (const key of RULE_KEYS) {
    const value = booleanField(body, key);
    if (value !== undefined) {
      rules[key] = value;
    }
  }
  return rules;
}
