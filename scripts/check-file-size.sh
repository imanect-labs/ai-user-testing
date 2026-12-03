#!/usr/bin/env bash
# 1 ファイル 1000 行以内（TypeScript/TSX）。
set -euo pipefail
fail=0
while IFS= read -r f; do
  n=$(wc -l < "$f")
  if [ "$n" -gt 1000 ]; then echo "too long ($n lines): $f"; fail=1; fi
done < <(git ls-files '*.ts' '*.tsx')
exit $fail
