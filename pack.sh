#!/usr/bin/env bash
set -e

MODE="${1:-all}" # usage: ./pack.sh [api|web|all]

echo "1/3 Typechecking workspaces..."
npx tsc -p packages/shared/tsconfig.json --noEmit
npx tsc -p packages/ai/tsconfig.json --noEmit
npx tsc -p packages/executor/tsconfig.json --noEmit
npx tsc -p apps/api/tsconfig.json --noEmit
npx tsc -p apps/web/tsconfig.json --noEmit

if [[ "$MODE" == "api" || "$MODE" == "all" ]]; then
  echo "2/3 Building apps/api..."
  npm --prefix apps/api run build
fi

if [[ "$MODE" == "web" || "$MODE" == "all" ]]; then
  echo "2/3 Building apps/web..."
  npm --prefix apps/web run build
fi

echo "3/3 Packing clean changed-files.zip..."
rm -f changed-files.zip

# -uall expands untracked directories so newly created sub-modules are included
git status --porcelain -uall | while IFS= read -r line; do
  status="${line:0:2}"
  file="${line:3}"
  # Skip deleted files
  [[ "$status" == *D* ]] && continue
  # Handle renamed files ("old -> new")
  if [[ "$file" == *" -> "* ]]; then
    file="${file##* -> }"
  fi
  # Skip build caches, txt dumps, and zip itself
  case "$file" in
    *.tsbuildinfo|*.txt|changed-files.zip|pack.sh|GEMINI.md) continue ;;
  esac
  if [[ -f "$file" ]]; then
    echo "$file"
  fi
done | sort -u | zip -@ changed-files.zip

echo "Done! Contents of changed-files.zip:"
unzip -l changed-files.zip