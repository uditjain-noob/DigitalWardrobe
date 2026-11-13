import { redirect } from "next/navigation";

import { getCurrentUser } from "../lib/auth/cookies";

/** `getCurrentUser` reaches the database, and `pg` is native (CLAUDE.md). */
export const runtime = "nodejs";

/**
 * The root sends you where you belong, and renders nothing itself.
 *
 * There is no marketing page to show: this is a personal wardrobe with open
 * signup, so the only two things a visitor can usefully be doing at `/` are
 * looking at their own clothes or signing in. Rendering a landing page here
 * would be a third thing nobody asked for, and leaving the `create-next-app`
 * template here — which is what was here until someone opened the app on a
 * phone and got the Next.js logo — is worse than either.
 *
 * No plan task owned `/`. Plan 1 creates `(auth)` and `(app)` route groups
 * and a wardrobe inside the second, but nothing ever claimed the root, so
 * the template survived sixteen tasks of green suites and a clean production
 * build. Neither a test nor `next build` has any opinion about a page that
 * renders successfully; it just renders the wrong thing.
 */
export default async function Root() {
  const user = await getCurrentUser();
  redirect(user ? "/wardrobe" : "/signin");
}
