import type { Metadata } from "next";
import { redirect } from "next/navigation";

import styles from "../../../components/capture.module.css";
import { UploadQueue } from "../../../components/UploadQueue";
import { getCurrentUser } from "../../../lib/auth/cookies";

/** `getCurrentUser` reaches Postgres through native `pg` (CLAUDE.md). */
export const runtime = "nodejs";

export const metadata: Metadata = {
  title: "Add photographs",
};

/**
 * The capture screen (FR-2.1, FR-2.3, FR-12.2).
 *
 * The session is enforced here, in the page, on the server — the same
 * argument as the wardrobe page, which has it in full: a layout is not
 * guaranteed to re-run on a client-side navigation between two pages that
 * share it, and middleware does not run on the Node runtime this project's
 * session check needs. `POST /api/items/upload` applies its own 401
 * independently, so nothing can be uploaded by reaching past this page.
 */
export default async function AddPage() {
  const user = await getCurrentUser();
  if (!user) {
    redirect("/signin");
  }

  return (
    <main className={styles.screen}>
      <h1>Add photographs</h1>
      <UploadQueue />
    </main>
  );
}
