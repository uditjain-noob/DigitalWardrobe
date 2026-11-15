#!/usr/bin/env bash
#
# A production build that does NOT kill a running dev server.
#
# `next build` wipes `.next/static/development/*` from under
# `next dev --turbopack`, and the dev server then serves **500s on every
# route** — including routes the build never touched — until it is restarted.
# Every task in these plans runs a build during verification, so this has bitten
# this project repeatedly and was misdiagnosed more than once as two dev servers
# fighting over one `.next`.
#
# Three separate agents each invented their own workaround (throwaway git
# worktrees with cloned or hardlinked `node_modules`, and a hand-edited
# `distDir` that also needed a `tsconfig.json` revert). This is that workaround,
# once, where everyone can find it.
#
# Two things need undoing afterwards, and the second is the one that gets
# forgotten:
#
#  1. the build directory itself, which is disposable;
#  2. `tsconfig.json`, which `next build` REWRITES — it appends the build
#     directory's generated types to `include`. Left behind, that line points at
#     a directory that no longer exists.
#
# Both are undone even when the build fails, which is when a stale `tsconfig`
# is most confusing.
set -uo pipefail

DIR="${BUILD_DIST_DIR:-.next-verify}"

cleanup() {
  # Only restore a tsconfig the build actually touched, so a genuine edit of
  # your own is never discarded.
  if ! git diff --quiet -- tsconfig.json 2>/dev/null; then
    git checkout -- tsconfig.json
    echo "build-verify: restored tsconfig.json (next build rewrites it)"
  fi
  rm -rf "$DIR"
}
trap cleanup EXIT

echo "build-verify: building into $DIR, leaving .next alone"
BUILD_DIST_DIR="$DIR" npx next build --turbopack
