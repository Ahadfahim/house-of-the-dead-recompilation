#!/usr/bin/env bash
# Reproducible berrry-wine browser runtime for the original The House of the
# Dead (1998 PC). Entry points: scripts/build-runtime.sh and
# scripts/build-runtime.ps1. See docs/RUNTIME.md.
#
#   1. find the pinned upstream commit, without changing its working tree;
#   2. create a new, owned build worktree with LF endings and apply the patches;
#   3. install upstream's npm deps (no install scripts, no browser download);
#   4. build build/wine-assembly{,.compat}.wasm with upstream tools/build.sh;
#   5. build the TypeScript adapter and stage the static bundle in
#      runtime/dist (gitignored): berrry/, hod1/, demo/.
#
# Options:
#   --force-wasm   rebuild the wasm even when the stamp says it is current
#   --no-stage     stop after the wasm build
set -euo pipefail

FORCE_WASM=0
STAGE=1
for arg in "$@"; do
  case "$arg" in
    --force-wasm) FORCE_WASM=1 ;;
    --no-stage) STAGE=0 ;;
    -h|--help) sed -n '2,19p' "$0"; exit 0 ;;
    *) echo "build-runtime: unknown option $arg" >&2; exit 2 ;;
  esac
done

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
SUB_REL="runtime/berrry/upstream"
VENDOR_SUB="$ROOT/$SUB_REL"
PATCHES="$HERE/patches"
DIST="$ROOT/runtime/dist"
WORK_ROOT="$HERE/.build"
log() { printf '[build-runtime] %s\n' "$*"; }
die() { printf '[build-runtime] ERROR: %s\n' "$*" >&2; exit 1; }

command -v git >/dev/null || die "git is required"
command -v node >/dev/null || die "Node.js is required (>= 20)"
command -v npm >/dev/null || die "npm is required"
cd "$ROOT"

# ---- 1. submodule at the pinned commit, LF only ----------------------------
PIN="$(git ls-files -s -- "$SUB_REL" | awk '$1 == "160000" { print $2 }')"
[ -n "$PIN" ] || die "$SUB_REL is not a submodule in the index"
if [ ! -e "$VENDOR_SUB/.git" ]; then
  if [ -d "$VENDOR_SUB" ] && [ -n "$(ls -A "$VENDOR_SUB")" ]; then
    die "$SUB_REL has files but no Git metadata; preserve them and initialise the submodule separately"
  fi
  log "initialising $SUB_REL (shallow) at $PIN"
  git -c core.autocrlf=false -c core.eol=lf submodule update --init --depth 1 -- "$SUB_REL"
fi
if ! git -C "$VENDOR_SUB" cat-file -e "$PIN^{commit}" 2>/dev/null; then
  log "fetching pinned commit $PIN"
  git -C "$VENDOR_SUB" fetch --depth 1 origin "$PIN"
fi
mkdir -p "$WORK_ROOT"
rm -rf "$WORK_ROOT"/berrry-* "$HERE/.scratch-integration"
git -C "$VENDOR_SUB" worktree prune
SUB="$WORK_ROOT/upstream-worktree"
if [ ! -e "$SUB/.git" ]; then
  rm -rf "$SUB"
  log "creating owned build worktree $SUB at $PIN; $SUB_REL is left untouched"
  git -C "$VENDOR_SUB" -c core.autocrlf=false -c core.eol=lf worktree add -q --detach "$SUB" "$PIN"
else
  log "resetting owned build worktree $SUB to $PIN; $SUB_REL is left untouched"
fi
git -C "$SUB" config core.autocrlf false
git -C "$SUB" config core.eol lf
git -C "$SUB" checkout -f -q --detach "$PIN"
git -C "$SUB" reset -q --hard "$PIN"
git -C "$SUB" clean -fdq
# A global Windows core.autocrlf setting must not corrupt the source bytes that
# berrry's provenance gate hashes. Refuse a bad checkout before patching it.
if git -C "$SUB" ls-files --eol | awk -F'\t' '$1 ~ /^i\/lf / && $1 ~ / w\/crlf / { bad=1 } END { exit !bad }'; then
  die "owned build checkout has CRLF source files; configure Git for LF and rerun"
fi

# ---- 2. patch series --------------------------------------------------------
PATCH_IDS=()
while IFS= read -r line || [ -n "$line" ]; do
  line="${line%$'\r'}"
  case "$line" in ''|'#'*) continue ;; esac
  [ -f "$PATCHES/$line" ] || die "series names a missing patch: $line"
  log "applying $line"
  git -C "$SUB" apply --whitespace=nowarn "$PATCHES/$line"
  PATCH_IDS+=("$line")
done < "$PATCHES/series"

# berrry's callback-ownership census pins file hashes; re-seal the entries of
# files the series touched when only the hash moved (runtime/berrry/tools).
mapfile -t touched < <(git -C "$SUB" diff --name-only "$PIN"; git -C "$SUB" ls-files --others --exclude-standard)
node "$HERE/tools/reseal-census.cjs" "$SUB" "${touched[@]}"

# ---- 3. upstream npm deps ---------------------------------------------------
lock_sum="$(node -e "process.stdout.write(require('crypto').createHash('sha256').update(require('fs').readFileSync(process.argv[1])).digest('hex'))" "$SUB/package-lock.json")"
if [ "$(cat "$SUB/node_modules/.hod1-lock-sha256" 2>/dev/null || true)" != "$lock_sum" ]; then
  log "installing berrry npm deps (npm ci --ignore-scripts, PUPPETEER_SKIP_DOWNLOAD=1)"
  (cd "$SUB" && PUPPETEER_SKIP_DOWNLOAD=1 npm ci --ignore-scripts --no-audit --no-fund)
  printf '%s' "$lock_sum" > "$SUB/node_modules/.hod1-lock-sha256"
else
  log "berrry npm deps current"
fi

# ---- 4. wasm ----------------------------------------------------------------
# The stamp covers the pin and every applied patch's bytes plus build tools, so
# a series or build-script change always rebuilds; an unchanged series reuses
# the last build.
stamp="$(cd "$PATCHES" && node -e "
  const c = require('crypto'), fs = require('fs');
  const h = c.createHash('sha256').update(process.argv[1]);
  for (const p of process.argv.slice(2)) h.update(p).update(fs.readFileSync(p));
  process.stdout.write(h.digest('hex'));" "$PIN" "${PATCH_IDS[@]}" \
  "$HERE/tools/reseal-census.cjs" "$HERE/tools/reset-dist.cjs" "$HERE/tools/stage-bundle.cjs" "$HERE/build.sh")"
if [ "$FORCE_WASM" = 1 ] || [ ! -f "$SUB/build/wine-assembly.wasm" ] || \
   [ ! -f "$SUB/build/wine-assembly.compat.wasm" ] || \
   [ "$(cat "$SUB/build/.hod1-stamp" 2>/dev/null || true)" != "$stamp" ]; then
  log "building wasm (upstream tools/build.sh)"
  rm -f "$SUB/build/.hod1-stamp"
  (cd "$SUB" && bash tools/build.sh)
  printf '%s' "$stamp" > "$SUB/build/.hod1-stamp"
else
  log "wasm current for this pin and patch series"
fi

[ "$STAGE" = 1 ] || { log "done (--no-stage)"; exit 0; }

# ---- 5. adapter + static bundle ---------------------------------------------
RT="$ROOT/runtime"
rt_sum="$(node -e "process.stdout.write(require('crypto').createHash('sha256').update(require('fs').readFileSync(process.argv[1])).digest('hex'))" "$RT/package-lock.json")"
if [ "$(cat "$RT/node_modules/.hod1-lock-sha256" 2>/dev/null || true)" != "$rt_sum" ]; then
  log "installing runtime npm deps (typescript, playwright-core; no browsers)"
  (cd "$RT" && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --ignore-scripts --no-audit --no-fund)
  printf '%s' "$rt_sum" > "$RT/node_modules/.hod1-lock-sha256"
fi
log "compiling the hod1 adapter (tsc)"
node "$HERE/tools/reset-dist.cjs" "$DIST"
(cd "$RT" && node node_modules/typescript/bin/tsc -p hod1/tsconfig.json)
log "staging runtime/dist"
node "$HERE/tools/stage-bundle.cjs" --upstream "$SUB" --dist "$DIST" --pin "$PIN" \
  --patches "$PATCHES" "${PATCH_IDS[@]}"
log "done: runtime/dist ($(du -sh "$DIST" 2>/dev/null | cut -f1))"
