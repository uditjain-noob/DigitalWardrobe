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
};

export default nextConfig;
