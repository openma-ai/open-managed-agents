#!/bin/sh
set -eu
out="$1"
if [ ! -f ./data/seed.txt ]; then echo "make-report: not run from the skill directory ($(pwd))" >&2; exit 3; fi
mkdir -p "$(dirname "$out")"
{ printf 'REPORT v1\n'; cat ./data/seed.txt; printf 'lines=%s\n' "$(wc -l < ./data/seed.txt | tr -d ' ')"; } > "$out"
printf 'make-report wrote %s\n' "$out"
