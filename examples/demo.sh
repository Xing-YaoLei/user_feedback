#!/usr/bin/env bash
# Call examples for the CODE-007 mask analysis component (mask7).
#
# Demonstrates both contracts against (a) hand-built masks and (b) the
# offline generators shipped under sample/. Requires clang++ and Python 3
# (the generators use only the standard library).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
PY="${PYTHON:-/opt/homebrew/bin/python3}"
if ! command -v "$PY" >/dev/null 2>&1; then PY="python3"; fi
CXX="${CXX:-clang++}"
BIN="$ROOT/build/mask7"

mkdir -p "$ROOT/build"
echo "== building mask7 (C++17, release) =="
"$CXX" -std=c++17 -O3 -DNDEBUG -Wall -Wextra \
  "$ROOT/src/main.cpp" "$ROOT/src/mask_core.cpp" -o "$BIN"

echo
echo "== base contract: corner staircase, mode 8 =="
echo "input (3x4, three pixels on a diagonal; corner-only contacts):"
printf '3 4 8\n1 0 1\n1 1 2\n1 2 3\n' | sed 's/^/  /'
echo "output (one 8-component: first=0 area=3 perimeter=12):"
printf '3 4 8\n1 0 1\n1 1 2\n1 2 3\n' | "$BIN" base | sed 's/^/  /'

echo
echo "== base contract: provided contrast sample (mode 8) =="
echo "command: python3 sample/samples.py 7 contrast | mask7 base"
"$PY" "$ROOT/sample/samples.py" 7 contrast | "$BIN" base | sed 's/^/  /'

echo
echo "== revision contract: provided contrast JSON (3 branched versions) =="
echo "command: python3 sample/rounds.py 7 contrast | mask7 rev"
"$PY" "$ROOT/sample/rounds.py" 7 contrast | "$BIN" rev | sed 's/^/  /'

echo
echo "== done =="
