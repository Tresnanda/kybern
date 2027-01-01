#!/usr/bin/env bash
# Kybern from this checkout with an app, a daemon and a data folder of its own, to try phones on a real Mac (or PC):
#
#   scripts/phones/try-on-mac.sh
#
# It never talks to an installed Kybern and doesn't touch ~/.kybern. Simulators are the computer's own, so the ones in use show up
# too. Agents use the sign-ins this computer has. Everything ends when the window is closed; the data folder is named then.
set -euo pipefail
cd "$(dirname "$0")/../.."
root=$PWD port=${PHONES_TRY_PORT:-4299} shop=${PHONES_TRY_SHOP_PORT:-5180}
export CARGO_TARGET_DIR="$root/target" CARGO_INCREMENTAL=0
unset KYBERN_URL KYBERN_TOKEN KYBERN_THREAD_ID KYBERN_ADVERTISE_URL

[ -d apps/gpuix/node_modules ] || (cd apps/gpuix && pnpm install --frozen-lockfile)
ls apps/gpuix/native/build/*.node >/dev/null 2>&1 || (cd apps/gpuix && native/update.sh)
cargo build -p kybern

data=${PHONES_TRY_DATA:-$(mktemp -d "${TMPDIR:-/tmp}/kybern-phones.XXXXXX")}
case "$data" in "$HOME/.kybern"*) echo "Choose another folder than ~/.kybern." >&2; exit 1 ;; esac
export KYBERN_DATA_DIR=$data KYBERN_CLIENT_CONFIG_DIR="$data/client-config" KYBERN_GPUIX_CREDENTIALS_DIR="$data/client-config"
mkdir -p "$KYBERN_CLIENT_CONFIG_DIR" "$data/shop"
echo '{"choice":"later"}' > "$KYBERN_CLIENT_CONFIG_DIR/network-intro.json"

# A page with a mistake in it, for an agent to find on a phone.
cat > "$data/shop/index.html" <<'PAGE'
<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Acme Shop</title>
<style>body{font:17px/1.5 system-ui;margin:20px}button{font:inherit;padding:10px 16px}input{font:inherit;width:100%}</style>
<h1>Acme Shop</h1><p>Canvas tote <button data-price="24">Add tote</button></p><p>Enamel mug <button data-price="14">Add mug</button></p>
<p id="bag">Your bag is empty</p><input placeholder="Note">
<script>let total=0,n=0;document.querySelectorAll('button').forEach(b=>b.onclick=()=>{n++;total+=b.dataset.price;bag.textContent=`${n} in your bag, $${total}`})</script>
PAGE

RUST_LOG=${RUST_LOG:-info,kybern::phones=debug} "$CARGO_TARGET_DIR/debug/kybernd" --data-dir "$data" --port "$port" > "$data/kybernd.log" 2>&1 & daemon=$!
python3 -m http.server "$shop" --bind 127.0.0.1 --directory "$data/shop" > /dev/null 2>&1 & page=$!
trap 'kill $daemon $page 2>/dev/null || true; wait 2>/dev/null || true; echo "Log: $data/kybernd.log"; echo "Delete when done: $data"' EXIT
for _ in $(seq 100); do [ -s "$data/daemon.token" ] && [ -s "$data/daemon.port" ] && break; kill -0 $daemon 2>/dev/null || { tail -5 "$data/kybernd.log" >&2; exit 1; }; sleep 0.1; done
"$CARGO_TARGET_DIR/debug/kybern" --data-dir "$data" projects add "$data/shop" > /dev/null

echo "Shop: http://localhost:$shop   Data: $data"
cd apps/gpuix && bun src/main.tsx
