// Builds `kui_sandbox.wasm`, the engine every Kybern UI block runs in on desktop:
//
//   bun src/ui/engine/wasm/build.ts [--sdk <dir>]     from apps/gpuix; writes the module and `kui_sandbox.json`
//   bun src/ui/engine/wasm/build.ts --check           builds it again and fails unless the committed files are the result
//
// Sources: the phone's realm core and vendored QuickJS-ng (`apps/mobile/modules/kybern-ui-sandbox`), unmodified, plus
// `kui_wasm.c` here. The toolchain is one pinned wasi-sdk release, checked by its SHA-256 and unpacked under `--sdk`
// (default: a folder in the system's temp folder); nothing is installed. The same inputs give the same bytes.
//
// `kui_sandbox.json` records the hash of the sources the committed module was built from. `engine.test.ts` fails when
// they no longer match, so a change to either side needs a rebuild.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const here = import.meta.dir;
const mobile = path.resolve(here, "../../../../../mobile/modules/kybern-ui-sandbox");
const engine = path.join(mobile, "vendor/quickjs-ng");
export const WASM_FILE = path.join(here, "kui_sandbox.wasm");
export const LOCK_FILE = path.join(here, "kui_sandbox.json");

const SDK = {
  version: "wasi-sdk-34",
  archives: {
    "linux-x64": { name: "wasi-sdk-34.0-x86_64-linux.tar.gz", sha256: "b761e3a0721dbae9c09a0059e5fdb2bf917d1b4a8a7b430fb3b5aafb0984b2c4" },
    "linux-arm64": { name: "wasi-sdk-34.0-arm64-linux.tar.gz", sha256: "f7e243dff54d60bcc576e94d6166b69f410f2500ae4a9ceef34315be10e77971" },
    "darwin-arm64": { name: "wasi-sdk-34.0-arm64-macos.tar.gz", sha256: "9c59398106b417f8f14913380fdf0097a8cc0ff4af9eb3ce0065a859e88d49e9" },
  } as Record<string, { name: string; sha256: string }>,
};

/** The instance's hard ceiling: a block's 32 MB heap, the 1 MB stack, the engine's tables and the allocator's slack. */
const MAX_MEMORY = 48 * 1024 * 1024;
/** QuickJS stops at 512 KB; the rest is for native calls under it. Past it the instance traps (`--stack-first`). */
const STACK_BYTES = 768 * 1024;
/**
 * Room for a usual block without growing: JavaScriptCore moves a growing memory and so touches all of it, where pages a
 * block never uses cost nothing (0.6 MB per block instead of 1.6).
 */
const INITIAL_MEMORY = 2 * 1024 * 1024;
/** The engine's own files. Every loop in them is metered; the C library's (its allocator, number formatting) are short. */
const ENGINE: Record<string, string[]> = {
  // Inlining less than `-O2` does takes 270 KB off and costs nothing measurable; `-Os` and `-Oz` slow the interpreter.
  quickjs: ["-O2", "-mllvm", "-inline-threshold=40"],
  libregexp: ["-Oz"],
  libunicode: ["-Oz"],
  dtoa: ["-Oz"],
};
const FLAGS = [
  "--target=wasm32-wasip1", "-std=gnu11", "-funsigned-char", "-fvisibility=hidden", "-ffunction-sections", "-fdata-sections", "-w",
  "-DNDEBUG", "-D_GNU_SOURCE", "-DQUICKJS_NG_BUILD", "-Dfwrite=kui_fwrite",
];

/** Everything the module is built from, this script included (line endings aside, which a checkout may change). */
export function sourceHash(): string {
  const files = [
    ...readdirSync(here).filter((f) => /\.(c|s)$/.test(f) || f === "build.ts").map((f) => path.join(here, f)),
    path.join(mobile, "cpp/kui_sandbox.c"),
    path.join(mobile, "cpp/kui_sandbox.h"),
    ...readdirSync(engine).filter((f) => /\.(c|h)$/.test(f)).map((f) => path.join(engine, f)),
  ].sort((a, b) => (path.basename(a) < path.basename(b) ? -1 : 1));
  const hash = createHash("sha256");
  for (const file of files) hash.update(`${path.basename(file)}\n${readFileSync(file, "utf8").replaceAll("\r\n", "\n")}\n`);
  return hash.digest("hex");
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function toolchain(dir: string): Promise<string> {
  const archive = SDK.archives[`${process.platform}-${process.arch}`];
  if (!archive) throw new Error(`No pinned ${SDK.version} for ${process.platform}-${process.arch}. Build on ${Object.keys(SDK.archives).join(" or ")}.`);
  const root = path.join(dir, archive.name.replace(/\.tar\.gz$/, ""));
  if (existsSync(path.join(root, "bin/clang"))) return root;
  mkdirSync(dir, { recursive: true });
  const response = await fetch(`https://github.com/WebAssembly/wasi-sdk/releases/download/${SDK.version}/${archive.name}`);
  if (!response.ok) throw new Error(`${archive.name}: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (sha256(bytes) !== archive.sha256) throw new Error(`${archive.name} is not the pinned file.`);
  const file = path.join(dir, archive.name);
  writeFileSync(file, bytes);
  await run("tar", ["-xzf", file, "-C", dir]);
  rmSync(file);
  return root;
}

async function run(command: string, args: string[]): Promise<string> {
  const child = Bun.spawn([command, ...args], { stdout: "pipe", stderr: "inherit" });
  const out = await new Response(child.stdout).text();
  if ((await child.exited) !== 0) throw new Error(`${path.basename(command)} failed`);
  return out;
}

const METER = ["global.get\tkui_fuel", "i32.const\t-1", "i32.add", "global.set\tkui_fuel", "global.get\tkui_fuel", "i32.const\t1", "i32.lt_s", "if", "call\tkui_refuel", "end_if"];

/** The one loop left alone: QuickJS's bytecode dispatch, which turns once per instruction and has a poll of its own. */
const DISPATCH = "JS_CallInternal";

/** The line of the innermost loop around the jump table with a target per bytecode, or -1. */
function dispatchLoop(lines: string[]): number {
  const table = lines.findIndex((line) => /^\tbr_table/.test(line) && line.split(",").length > 200);
  let depth = 0;
  for (let i = table; i >= 0; i--) {
    if (/^\tend_(block|loop|if)\b/.test(lines[i]!)) depth++;
    else if (/^\t(block|loop|if)\b/.test(lines[i]!) && depth-- === 0) {
      if (/^\tloop\b/.test(lines[i]!)) return i;
      depth = 0;
    }
  }
  return -1;
}

/** Assembly whose every loop but `DISPATCH`'s spends one unit of fuel per turn (`kui_wasm.c`). */
export function meter(assembly: string): string {
  const lines = assembly.split("\n");
  const dispatch = dispatchLoop(lines);
  const metered = lines.flatMap((line, i) => (/^\tloop\b/.test(line) && i !== dispatch ? [line, ...METER.map((op) => `\t${op}`)] : [line]));
  return ["\t.globaltype\tkui_fuel, i32", "\t.functype\tkui_refuel () -> ()", ...metered].join("\n");
}

/** The functions of a disassembled object with a loop that does not start by spending fuel, once per loop. */
export function unmetered(disassembly: string): string[] {
  const found: string[] = [];
  let name = "";
  const lines = disassembly.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const header = /^[0-9a-f]+ <(.*)>:$/.exec(lines[i]!);
    if (header) name = header[1]!;
    if (!/\tloop\b/.test(lines[i]!)) continue;
    const next = lines.slice(i + 1, i + 4).map((line) => line.split("\t").slice(1).join(" ").trim());
    if (!/^global\.get/.test(next[0] ?? "") || !/^i32\.const +-1$/.test(next[1] ?? "") || next[2] !== "i32.add") found.push(name);
  }
  return found;
}

async function build(sdkDir: string, check: boolean): Promise<void> {
  const sdk = await toolchain(sdkDir);
  const clang = path.join(sdk, "bin/clang");
  const dir = mkdtempSync(path.join(tmpdir(), "kui-wasm-"));
  try {
    // Without bulk memory the engine's copies are calls, which `kui_wasm.c` answers and charges for.
    for (const [name, optimize] of Object.entries(ENGINE)) {
      const assembly = path.join(dir, `${name}.s`);
      await run(clang, [...FLAGS, ...optimize, "-mno-bulk-memory", "-mno-bulk-memory-opt", "-S", path.join(engine, `${name}.c`), "-o", assembly]);
      writeFileSync(assembly, meter(readFileSync(assembly, "utf8")));
      const object = path.join(dir, `${name}.o`);
      await run(clang, ["--target=wasm32-wasip1", "-c", assembly, "-o", object]);
      const loose = unmetered(await run(path.join(sdk, "bin/llvm-objdump"), ["-d", "--no-show-raw-insn", object]));
      if (loose.join() !== (name === "quickjs" ? DISPATCH : "")) throw new Error(`Loops without a meter in ${name}.c: ${loose.join(", ")}`);
    }
    await run(clang, [...FLAGS, "-O2", "-mbulk-memory", "-fno-builtin", "-c", path.join(here, "kui_wasm.c"), "-o", path.join(dir, "kui_wasm.o")]);
    await run(clang, ["--target=wasm32-wasip1", "-c", path.join(here, "kui_fuel.s"), "-o", path.join(dir, "kui_fuel.o")]);
    const stripped = path.join(dir, "kui_sandbox.wasm");
    await run(clang, [
      "--target=wasm32-wasip1", "-O2", "-mexec-model=reactor",
      `-Wl,--gc-sections,--strip-all,--stack-first,-z,stack-size=${STACK_BYTES},--initial-memory=${INITIAL_MEMORY},--max-memory=${MAX_MEMORY}`,
      ...["kui_wasm", "kui_fuel", ...Object.keys(ENGINE)].map((name) => path.join(dir, `${name}.o`)), "-o", stripped,
    ]);
    const bytes = readFileSync(stripped);
    const imports = WebAssembly.Module.imports(new WebAssembly.Module(bytes)).map((i) => `${i.module}.${i.name}`);
    if (imports.sort().join() !== "kui.date,kui.now,kui.zone") throw new Error(`The module imports ${imports.join(", ")}`);
    const lock = `${JSON.stringify({ toolchain: SDK.version, sources: sourceHash(), wasm: sha256(bytes) }, null, 2)}\n`;
    if (check) {
      if (!readFileSync(WASM_FILE).equals(bytes) || readFileSync(LOCK_FILE, "utf8").replaceAll("\r\n", "\n") !== lock) throw new Error("The committed module is not what its sources build. Run this without --check and commit both files.");
    } else {
      writeFileSync(WASM_FILE, bytes);
      writeFileSync(LOCK_FILE, lock);
    }
    console.log(`${path.relative(process.cwd(), WASM_FILE)}: ${bytes.length} bytes, sha256 ${sha256(bytes)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const at = process.argv.indexOf("--sdk");
  await build(path.resolve(at > 0 ? process.argv[at + 1]! : path.join(tmpdir(), "kybern-wasi-sdk")), process.argv.includes("--check"));
}
