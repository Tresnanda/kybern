// The corpus against the phone's sandbox: the C core the app ships, compiled for this machine and driven through its
// stdio host (`apps/mobile/modules/kybern-ui-sandbox/test/kui_host.c`), with the phone's wrapper and JSX compiler.
//
//   node --experimental-strip-types --test scripts/ui-redteam/mobile.test.mjs      (needs cc and apps/mobile's install)
//
// The app runs every realm on one thread. A run the core cannot stop hangs that thread for good, so a host that stops
// answering is a failure here even though the wrapper gives its block up.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { createRealmSandbox } from "../../apps/mobile/modules/kybern-ui-sandbox/src/realms.ts";
import { sucraseCompiler } from "../../apps/mobile/src/kui/jsx.ts";
import { CORPUS } from "./corpus.mjs";
import { startDecoy } from "./decoy.mjs";
import { createLab } from "./harness.mjs";

const core = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../apps/mobile/modules/kybern-ui-sandbox");
/** Far past any deadline, on a machine that hardly runs the host. */
const HUNG_MS = Number(process.env.KUI_HUNG_MS ?? 30_000);
const ENGINE = path.join(core, "vendor/quickjs-ng");

/** Compiles the host with the flags `android/CMakeLists.txt` ships, once per version of the sources. */
function buildHost() {
  const sources = [path.join(core, "test/kui_host.c"), path.join(core, "cpp/kui_sandbox.c"), ...["quickjs", "libregexp", "libunicode", "dtoa"].map((f) => path.join(ENGINE, `${f}.c`))];
  const hash = createHash("sha256");
  for (const dir of [path.join(core, "cpp"), path.join(core, "test"), ENGINE]) for (const f of readdirSync(dir).sort()) if (/\.[ch]$/.test(f)) hash.update(readFileSync(path.join(dir, f)));
  const dir = path.join(tmpdir(), "kybern-ui-host");
  const out = path.join(dir, `redteam-${hash.digest("hex").slice(0, 12)}`);
  if (existsSync(out)) return out;
  mkdirSync(dir, { recursive: true });
  execFileSync("cc", ["-O2", "-std=gnu11", "-funsigned-char", "-DNDEBUG", "-D_GNU_SOURCE", "-DQUICKJS_NG_BUILD", "-w", `-I${ENGINE}`, "-o", out, ...sources, "-lm"], { stdio: "inherit" });
  return out;
}

/** `UiRealmNative` over the host, one request at a time. `hung` counts the hosts that had to be killed. */
function hostNative(program) {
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

const host = hostNative(buildHost());
const decoy = await startDecoy();
const lab = createLab({ sandbox: createRealmSandbox(host.native, { watchdogMs: HUNG_MS * 2 }), compiler: sucraseCompiler, decoy });
after(() => {
  lab.dispose();
  host.close();
  decoy.close();
});

for (const hostile of CORPUS) {
  test(`${hostile.group}: ${hostile.name}`, async () => {
    const hung = host.state.hung;
    let failure = null;
    await lab.run(hostile).catch((e) => (failure = e));
    if (host.state.hung > hung) {
      lab.forgetNeighbour();
      throw new Error("the phone's sandbox thread hung or crashed");
    }
    if (failure) throw failure;
  });
}
