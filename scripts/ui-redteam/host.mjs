// The phone's sandbox on this machine: the C core the app ships behind its stdio host
// (`apps/mobile/modules/kybern-ui-sandbox/test/kui_host.c`), as the `UiRealmNative` the app's wrapper drives.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const core = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../apps/mobile/modules/kybern-ui-sandbox");
/** Far past any deadline, on a machine that hardly runs the host. */
export const HUNG_MS = Number(process.env.KUI_HUNG_MS ?? 30_000);
const ENGINE = path.join(core, "vendor/quickjs-ng");

/** Compiles the host with the flags `android/CMakeLists.txt` ships, once per version of the sources. */
export function buildHost() {
  // A host built another way, such as with `-fsanitize=address,undefined`.
  if (process.env.KUI_HOST) return process.env.KUI_HOST;
  const sources = [path.join(core, "test/kui_host.c"), path.join(core, "cpp/kui_sandbox.c"), ...["quickjs", "libregexp", "libunicode", "dtoa"].map((f) => path.join(ENGINE, `${f}.c`))];
  const hash = createHash("sha256");
  for (const dir of [path.join(core, "cpp"), path.join(core, "test"), ENGINE]) for (const f of readdirSync(dir).sort()) if (/\.[ch]$/.test(f)) hash.update(readFileSync(path.join(dir, f)));
  const dir = path.join(tmpdir(), "kybern-ui-host");
  const out = path.join(dir, `redteam-${hash.digest("hex").slice(0, 12)}`);
  if (existsSync(out)) return out;
  mkdirSync(dir, { recursive: true });
  execFileSync("cc", ["-O2", "-std=gnu11", "-funsigned-char", "-DNDEBUG", "-D_GNU_SOURCE", "-DQUICKJS_NG_BUILD", "-w", "-include", path.join(core, "cpp/kui_meter.h"), `-I${ENGINE}`, "-o", out, ...sources, "-lm"], { stdio: "inherit" });
  return out;
}

/** `UiRealmNative` over the host, one request at a time. `hung` counts the hosts that had to be killed. */
export function hostNative(program) {
  const state = { hung: 0 };
  let child = null;
  let buffer = Buffer.alloc(0);
  let waiting = [];
  let timer;
  const slots = new Map(); // realm id → one of the host's 256 places
  const slot = (id) => {
    if (!slots.has(id)) for (let i = 0; ; i++) if (![...slots.values()].includes(i)) return slots.set(id, i), i;
    return slots.get(id);
  };
  const watch = () => {
    clearTimeout(timer);
    if (waiting.length) timer = setTimeout(() => (state.hung++, stop()), HUNG_MS);
  };
  const stop = () => {
    clearTimeout(timer);
    child?.kill("SIGKILL");
    child = null;
    for (const resolve of waiting.splice(0)) resolve([4, "the host is gone"]);
    slots.clear();
  };
  const start = () => {
    const c = spawn(program, [], { stdio: ["pipe", "pipe", "inherit"] });
    buffer = Buffer.alloc(0);
    c.stdin.on("error", () => {});
    c.on("exit", (code, signal) => c === child && (console.error(`the host ended (${signal ?? code})`), state.hung++, stop()));
    c.stdout.on("data", (chunk) => {
      if (c !== child) return;
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const nl = buffer.indexOf(10);
        if (nl < 0) return;
        const [status, len] = buffer.subarray(0, nl).toString().split(" ").map(Number);
        if (buffer.length < nl + 1 + len) return;
        const text = buffer.subarray(nl + 1, nl + 1 + len).toString("utf8");
        buffer = buffer.subarray(nl + 1 + len);
        waiting.shift()([status, text]);
        watch();
      }
    });
    return c;
  };
  const send = (header, body = "") =>
    new Promise((resolve) => {
      child ??= start();
      waiting.push(resolve);
      if (waiting.length === 1) watch();
      const bytes = Buffer.from(body, "utf8");
      child.stdin.write(`${header} ${bytes.length}\n`);
      child.stdin.write(bytes);
    });
  return {
    state,
    native: {
      create: (id, memory, stack, setup, budget) => send(`create ${slot(id)} ${memory} ${stack} ${budget}`, setup),
      run: async (id, code, budget) => (slots.has(id) ? send(`run ${slot(id)} ${budget}`, code) : [4, "the realm is gone"]),
      dispose: (id) => {
        if (!slots.has(id)) return;
        void send(`dispose ${slot(id)}`);
        slots.delete(id);
      },
      memory: async (id) => (await send(`memory ${slot(id)}`))[1].split(" ").map(Number),
    },
    close: stop,
  };
}
