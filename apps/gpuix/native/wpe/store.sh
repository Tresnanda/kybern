#!/usr/bin/env bash
# The build store: builds too slow to redo when GitHub has evicted their
# Actions cache, each under its cache key on the maintainer's server. Holds
# every built WPE prefix (the wpe.tar.xz gpuix-wpe.yml caches) and the patched
# GPUIX addon's cargo output (.github/actions/gpuix-addon), so a release does
# not build them cold. On the server the key can only read a build's checksum
# and bytes and add a build once; an existing build is never replaced.
#
#   store.sh fetch <cache key> <file>    exits non-zero when there is no such build
#   store.sh upload <cache key> <file>
#   store.sh has <cache key>             exits non-zero when there is no such build
#
# Needs WPE_STORE_HOST (user@host), WPE_STORE_SSH_KEY and WPE_STORE_KNOWN_HOSTS.
# Runs on Linux, macOS and Git Bash on Windows.
set -euo pipefail

usage() {
  echo "usage: store.sh fetch|upload <cache key> <file> | has <cache key>" >&2
  exit 2
}
[[ $# -ge 2 ]] || usage
action=$1 name="$2.tar.xz" file=${3:-}
case "$action" in
  fetch|upload) [[ $# -eq 3 ]] || usage ;;
  has) [[ $# -eq 2 ]] || usage ;;
  *) usage ;;
esac
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
printf '%s\n' "$WPE_STORE_SSH_KEY" > "$work/key"
chmod 600 "$work/key"
printf '%s\n' "$WPE_STORE_KNOWN_HOSTS" > "$work/known_hosts"
store() {
  ssh -F /dev/null -i "$work/key" -o IdentitiesOnly=yes -o UserKnownHostsFile="$work/known_hosts" \
    -o StrictHostKeyChecking=yes -o BatchMode=yes -o ConnectTimeout=20 "$WPE_STORE_HOST" "$@"
}
# macOS has shasum but not always sha256sum.
sha256() {
  if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}

case "$action" in
  fetch)
    sum=$(store sha "$name")
    store get "$name" > "$file"
    echo "${sum%% *}  $file" | sha256 -c -
    ;;
  upload)
    store put "$name" < "$file"
    ;;
  has)
    [[ -n $(store sha "$name") ]]
    ;;
esac
