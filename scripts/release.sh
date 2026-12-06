#!/usr/bin/env bash
# Cut a release: bump every version file in lockstep, commit, tag, push.
#
# Usage: scripts/release.sh <version>        e.g. scripts/release.sh 0.2.0
#        scripts/release.sh <version> --no-push   stop after the local commit and tag
#        scripts/release.sh <version> --no-wait   push the tag right after main
#        scripts/release.sh <version> --allow-unshipped   a stable version main has not shipped on Dev
#
# Two update tracks (RELEASING.md): a dev release `X.Y.Z-dev.N` goes to Dev
# installs as a GitHub prerelease with latest-dev.json; a stable `X.Y.Z`
# promotes what already shipped on Dev, so main must match the newest dev tag
# apart from version lines and CHANGELOG.md.
#
# It pushes the version bump to main first and waits for that commit's Dist
# prebuild (dist-cache.yml builds kybernd and kybern for every target) and CI.
# Pushing the tag then starts .github/workflows/release.yml, which publishes
# those prebuilt archives instead of compiling them, desktop.yml bundles them
# into Kybern GPUIX and writes latest.json, and dist creates the GitHub Release
# with all of it within about ten minutes. See RELEASING.md.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

VERSION="${1:-}"
PUSH=1
WAIT=1
ALLOW_UNSHIPPED=0
for arg in "${@:2}"; do
  case "$arg" in
    --no-push) PUSH=0 ;;
    --no-wait) WAIT=0 ;;
    --allow-unshipped) ALLOW_UNSHIPPED=1 ;;
    *) echo "unknown option $arg" >&2; exit 2 ;;
  esac
done
if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]]; then
  echo "usage: scripts/release.sh <major.minor.patch[-prerelease]> [--no-push]" >&2
  exit 2
fi
TAG="v$VERSION"

if [[ -n "$(git status --porcelain)" ]]; then
  echo "the working tree has uncommitted changes; commit or stash them first" >&2
  exit 1
fi
if [[ "$(git rev-parse --abbrev-ref HEAD)" != "main" ]]; then
  echo "release from main (currently on $(git rev-parse --abbrev-ref HEAD))" >&2
  exit 1
fi
if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then
  echo "tag $TAG already exists" >&2
  exit 1
fi

# A stable release promotes a build that Dev installs already run.
if [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$ALLOW_UNSHIPPED" == "0" ]]; then
  # Every listed tag is vX.Y.Z-dev.N, which version sort orders (dev.10 after dev.9).
  DEV_TAG="$(git tag --list 'v*-dev.*' --sort=-v:refname | head -1)"
  if [[ -z "$DEV_TAG" ]]; then
    echo "no dev release to promote; cut one first (scripts/release.sh $VERSION-dev.1) or pass --allow-unshipped" >&2
    exit 1
  fi
  UNSHIPPED="$(
    git diff --name-only "$DEV_TAG" HEAD -- . ':(exclude)Cargo.toml' ':(exclude)Cargo.lock' ':(exclude)CHANGELOG.md'
    # In the manifests only version lines may differ; a dependency change did not ship either.
    git diff -U0 "$DEV_TAG" HEAD -- Cargo.toml Cargo.lock | grep -E '^[-+][^-+]' | grep -vE '^[-+]version = "' | sed 's/^/  /' || true
  )"
  if [[ -n "$UNSHIPPED" ]]; then
    echo "main has changes that did not ship in $DEV_TAG:" >&2
    echo "$UNSHIPPED" >&2
    echo "cut a dev release from this commit first, or pass --allow-unshipped" >&2
    exit 1
  fi
  echo "==> promoting $DEV_TAG to the stable track"
fi

CURRENT="$(grep -m1 '^version = ' Cargo.toml | sed -E 's/.*"([^"]+)".*/\1/')"
echo "==> $CURRENT -> $VERSION"

# Cargo.toml [workspace.package]: every crate inherits it, and GPUIX's packaging
# reads it (the version its updater compares against latest.json).
VERSION="$VERSION" python3 - <<'PY'
import os, re
version = os.environ["VERSION"]

path = "Cargo.toml"
text = open(path).read()
text, n = re.subn(r'^version = "[^"]+"', f'version = "{version}"', text, count=1, flags=re.M)
assert n == 1, "workspace version not found in Cargo.toml"
open(path, "w").write(text)
PY
cargo update --workspace --offline >/dev/null 2>&1 || cargo update --workspace >/dev/null

git add Cargo.toml Cargo.lock
git commit -q -m "release: $TAG"
git tag -a "$TAG" -m "kybern $TAG"
echo "==> committed and tagged $TAG"

# Waits for main's run of a workflow on a commit; 0 when it succeeded.
wait_for_run() {
  local workflow="$1" sha="$2" deadline=$((SECONDS + 45 * 60)) line=""
  while (( SECONDS < deadline )); do
    line="$(gh run list --workflow "$workflow" --branch main --commit "$sha" --limit 1 \
      --json status,conclusion,url --jq '.[0] | "\(.status) \(.conclusion) \(.url)"' 2>/dev/null || true)"
    if [[ "$line" == completed\ success\ * ]]; then echo "    $workflow passed: ${line##* }"; return 0; fi
    if [[ "$line" == completed\ * ]]; then echo "    $workflow ended ${line#completed }" >&2; return 1; fi
    sleep 20
  done
  echo "    no finished $workflow run for $sha after 45 minutes" >&2
  return 1
}

if [[ "$PUSH" == "1" ]]; then
  git push origin main
  if [[ "$WAIT" == "1" ]] && command -v gh >/dev/null; then
    SHA="$(git rev-parse HEAD)"
    echo "==> waiting for main's Dist prebuild and CI on ${SHA:0:12} before pushing $TAG"
    if ! wait_for_run dist-cache.yml "$SHA"; then
      echo "==> no prebuilt archives: the release builds them itself (slower, same result)" >&2
    fi
    if ! wait_for_run ci.yml "$SHA"; then
      echo "CI did not pass on $SHA, so the release gate would refuse $TAG; fix main, then: git push origin $TAG" >&2
      exit 1
    fi
  fi
  git push origin "$TAG"
  echo "==> pushed; follow the release at https://github.com/Tresnanda/kybern/actions"
else
  echo "==> not pushed; run: git push origin main, wait for its Dist prebuild and CI, then: git push origin $TAG"
fi
