#!/usr/bin/env bash
# Shows what Flower Care sensors broadcast.
#   ./scripts/inspect.sh              list sensors in range
#   ./scripts/inspect.sh <MAC>        show one sensor's broadcasts
# It only listens, so the collector can keep running. Saves the output to
# data/inspect-<MAC>.txt.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

npm run build --silent
mac="${1:-}"
out="data/inspect-${mac//:/}.txt"
[[ -n "$mac" ]] || out="data/inspect-scan.txt"
mkdir -p data

node dist/src/tools/inspect.js "$@" 2>&1 | tee "$out"
echo "Saved to $out"
