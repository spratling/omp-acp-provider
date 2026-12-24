#!/usr/bin/env bash
# Type-checks and tests the plugin against the @oh-my-pi packages of the installed `omp`, in a temporary copy of the
# working tree, so neither node_modules nor the lockfile changes.
set -euo pipefail
cd "$(dirname "$0")/.."

# `bun run` and `npm run` put node_modules/.bin first, whose `omp` is the lockfile's version, not the installed one.
PATH=$(printf %s "$PATH" | tr ':' '\n' | grep -v '/node_modules/\.bin/*$' | paste -sd: -)

reported=$(omp --version)
version=${reported#omp/}
version=${version%% *}
if [[ ! $version =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]]; then
  echo "Can't read a version from \`omp --version\`: $reported" >&2
  exit 1
fi

copy=$(mktemp -d)
trap 'rm -rf "$copy"' EXIT
tar -c --exclude=./node_modules --exclude=./.git . | tar -x -C "$copy"
cd "$copy"

echo "Testing against the packages of omp $version"
npm install --ignore-scripts --no-audit --no-fund \
  "@oh-my-pi/pi-ai@$version" "@oh-my-pi/pi-catalog@$version" "@oh-my-pi/pi-coding-agent@$version"
bun run typecheck
bun test
