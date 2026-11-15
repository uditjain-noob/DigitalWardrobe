import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Next's dev-mode badge sits in the bottom-left corner, which is exactly
  // where the bottom navigation's first tab is. On a phone it covers
  // "Wardrobe" — you can still tap the tab, but you cannot read it, and the
  // app looks broken in precisely the view it is designed for.
  //
  // It is a development-only overlay and never ships, so turning it off
  // changes nothing about production; it only stops the local app from
  // misrepresenting itself while someone is looking at it on a phone.
  devIndicators: false,

  // **A build can be sent somewhere other than `.next`, so it does not have to
  // destroy a running dev server.**
  //
  // `next build` wipes `.next/static/development/*` from under
  // `next dev --turbopack`, after which the dev server serves 500s on every
  // route until it is restarted. Every task in these plans runs a build during
  // verification, so three separate agents each independently invented a
  // workaround for it — two throwaway git worktrees and one temporary edit of
  // this very line. That is a missing knob, not three mistakes.
  //
  // Unset, this is exactly `.next` and nothing changes. `npm run build:verify`
  // sets it, and also reverts the `tsconfig.json` rewrite the build performs.
  distDir: process.env.BUILD_DIST_DIR ?? ".next",
};

export default nextConfig;
