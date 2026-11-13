import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { getCurrentUser } from "../../../lib/auth/cookies";

import { AccountScreen } from "./account";

/** `getCurrentUser` reaches Postgres through native `pg` (CLAUDE.md). */
export const runtime = "nodejs";

export const metadata: Metadata = {
  title: "You",
};

/**
 * The account screen (FR-1.2, FR-1.4) — the bar's third destination.
 *
 * The session is enforced here, in the page, on the server, exactly as the
 * wardrobe and capture screens do it. That file carries the argument in full;
 * the two halves of it that matter here are that a layout is not guaranteed to
 * re-run on a client-side navigation between two pages that share it — and
 * this page now *has* a shared layout, which is precisely why the gate did not
 * move into it — and that middleware does not run on the Node runtime this
 * project's database-backed session check needs.
 *
 * A redirect rather than a 404, for the same reason: the URL names no row and
 * identifies nobody, so answering honestly confirms nothing about anyone.
 *
 * The email address and the verification flag come from the validated session
 * (`SessionUser`), which is the same read every other server entry point uses
 * — this screen does not query the user table a second way.
 */
export default async function YouPage() {
  const user = await getCurrentUser();
  if (!user) {
    redirect("/signin");
  }

  return (
    <AccountScreen
      email={user.email}
      verified={user.emailVerifiedAt !== null}
    />
  );
}
