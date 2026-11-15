import { NextResponse, type NextRequest } from "next/server";

import {
  createTagType,
  listTagTypes,
} from "../../../../features/vocabulary/tag-types";
import { DEFAULT_TAG_TYPE_RULES } from "../../../../features/vocabulary/types";
import { getUserForRequest } from "../../../../lib/auth/cookies";
import {
  CACHE_CONTROL,
  readBody,
  refused,
  ruleFields,
  stringField,
  unauthorized,
} from "../vocabulary-request";

/** `pg` is native; nothing in this app runs on the Edge runtime (CLAUDE.md). */
export const runtime = "nodejs";

/**
 * The whole vocabulary's dimensions (FR-5.15), and a new one (FR-5.5).
 *
 * **`includeHidden: true`, and that is this screen's rule rather than an
 * oversight.** FR-5.4 hides a dimension from tagging and filtering — the
 * filter sheet reads `listTagTypes` without it, and `parseFilters` drops a
 * URL that names one — but the vocabulary screen is the only surface that can
 * bring it back, so a payload that omitted it would strand the user's data
 * behind a switch with no way to reach it. Hence the two groups: the payload
 * carries the division FR-5.4 describes rather than a flag each client has to
 * remember to partition on.
 *
 * One statement either way: `listTagTypes` counts tags as an aggregate over a
 * join, and this route splits the rows it returns in memory. Counting the two
 * groups separately would be two statements for a list that is at most
 * `MAX_TAG_TYPES_PER_ACCOUNT` long.
 *
 * **This is not a second way to read the vocabulary** (CLAUDE.md). It is
 * `listTagTypes`, adapted; the screens themselves are server components that
 * call the same function directly, and plan 3's bounded slice will too.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return unauthorized();
  }

  const all = await listTagTypes({ userId: user.id, includeHidden: true });
  return NextResponse.json(
    {
      types: all.filter((type) => !type.hidden),
      hidden: all.filter((type) => type.hidden),
    },
    { headers: { "Cache-Control": CACHE_CONTROL } },
  );
}

/**
 * A dimension of the user's own (FR-5.3, FR-5.5) — created from its own
 * screen or, per the UI design's "New tag type, created from the sheet",
 * from the filter sheet without leaving it.
 *
 * The response is the stored row **plus `tagCount: 0`**, which makes it the
 * same shape as a row from `GET`: a sheet that has just created a dimension
 * can draw a group for it from this payload alone rather than re-reading the
 * list. The zero is a fact rather than an optimism — `createTagType` inserts
 * the type and nothing else, so there is no tag it could have.
 *
 * Rules the body does not state fall back to `DEFAULT_TAG_TYPE_RULES`, so the
 * sheet's quick create can send a name alone and still get a dimension that
 * behaves like one made on the full form.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const user = await getUserForRequest(request);
  if (!user) {
    return unauthorized();
  }

  const body = await readBody(request);
  const name = stringField(body, "name");
  if (name === undefined) {
    return refused(
      "invalid_name",
      "A dimension needs a name — Fabric, Season, Fit.",
      400,
    );
  }

  const result = await createTagType({
    userId: user.id,
    name,
    description: stringField(body, "description"),
    rules: { ...DEFAULT_TAG_TYPE_RULES, ...ruleFields(body) },
  });

  if (!result.ok) {
    if (result.error === "name_taken") {
      return refused(
        "name_taken",
        "You already have a dimension with that name. Open that one instead, or pick another name.",
        409,
      );
    }
    if (result.error === "type_cap_reached") {
      // NFR-7.3. The caller owns the account and asked for something
      // coherent, so this is "not right now" rather than the blanket 404.
      return refused(
        "type_cap_reached",
        "You have as many dimensions as an account can hold. Delete or hide one first.",
        409,
      );
    }
    return refused(
      "invalid_name",
      "A dimension needs a name — Fabric, Season, Fit.",
      400,
    );
  }

  return NextResponse.json(
    { ...result.value, tagCount: 0 },
    { status: 201, headers: { "Cache-Control": CACHE_CONTROL } },
  );
}
