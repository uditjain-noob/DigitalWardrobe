#!/usr/bin/env bash
# Runs the web app and the photo worker together, for local use.
#
# They are two processes in production for a good reason (NFR-1.5: the worker
# is the same image with a different entrypoint, so a slow render never
# occupies a web request), and `npm run dev` alone is the right thing when you
# are working on the app itself. But with only the web process running, every
# upload sits on "Processing" forever, because nothing is there to render the
# thumbnails — which is confusing the first time and costs a few minutes of
# wondering what broke.
#
# Ctrl+C stops both: the trap kills the whole process group, so neither is
# left orphaned holding port 3000 or a pg-boss connection.
set -euo pipefail

cleanup() {
  trap - INT TERM EXIT
  kill 0 2>/dev/null || true
}
trap cleanup INT TERM EXIT

npm run worker &
npm run dev &
wait
