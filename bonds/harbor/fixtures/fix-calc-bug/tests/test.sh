#!/bin/sh
set -eu
LOG_DIR="${HARBOR_VERIFIER_LOG_DIR:-/logs/verifier}"
mkdir -p "$LOG_DIR"

RES1="$(sh calc.sh 6 7 | tr -d '[:space:]')"
RES2="$(sh calc.sh 9 8 | tr -d '[:space:]')"
ANS="$(cat answer.txt 2>/dev/null | tr -d '[:space:]' || true)"

if [ "$RES1" = "42" ] && [ "$RES2" = "72" ] && [ "$ANS" = "42" ]; then
  echo '{"reward": 1.0}' > "$LOG_DIR/reward.json"
  echo '1.0' > "$LOG_DIR/reward.txt"
  echo "PASS: calc.sh(6,7)=42, calc.sh(9,8)=72, answer.txt=42"
  exit 0
else
  echo '{"reward": 0.0}' > "$LOG_DIR/reward.json"
  echo '0.0' > "$LOG_DIR/reward.txt"
  echo "FAIL: got RES1=$RES1 RES2=$RES2 ANS=$ANS"
  exit 1
fi
