#!/usr/bin/env bash
# Points .env's two browser-facing URLs at this machine's current LAN address.
#
# Why this exists: `APP_URL` and `S3_ENDPOINT` both end up in URLs *the browser*
# fetches — the verification link in an email, and the signed photo URL the
# wardrobe redirects to (NFR-3.6 deliberately never proxies image bytes through
# the app). So they cannot say `localhost` when the browser is a phone, and
# they cannot say a stale address when DHCP moves this machine.
#
# Both have already broken once each: `localhost` made every photograph a
# broken-image icon on the phone, and a renewed lease (.21 -> .23) would have
# done it again. mDNS (`<host>.local`) would be the stable fix but does not
# resolve on this network.
set -euo pipefail
cd "$(dirname "$0")/.."

IP="$(ipconfig getifaddr en0 || true)"
[ -n "$IP" ] || { echo "use-lan-ip: no address on en0 — are you on wifi?" >&2; exit 1; }

sed -i.bak -E "s|^APP_URL=http://[0-9.]+:3000|APP_URL=http://${IP}:3000|" .env
sed -i.bak -E "s|^S3_ENDPOINT=http://[0-9.]+:3900|S3_ENDPOINT=http://${IP}:3900|" .env
rm -f .env.bak

echo "use-lan-ip: .env now points at ${IP}"
grep -E '^APP_URL|^S3_ENDPOINT' .env
echo
echo "Restart the app for it to take effect:  npm run dev:all"
echo "Then open from your phone:              http://${IP}:3000"
