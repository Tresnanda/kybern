#!/usr/bin/env bun
// Contact sheets of a pass's blocks, light and dark, drawn by the desktop renderer, with the prompt under each block.
//
//   bun scripts/ui-eval/gallery.mjs <passDir>... [--out <dir>] [--theme light|dark|both] [--display :N]
//
// A pass must have been scored (`blocks/index.json`). Sheets go to <passDir>/sheets, or beside the first pass for several.
// It needs GPUIX's dependencies and the patched addon (`apps/gpuix/native/build`, or NAPI_RS_NATIVE_LIBRARY_PATH). On Linux it
// opens a virtual desktop of its own with `screen-relay` when that is installed and closes it after; `--display` or a machine
// without it uses the display you have.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const gpuix = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../apps/gpuix");
const argv = process.argv.slice(2);
const flag = (name) => {
  const at = argv.indexOf(name);
  return at < 0 ? null : argv.splice(at, 2)[1];
};
const theme = flag("--theme") ?? "both";
const wanted = flag("--display");
const outFlag = flag("--out");
if (!argv.length) {
  console.error("usage: bun scripts/ui-eval/gallery.mjs <passDir>... [--out <dir>] [--theme light|dark|both] [--display :N]");
  process.exit(2);
}
const passes = argv.map((dir) => path.resolve(dir));
const out = path.resolve(outFlag ?? (passes.length === 1 ? path.join(passes[0], "sheets") : path.join(path.dirname(passes[0]), "sheets")));

const blocks = passes.flatMap((dir) => {
  const index = path.join(dir, "blocks/index.json");
  if (!fs.existsSync(index)) throw new Error(`${dir} has not been scored: bun scripts/ui-eval/score.mjs ${dir}`);
  const list = JSON.parse(fs.readFileSync(index, "utf8"));
  const more = (b) => list.some((o) => o !== b && o.harness === b.harness && o.prompt === b.prompt);
  return list.map((b) => ({
    caption: [`${b.prompt}${more(b) ? ` #${b.index + 1}` : ""}`, b.harness, ...(passes.length > 1 ? [path.basename(dir)] : [])].join(" · "),
    source: fs.readFileSync(path.join(dir, b.file), "utf8"),
  }));
});
if (!blocks.length) throw new Error("no blocks in these passes");
fs.mkdirSync(out, { recursive: true });

// The window manager keeps a window inside its screen: the screen has room for a whole sheet (ui-sheet-shots.ts).
const relay = (...args) => spawnSync("screen-relay", args, { encoding: "utf8", env: { ...process.env, SCREEN_RELAY_RESOLUTION: "1600x3200" } });
async function freePort() {
  for (let port = 8081; port <= 8099; port++) {
    const free = await new Promise((resolve) => {
      const server = net.createServer().once("error", () => resolve(false)).listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
    });
    if (free) return port;
  }
  throw new Error("no free port from 8081 to 8099 for a virtual desktop");
}

/** A desktop of our own: what to add to a window's environment, and how to end it. */
async function desktop() {
  if (wanted) return { env: { DISPLAY: wanted, WAYLAND_DISPLAY: "" }, close() {} };
  if (process.platform !== "linux" || relay("--version").status !== 0) return { env: {}, close() {} };
  const name = `ui-eval-${process.pid}`;
  const up = relay("up", "-d", "--yes", "--name", name, "--port", String(await freePort()));
  if (up.status !== 0) throw new Error(`could not open a virtual desktop: ${up.stderr.trim()}`);
  const close = () => {
    relay("down", "--name", name);
    fs.rmSync(path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local/state"), "screen-relay", name), { recursive: true, force: true });
  };
  // Only programs it starts know its display and X authority: ask one.
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ui-eval-")), "env");
  relay("run", "--name", name, "--", "sh", "-c", `env > '${file}.part' && mv '${file}.part' '${file}'`);
  for (let i = 0; i < 100 && !fs.existsSync(file); i++) await new Promise((r) => setTimeout(r, 100));
  const env = fs.existsSync(file) ? Object.fromEntries(fs.readFileSync(file, "utf8").split("\n").flatMap((l) => (/^(DISPLAY|XAUTHORITY)=/.test(l) ? [[l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]] : []))) : {};
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
  if (!env.DISPLAY) {
    close();
    throw new Error("the virtual desktop did not say which display it is");
  }
  return { env: { ...env, WAYLAND_DISPLAY: "" }, close };
}

const screen = await desktop();
const list = path.join(out, "blocks.json");
let status = 1;
try {
  fs.writeFileSync(list, JSON.stringify(blocks));
  status = spawnSync("bun", ["scripts/ui-sheet-shots.ts", list, out, theme], { cwd: gpuix, stdio: "inherit", env: { ...process.env, ...screen.env } }).status ?? 1;
} finally {
  fs.rmSync(list, { force: true });
  screen.close();
}
process.exit(status);
