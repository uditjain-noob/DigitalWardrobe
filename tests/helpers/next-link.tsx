import type { MouseEvent, ReactNode } from "react";

import { useRouter } from "./next-navigation";

/**
 * A `next/link` stand-in that navigates the `next-navigation` harness.
 *
 * The real `Link` renders a perfectly good `<a href>` under jsdom — which is
 * why the tests that only *look* at a link do not mock it — but a click on
 * one goes nowhere: it reads the App Router from context, which no component
 * test mounts, and jsdom does not follow an anchor anyway. A test asserting
 * "tapping a band header opens that category" would then be asserting the
 * href it was handed, which is the component's own input.
 *
 * So this renders the same anchor and sends the click through the harness's
 * `push`, leaving the URL where the real router would leave it. The component
 * under test stays a real `<a>` — middle-clickable, prefetchable, and
 * readable by a screen reader as a link — rather than a button pretending to
 * be one for the sake of a test.
 *
 * Mock it with `vi.mock("next/link", () => import("../helpers/next-link"))`,
 * and only in a file that actually clicks a link.
 */
export default function Link({
  href,
  children,
  ...rest
}: { href: string; children?: ReactNode } & Record<string, unknown>) {
  const router = useRouter();
  return (
    <a
      href={href}
      {...rest}
      onClick={(event: MouseEvent) => {
        event.preventDefault();
        router.push(href);
      }}
    >
      {children}
    </a>
  );
}
