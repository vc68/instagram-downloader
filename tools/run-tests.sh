#!/usr/bin/env bash
# 一键跑全部离线测试。用法： bash tools/run-tests.sh
set -u

NODE="${NODE:-node}"
DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DIR"

total_fail=0

echo "==================================================="
echo " 语法检查"
echo "==================================================="
for f in src/*.js; do
  printf "  %-22s " "$f"
  if out=$("$NODE" --check "$f" 2>&1) && [ -z "$out" ]; then
    echo "OK"
  else
    echo "FAIL"
    echo "$out" | head -10
    total_fail=$((total_fail + 1))
  fi
done

for t in tools/test-extract.mjs tools/test-job.mjs tools/test-like.mjs; do
  echo
  echo "==================================================="
  echo " $t"
  echo "==================================================="
  "$NODE" "$t" || total_fail=$((total_fail + 1))
done

echo
if [ "$total_fail" -eq 0 ]; then
  echo "全部通过 ✔"
else
  echo "有 $total_fail 项未通过 ✘"
fi
exit "$total_fail"
