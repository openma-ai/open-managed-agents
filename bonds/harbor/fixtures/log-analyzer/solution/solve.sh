#!/bin/sh
set -eu
CNT="$(grep -c 'ERROR' events.log || true)"
printf '{"error_count": %s}\n' "$CNT" > summary.json
