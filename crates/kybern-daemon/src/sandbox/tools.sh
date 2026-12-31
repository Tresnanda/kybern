# What agents and Kybern need in a sandbox, for a system that doesn't come with all of it (`systems.rs`). Run by the home
# machine as `sh -c`, again after each change of its mark. Quick when nothing is missing.
#
# $1 Node.js version, $2 and $3 its SHA-256 for x86_64 and arm64; $4, $5 and $6 the same for the GitHub CLI.
#
# Node.js and gh are the makers' own builds of one version, in this user's folder: a system that rolls (Arch) has another
# version every week, and installing one of its packages alone can want libraries that only a full update brings. What
# the system has already is left alone and used.
set -eu
bin="$HOME/.local/bin"; ours="$HOME/.local/share/kybern"
# Where t3os keeps Node.js and its package managers. After the usual folders, as for the box daemon (`agent_apps::FOLDERS_AFTER`).
PATH="$bin:$PATH:$HOME/.local/share/vite-plus/bin:$HOME/.vite-plus/bin:$HOME/.local/share/pnpm/bin"
export PATH
mkdir -p "$bin" "$ours"
has() { command -v "$1" >/dev/null 2>&1; }

# Only what is missing, from the system's own packages.
packages() {
  if has pacman; then
    # From the list that came with the system; only when that is out of date, or not there, a new one. Never a full update.
    sudo -n pacman -S --needed --noconfirm "$@" || sudo -n pacman -Sy --needed --noconfirm "$@"
  elif has apt-get; then
    sudo -n apt-get update -qq && sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$@"
  else
    echo "This system has neither pacman nor apt-get." >&2; return 5
  fi
}
missing=""
for tool in git curl jq unzip xz python3; do
  has "$tool" && continue
  case "$tool" in
    xz) if has apt-get; then missing="$missing xz-utils"; else missing="$missing xz"; fi ;;
    python3) if has apt-get; then missing="$missing python3"; else missing="$missing python"; fi ;;
    *) missing="$missing $tool" ;;
  esac
done
# shellcheck disable=SC2086 # one word for each package
[ -z "$missing" ] || packages $missing >&2

stage="$(mktemp -d "$ours/new.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
# get ADDRESS SHA256: the archive's one folder becomes $stage/out.
get() {
  curl --connect-timeout 15 --max-time 200 --retry 2 -fsSL "$1" -o "$stage/archive"
  [ "$(sha256sum "$stage/archive" | cut -d ' ' -f 1)" = "$2" ] || { echo "The download of ${1##*/} didn't match its checksum." >&2; exit 4; }
  rm -rf "$stage/out"; mkdir "$stage/out"
  tar -xf "$stage/archive" -C "$stage/out" --strip-components=1
}
case "$(uname -m)" in
  x86_64|amd64) node_arch=x64; node_sum="$2"; gh_arch=amd64; gh_sum="$5" ;;
  aarch64|arm64) node_arch=arm64; node_sum="$3"; gh_arch=arm64; gh_sum="$6" ;;
  *) echo "Kybern has no tools for $(uname -m) processors." >&2; exit 3 ;;
esac

# The same least version as for Pi (`agent_apps::NODE`). A command that is there and doesn't run, such as the stand-in of a
# version manager, counts as missing.
node_works() {
  has npm && node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 19) ? 0 : 1)' >/dev/null 2>&1 &&
    npm --version >/dev/null 2>&1
}
if ! node_works; then
  get "https://nodejs.org/dist/v$1/node-v$1-linux-$node_arch.tar.xz" "$node_sum"
  rm -rf "$ours/node"; mv "$stage/out" "$ours/node"
  for tool in node npm npx; do ln -sfn "$ours/node/bin/$tool" "$bin/$tool"; done
  node_works || { echo "Node.js $1 doesn't run in this sandbox." >&2; exit 5; }
fi
# `npm install -g` works without root and puts commands where they are found.
prefix="$(npm prefix -g 2>/dev/null || true)"
if [ -z "$prefix" ] || [ "$prefix" = "$ours/node" ] || ! [ -w "$prefix/bin" ] || { [ -e "$prefix/lib/node_modules" ] && ! [ -w "$prefix/lib/node_modules" ]; }; then
  npm config set prefix "$HOME/.local" --location=user
fi

if ! gh --version >/dev/null 2>&1; then
  get "https://github.com/cli/cli/releases/download/v$4/gh_$4_linux_$gh_arch.tar.gz" "$gh_sum"
  mv -f "$stage/out/bin/gh" "$bin/gh"
fi
echo ready
