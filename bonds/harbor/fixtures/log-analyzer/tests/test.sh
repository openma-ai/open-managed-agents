#!/bin/sh
set -eu
LOG_DIR="${HARBOR_VERIFIER_LOG_DIR:-/logs/verifier}"
mkdir -p "$LOG_DIR"

if [ -f summary.json ] && grep -Eq '"error_count"[[:space:]]*:[[:space:]]*3' summary.json; then
  echo '{"reward": 1.0}' > "$LOG_DIR/reward.json"
  echo '1.0' > "$LOG_DIR/reward.txt"
  echo "PASS: summary.json reports error_count=3"
  exit 0
else
  echo '{"reward": 0.0}' > "$LOG_DIR/reward.json"
  echo '0.0' > "$LOG_DIR/reward.txt"
  echo "FAIL: summary.json missing or wrong error_count"
  exit 1
fi
