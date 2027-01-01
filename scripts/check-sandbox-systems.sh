#!/usr/bin/env bash
# Each system of a sandbox on a real instabox account: a chat with Claude Code in a new box, what the box has, sleep, wake with the
# files still there, delete. The systems run side by side, on a Kybern of their own with a made-up project, and every box is
# deleted at the end, also after a failure. Costs a few cents. Needs jq and `cargo build -p kybern`.
#
#   INSTABOX_KEY=ibk_… CLAUDE_TOKEN="$(claude setup-token …)" scripts/check-sandbox-systems.sh [standard omarchy t3os android]
#
# Boxes run the released Kybern of this version. For this checkout's own, put `kybern-x86_64-unknown-linux-musl.tar.xz` and its
# `.sha256` at an https address the box can reach and set KYBERN_BOX_DAEMON_URL to that folder.
set -uo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
bin="${KYBERN_BIN:-${CARGO_TARGET_DIR:-$root/target}/debug}"
size="${SIZE:-4x8}" port="${PORT:-4397}"
: "${INSTABOX_KEY:?set it to an instabox API key}" "${CLAUDE_TOKEN:?set it to a token of claude setup-token}"
systems=("$@"); [ $# -gt 0 ] || systems=(standard omarchy t3os android)

dir="$(mktemp -d)"; project="$dir/try-systems"
k() { "$bin/kybern" --data-dir "$dir/data" "$@"; }
boxes() { k --json sandboxes list | jq -r '.sandboxes[] | "\(.box_id) \(if .prepared then "template" elif .ahead then "ahead" else "thread" end) \(.used_by[0].thread_id // "-")"'; }
clean() {
  trap - EXIT INT TERM
  echo "Deleting what is left…"
  for _ in $(seq 1 30); do
    left="$(boxes 2>/dev/null)"; [ -n "$left" ] || break
    while read -r box kind thread; do
      case "$kind" in
        template) k sandboxes delete-template "$box" ;;
        ahead) k sandboxes delete "$box" ;;
        *) k sandbox delete "$thread" --shared ;;
      esac >/dev/null 2>&1 </dev/null
    done <<<"$left"
    sleep 5
  done
  if [ -n "${left:-}" ]; then echo "STILL THERE, delete at https://dashboard.instabox.sh: $left"; echo "Kybern's log: $dir/daemon.log"; kill "$daemon"; exit 1; fi
  kill "$daemon"; rm -rf "$dir"
  echo "Every sandbox is deleted."
}

mkdir -p "$project"
git -C "$project" init -q -b main
echo "# Made to try sandboxes" >"$project/README.md"
git -C "$project" add README.md
git -C "$project" -c user.name=Kybern -c user.email=kybern@example.com commit -qm "Start"
"$bin/kybernd" --data-dir "$dir/data" --port "$port" >"$dir/daemon.log" 2>&1 &
daemon=$!
trap 'clean; exit 1' EXIT INT TERM
for _ in $(seq 1 50); do k info >/dev/null 2>&1 && break; sleep 0.2; done
k projects add "$project" >/dev/null || exit 1
printf %s "$INSTABOX_KEY" | k sandboxes connect instabox || exit 1
printf %s "$CLAUDE_TOKEN" | k sandboxes sign-ins set-key claude-code || exit 1
k sandboxes github set off >/dev/null
echo; k sandboxes services; k sandboxes sizes instabox; echo

# box THREAD FIELD
box() { k --json threads | jq -r --arg id "$1" --arg field "$2" '.threads[] | select(.id == $id) | if $field == "status" then .status else .sandbox[$field] // "" end'; }
# until_stage THREAD STAGE SECONDS: prints each step with the seconds it began at.
until_stage() {
  local from=$SECONDS last="" now
  while [ $((SECONDS - from)) -lt "$3" ]; do
    now="$(box "$1" stage)"
    [ "$now" != starting ] || now="starting: $(box "$1" step)"
    if [ "$now" != "$last" ]; then printf '  %3ss  %s\n' $((SECONDS - from)) "$now"; last="$now"; fi
    # A short turn can be over between two looks.
    [ "$2/$now" != working/idle ] || return 0
    case "$now" in "$2") return 0 ;; failed) k --json threads | jq -r --arg id "$1" '.threads[] | select(.id == $id) | .sandbox.problem | "  \(.title): \(.hint)\n  \(.detail)"'; return 1 ;; esac
    sleep 1
  done
  echo "  no $2 after $3 s"; return 1
}
# answered THREAD TEXT SECONDS: an answer of the agent has the text.
answered() {
  local from=$SECONDS
  while [ $((SECONDS - from)) -lt "$3" ]; do
    k --json show "$1" 2>/dev/null | jq -e --arg text "$2" '[.. | objects | select(.role? == "assistant") | .text? // ""] | any(contains($text))' >/dev/null && return 0
    [ "$(box "$1" stage)" != failed ] || return 1
    sleep 2
  done
  echo "  no answer with $2 after $3 s"; return 1
}
# try SYSTEM
try() {
  local system="$1" id wants
  case "$system" in omarchy) wants='ID=arch' ;; t3os) wants='ID=ubuntu' ;; *) wants='ID=debian' ;; esac
  local look='. /etc/os-release; echo "ID=$ID"; for t in git gh node npm curl jq unzip python3; do command -v $t >/dev/null && echo "has-$t" || echo "LACKS-$t"; done; echo kept > proof.txt'
  [ "$system" != android ] || look="$look; sleep 25; adb connect 127.0.0.1:5555 >/dev/null; adb shell getprop ro.build.version.release | sed 's/^/ANDROID=/'"
  local tools=''; [ "$system" != android ] || tools=' Before that word, write PHONE-TOOLS=yes if you have a tool whose name ends in phone_open, else PHONE-TOOLS=no.'
  id="$(k new -p "$project" --sandbox instabox --new-sandbox --size "$size" --system "$system" --mode full-access --detach \
    "Run this one command in a shell and answer with exactly what it prints, then the word FINISHED.$tools The command: $look")" || return 1
  id="$(grep -oE '[0-9a-f]{8}-[0-9a-f-]{27}' <<<"$id" | head -1)"
  echo "$system: thread $id"
  until_stage "$id" working 900 && answered "$id" FINISHED 300 || return 1
  local said; said="$(k --json show "$id" | jq -r '[.. | objects | select(.role? == "assistant") | .text? // ""] | join("\n")')"
  grep -E 'ID=|LACKS-|ANDROID=' <<<"$said" | sed 's/^/  /'
  grep -q "$wants" <<<"$said" || { echo "  expected $wants"; return 1; }
  ! grep -q LACKS- <<<"$said" || return 1
  [ "$system" != android ] || grep -q 'ANDROID=[0-9]' <<<"$said" || { echo "  no phone"; return 1; }
  [ "$system" != android ] || grep -q 'PHONE-TOOLS=yes' <<<"$said" || { echo "  the agent has no phone tools"; return 1; }
  local stored; stored="$(box "$id" system)"
  [ "${stored:-standard}" = "$system" ] || { echo "  Kybern has it as ${stored:-standard}"; return 1; }
  for _ in $(seq 1 60); do [ "$(box "$id" status)" = idle ] && break; sleep 1; done
  echo "  sleep"; k sandbox sleep "$id" >/dev/null && until_stage "$id" asleep 180 || return 1
  echo "  wake"; k send --detach "$id" "Run \`cat proof.txt\` and answer with what it prints and the word AWAKE." >/dev/null || return 1
  until_stage "$id" working 300 && answered "$id" AWAKE 180 || return 1
  k --json show "$id" | jq -e '[.. | objects | select(.role? == "assistant") | .text? // ""] | any(contains("kept") and contains("AWAKE"))' >/dev/null || { echo "  proof.txt is lost"; return 1; }
  for _ in $(seq 1 60); do [ "$(box "$id" status)" = idle ] && break; sleep 1; done
  echo "  delete"; k sandbox delete "$id" >/dev/null && until_stage "$id" deleted 180
}

running=()
for system in "${systems[@]}"; do try "$system" >"$dir/$system.log" 2>&1 & running+=($!); done
failed=0
for i in "${!systems[@]}"; do
  if wait "${running[$i]}"; then result=PASS; else result=FAIL; failed=1; fi
  cat "$dir/${systems[$i]}.log"; echo "$result ${systems[$i]}"; echo
done
clean
exit $failed
