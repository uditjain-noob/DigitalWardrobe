import { BottomNav } from "../../components/BottomNav";
import styles from "../../components/nav.module.css";

/**
 * The chrome every signed-in screen shares: the bottom bar, and the clearance
 * that keeps it from covering the screen's last row.
 *
 * **This is not a session gate, and must not become one.** Each page under
 * here does its own `getCurrentUser()` — `(app)/wardrobe/page.tsx` carries the
 * full argument, and the short version is that a layout is not guaranteed to
 * re-run on a client-side navigation between two pages that share it, so a
 * gate here would be skipped exactly where it is cheapest to skip. A layout is
 * for chrome; this one holds nothing but chrome. The bar itself leaks nothing
 * if it renders for a signed-out visitor: it is three links to three pages
 * that each redirect to `/signin` on their own.
 *
 * The clearance lives here rather than on each screen's `main` so that a
 * screen added later cannot forget it — which is the same class of mistake as
 * the root page that rendered the `create-next-app` template for sixteen
 * tasks because no task owned it.
 */
export default function AppLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <div className={styles.shell}>
      {children}
      <BottomNav />
    </div>
  );
}
