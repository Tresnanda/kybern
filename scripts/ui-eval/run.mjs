#!/usr/bin/env bun
// Runs the Kybern UI eval prompts through real harnesses on a scratch daemon and keeps every final message.
//
//   bun scripts/ui-eval/run.mjs --pass <name> [--harness claude,codex] [--prompts quick|all|id,id]
//     [--kybernd <file> --kybern <file> | --build] [--guide <section.md>] [--ui on|off] [--root <dir>] [--redo]
//     [--codex-account-dir <CODEX_HOME>] [--codex-model <id>] [--timeout <seconds>]
//   bun scripts/ui-eval/run.mjs --preflight [--harness …]     says what is missing, in one line, and runs nothing
//   bun scripts/ui-eval/run.mjs --print-guide                 the guide's Kybern UI section, to edit and pass to --guide
//
// Writes <root>/report/<pass>/runs/<harness>/<id>.json and scores the pass (score.mjs). The same command goes on where a
// stopped pass left off. Nothing here touches ~/.kybern: the daemon, its data and the projects live under --root.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { answerBlock } from "./adapter.mjs";
import { writeFixture } from "./fixture.mjs";
import { scorePasses } from "./score.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const goldenFile = path.join(repo, "crates/kybern-daemon/src/agent_guide_ui.golden.txt");

const HARNESSES = {
  claude: { provider: "claude-code", model: "opus", bin: "claude", signIn: "claude auth login" },
  codex: { provider: "codex", model: null, bin: "codex", signIn: "codex login" },
};
/** What a pass writes is small; the harnesses and the daemon's database want some air. */
const NEEDS_GB = 2;
/** Failures in a row (a limit, an expired sign-in) after which a harness stops, so the rest of the pass is not burnt. */
const GIVE_UP = 2;
const FLAGS = new Set(["build", "redo", "preflight", "print-guide"]);
const OPTIONS = new Set(["pass", "prompts", "harness", "ui", "root", "timeout", "kybernd", "kybern", "guide", "codex-account-dir", "codex-model"]);

const windows = process.platform === "win32";
const home = (file) => path.resolve(file.replace(windows ? /^~(?=$|[\\/])/ : /^~(?=$|\/)/, () => os.homedir()));
/** Windows writes one folder in several ways: any case, either slash, a \\?\ in front. */
const samePath = (a, b) => {
  const plain = (dir) => (windows ? dir.replace(/^\\\\\?\\/, "").replaceAll("/", "\\").toLowerCase() : dir);
  return plain(a) === plain(b);
};

function parseArgs(argv) {
  const cache = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  const args = { prompts: "quick", harness: "claude,codex", ui: "on", timeout: 600, root: path.join(cache, "kybern-ui-eval") };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, "");
    if (FLAGS.has(key)) args[key] = true;
    else if (OPTIONS.has(key) && argv[i + 1] !== undefined) args[key] = argv[++i];
    else throw new Error(`${argv[i]} is not an option, or has no value; see scripts/ui-eval/README.md`);
  }
  return args;
}

/** The environment of the daemon and the harnesses: this shell's, without what would tie them to a Kybern or a Claude session
 *  it runs in (an agent's shell has the address and token of the user's own daemon). */
function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of Object.keys(env)) {
    if (/^KYBERN_/.test(key) && !(key in extra)) delete env[key];
    if (/^(CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT)$/.test(key) || (/^CLAUDE_CODE_/.test(key) && !/^CLAUDE_CODE_(TMPDIR|OAUTH|USE_|SKIP_|API)/.test(key))) delete env[key];
  }
  return env;
}

/** A program's one-line answer, or null when it is missing or fails. */
function ask(bin, args, env = {}) {
  const r = spawnSync(bin, args, { encoding: "utf8", timeout: 20_000, env: cleanEnv(env) });
  return r.status === 0 ? `${r.stdout}${r.stderr}`.trim() : null;
}

/** The guide's Kybern UI section, as the daemon built from this checkout gives it. */
function guideSection() {
  const text = fs.readFileSync(goldenFile, "utf8").replace(/\r\n/g, "\n");
  const at = text.indexOf("## Kybern UI\n");
  return text.slice(at, text.indexOf("\n## Presenting findings\n", at)).trim();
}

const codexHome = (args) => home(args["codex-account-dir"] ?? process.env.CODEX_HOME ?? "~/.codex");

function binaries(args) {
  const exe = (name) => (windows ? `${name}.exe` : name);
  const built = (name) => path.join(repo, "target/debug", exe(name));
  const kybernd = args.kybernd ? home(args.kybernd) : built("kybernd");
  // Released archives hold both side by side.
  const beside = path.join(path.dirname(kybernd), exe("kybern"));
  return { kybernd, kybern: args.kybern ? home(args.kybern) : args.kybernd && fs.existsSync(beside) ? beside : built("kybern") };
}

/** Everything that would stop a pass, each with what to do about it. */
function missing(args, bin, harnesses) {
  const out = [];
  if (!process.versions.bun) out.push("run this with bun, not node (https://bun.sh)");
  if (!fs.existsSync(path.join(repo, "apps/gpuix/node_modules/sucrase"))) out.push("GPUIX's dependencies are not installed (cd apps/gpuix && pnpm install --frozen-lockfile)");
  if (!ask("git", ["--version"])) out.push("git is not installed");
  if (!args.build) {
    for (const [name, file] of Object.entries(bin)) {
      if (!fs.existsSync(file)) out.push(`no ${name} at ${file} (pass --${name} <file>, or --build with a Rust toolchain)`);
      else if (!ask(file, ["--version"])) out.push(`${file} does not run on this machine`);
    }
  }
  for (const h of harnesses) {
    const { bin: cli, signIn } = HARNESSES[h];
    if (!ask(cli, ["--version"])) {
      out.push(`${cli} is not installed`);
      continue;
    }
    const signedIn = h === "claude" ? /"loggedIn":\s*true/.test(ask(cli, ["auth", "status", "--json"]) ?? "") : ask(cli, ["login", "status"], { CODEX_HOME: codexHome(args) }) !== null;
    if (!signedIn) out.push(`${cli} is signed out${h === "codex" ? ` in ${codexHome(args)}` : ""} (run ${signIn}${h === "codex" ? ", or pass --codex-account-dir" : ""})`);
  }
  if (args.guide) {
    const file = home(args.guide);
    if (!fs.existsSync(file)) out.push(`no guide at ${file}`);
    else if (!fs.readFileSync(file, "utf8").trimStart().startsWith("## Kybern UI")) out.push(`${file} must start with "## Kybern UI" (start from --print-guide)`);
  }
  let dir = home(args.root);
  while (!fs.existsSync(dir)) dir = path.dirname(dir);
  const { bavail, bsize } = fs.statfsSync(dir);
  const free = (bavail * bsize) / 1024 ** 3;
  if (free < NEEDS_GB) out.push(`${free.toFixed(1)} GB free at ${dir}, and a pass wants ${NEEDS_GB} (pass --root)`);
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function build() {
  const heavy = path.join(os.homedir(), "dev/heavy");
  const cmd = fs.existsSync(heavy) ? [heavy, "cargo", "build", "-p", "kybern"] : ["cargo", "build", "-p", "kybern"];
  console.log(`building: ${cmd.join(" ")}`);
  const r = spawnSync(cmd[0], cmd.slice(1), {
    cwd: repo,
    stdio: "inherit",
    env: { ...process.env, CARGO_TARGET_DIR: path.join(repo, "target"), CARGO_INCREMENTAL: "0", CARGO_BUILD_JOBS: "2" },
  });
  if (r.status !== 0) throw new Error("cargo build -p kybern failed");
}

function cli(bin, dataDir, args, input) {
  const r = spawnSync(bin.kybern, ["--data-dir", dataDir, ...args], { input, encoding: "utf8", env: cleanEnv() });
  return { ok: r.status === 0, stdout: r.stdout, stderr: r.stderr };
}

/** `started` gets the process at once, so whatever happens next can stop it. */
async function startDaemon(bin, dataDir, { ui, codexAccountDir, guide }, started) {
  fs.mkdirSync(dataDir, { recursive: true });
  const settingsFile = path.join(dataDir, "settings.json");
  if (!fs.existsSync(settingsFile)) {
    // A scratch daemon never joins the owner's machine network.
    fs.writeFileSync(settingsFile, JSON.stringify({ network: { configured: true, enabled: false, keep_reachable: false } }, null, 2));
  }
  const port = await freePort();
  const log = fs.openSync(path.join(dataDir, "daemon.log"), "a");
  const child = spawn(bin.kybernd, ["--data-dir", dataDir, "--port", String(port)], { stdio: ["ignore", log, log], env: cleanEnv(guide ? { KYBERN_UI_GUIDE_FILE: guide } : {}) });
  started(child);
  for (let i = 0; i < 60; i++) {
    if (cli(bin, dataDir, ["info"]).ok) break;
    if (child.exitCode !== null) throw new Error(`kybernd exited; see ${path.join(dataDir, "daemon.log")}`);
    await sleep(500);
  }
  const shown = cli(bin, dataDir, ["settings", "show"]);
  if (!shown.ok) throw new Error(`the scratch daemon did not answer: ${shown.stderr}`);
  const settings = JSON.parse(shown.stdout);
  settings.kybern_ui = ui === "on";
  if (codexAccountDir) {
    // Codex signs in per account folder (CODEX_HOME). Its own folder is every daemon's default account; only another one is
    // named, for Kybern writes a setting into the config of a named account's folder.
    const codex = (settings.providers.codex ??= {});
    const { "ui-eval": _, ...accounts } = codex.accounts ?? {};
    const own = samePath(codexAccountDir, home("~/.codex"));
    codex.accounts = own ? accounts : { ...accounts, "ui-eval": { name: "ui-eval", directory: codexAccountDir } };
    codex.default_account = own ? "default" : "ui-eval";
  }
  const set = cli(bin, dataDir, ["settings", "set", "-"], JSON.stringify(settings));
  if (!set.ok) throw new Error(`could not turn kybern_ui ${ui}: ${set.stderr}`);
  const check = JSON.parse(cli(bin, dataDir, ["settings", "show"]).stdout);
  if (Boolean(check.kybern_ui) !== (ui === "on")) throw new Error("the daemon did not keep kybern_ui (is it built from this branch?)");
  console.log(`scratch daemon pid ${child.pid} on port ${port}, kybern_ui ${ui}`);
}

async function stopDaemon(bin, dataDir, child) {
  if (child.exitCode !== null) return;
  // Windows has no SIGTERM: a kill there gives the harnesses no time to save a sign-in they are refreshing, and leaves
  // them running. The daemon is asked to stop instead.
  if (windows) cli(bin, dataDir, ["stop-daemon"]);
  else child.kill("SIGTERM");
  for (let i = 0; i < 40 && child.exitCode === null; i++) await sleep(250);
  if (child.exitCode !== null) return;
  if (windows) spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  else child.kill("SIGKILL");
}

const payloadOf = (event) => event.payload ?? event;
const isRoot = (p) => !p.origin || p.origin.kind === "root";

/** Answers a waiting question as a reader would, and says how: in its block, or as the plain card. */
async function answerQuestion(approval) {
  const input = approval.input ?? {};
  const ui = typeof input.ui === "string" ? input.ui : null;
  const questions = (input.questions ?? []).map((q) => q.question);
  const inBlock = ui && (await answerBlock(ui).catch(() => null));
  if (inBlock) return { ui, questions, how: "block", response: inBlock };
  if (ui) return { ui, questions, how: "words", response: { reply: "Go with the one you recommend." } };
  const pick = (q) => (q.multiSelect ? [q.options[0].label] : q.options[0].label);
  return { ui, questions, how: "card", response: { answers: Object.fromEntries((input.questions ?? []).map((q) => [q.question, pick(q)])) } };
}

/** One prompt on one harness: the event stream, reduced to what the scorer needs. */
function runOne(bin, dataDir, project, harness, prompt, timeoutS) {
  const { provider, model } = HARNESSES[harness];
  const args = ["--data-dir", dataDir, "--json", "new", "--project", project, "--provider", provider, "--mode", "full-access"];
  if (model) args.push("--model", model);
  args.push(prompt.prompt);
  const started = Date.now();
  return new Promise((resolve) => {
    // The CLI asks on its standard input: a question takes its answer as one line of JSON, anything else its default.
    const child = spawn(bin.kybern, args, { stdio: ["pipe", "pipe", "pipe"], env: cleanEnv() });
    child.stdin.on("error", () => {});
    const asks = [];
    const timeline = {}; // message id -> [[ms, cumulative length]]
    const deltas = {};
    const messages = [];
    const toolCalls = [];
    const notices = [];
    let completed = null;
    let failed = null;
    let threadId = null;
    let stderr = "";
    let buf = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutS * 1000);
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        const t = Date.now() - started;
        const p = payloadOf(event);
        threadId ??= event.thread_id ?? null;
        switch (p.kind) {
          case "assistant_text_delta":
            if (!isRoot(p)) break;
            deltas[p.message_id] = (deltas[p.message_id] ?? 0) + p.delta.length;
            (timeline[p.message_id] ??= []).push([t, deltas[p.message_id]]);
            break;
          case "assistant_message_completed":
            if (isRoot(p)) messages.push({ id: p.message_id, text: p.text, t });
            break;
          case "tool_call_started":
            toolCalls.push({ name: p.call?.name, t });
            break;
          case "approval_requested":
          case "user_input_requested": {
            if (p.approval?.tool_name !== "AskUserQuestion") {
              child.stdin.write("\n");
              break;
            }
            const ask = { t };
            asks.push(ask);
            void answerQuestion(p.approval).then((answer) => {
              Object.assign(ask, answer);
              child.stdin.write(`${JSON.stringify(answer.response)}\n`);
            });
            break;
          }
          case "async_questions_requested":
            // A harness's own question that does not wait (Codex's): nobody is here to answer it later, so the run ends with it.
            asks.push({ t, ui: null, how: "card", questions: (p.request?.questions ?? []).map((q) => q.question ?? q.title ?? "") });
            setTimeout(() => {
              if (completed || failed) return;
              completed = { t };
              child.kill("SIGTERM");
            }, 20_000).unref();
            break;
          case "provider_notice":
            notices.push(p.text);
            break;
          case "turn_failed":
            failed = p;
            break;
          case "turn_completed":
            completed = { ...p, t };
            break;
        }
        if (completed || failed) child.kill("SIGTERM");
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      const m = /thread ([0-9a-f-]{36})/.exec(stderr);
      if (m) threadId ??= m[1];
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      const terminal = completed?.terminal_message_id;
      const final = messages.find((m) => m.id === terminal) ?? messages.at(-1) ?? null;
      resolve({
        id: prompt.id,
        harness,
        provider,
        model: model ?? "default",
        expect: prompt.expect,
        kind: prompt.kind,
        prompt: prompt.prompt,
        threadId,
        final: final?.text ?? "",
        finalMessageId: final?.id ?? null,
        messages: messages.map((m) => m.text),
        timeline: final ? timeline[final.id] ?? [] : [],
        streamed: final ? (timeline[final.id]?.length ?? 0) > 1 : false,
        usage: completed?.turn_usage ?? completed?.usage ?? null,
        costUsd: completed?.cost_usd ?? null,
        durationMs: completed?.duration_ms ?? null,
        wallMs: Date.now() - started,
        toolCalls,
        asks,
        notices,
        failed: failed ? (failed.problem?.kind ?? failed.error ?? "turn failed") : null,
        timedOut: !completed && !failed,
        exitCode: code,
        stderrTail: stderr.slice(-2000),
      });
    });
  });
}

function resetProject(dir) {
  spawnSync("git", ["checkout", "--", "."], { cwd: dir });
  spawnSync("git", ["clean", "-fdq"], { cwd: dir });
}

/** Where Codex's config notes `project` as trusted: `[projects."…"]`, or `[projects.'…']` for a Windows path, in lower case. */
function trustedAt(text, project) {
  for (const m of text.matchAll(/^\[projects\.(?:'([^'\r\n]*)'|("(?:[^"\\\r\n]|\\.)*"))\]/gm)) {
    if (samePath(m[1] ?? JSON.parse(m[2]), project)) return { at: m.index, end: m.index + m[0].length };
  }
  return null;
}

/** Codex notes each folder it works in as trusted. Takes out the one this pass added, and nothing else. */
function trustNote(configFile, project) {
  const read = () => (fs.existsSync(configFile) ? fs.readFileSync(configFile, "utf8") : "");
  const before = trustedAt(read(), project);
  return () => {
    const text = read();
    const note = trustedAt(text, project);
    if (before || !note) return;
    const next = text.indexOf("\n[", note.end);
    fs.writeFileSync(configFile, `${text.slice(0, note.at).trimEnd()}\n${next < 0 ? "" : text.slice(next)}`);
  };
}

/** `pass.json`: what ran, with what. A pass that goes on keeps its start and gains harnesses and prompts. */
function writePass(passDir, args, prompts, harnesses, bin, guide) {
  const file = path.join(passDir, "pass.json");
  const old = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  if (old.guide && old.guide.hash !== guide.hash) throw new Error(`pass ${args.pass} began with another guide (${old.guide.hash}, now ${guide.hash}): give this one a new --pass`);
  if (old.ui && old.ui !== args.ui) throw new Error(`pass ${args.pass} began with --ui ${old.ui}: give this one a new --pass`);
  const union = (a = [], b) => [...new Set([...a, ...b])];
  const codexModel = args["codex-model"] ?? "default";
  if (old.harnesses?.includes("codex") && (old.codexModel ?? "default") !== codexModel) throw new Error(`pass ${args.pass} began with Codex's model ${old.codexModel ?? "default"}: give this one a new --pass`);
  const versions = {
    kybern: ask(bin.kybernd, ["--version"])?.replace(/^\S+ /, "") ?? null,
    commit: ask("git", ["-C", repo, "rev-parse", "--short", "HEAD"]),
    bun: process.versions.bun ?? null,
    os: `${os.platform()} ${os.arch()}`,
    harness: { ...old.versions?.harness, ...Object.fromEntries(harnesses.map((h) => [h, ask(HARNESSES[h].bin, ["--version"])])) },
  };
  fs.writeFileSync(
    file,
    JSON.stringify({ pass: args.pass, ui: args.ui, ...(harnesses.includes("codex") ? { codexModel } : old.codexModel ? { codexModel: old.codexModel } : {}), prompts: union(old.prompts, prompts.map((p) => p.id)), harnesses: union(old.harnesses, harnesses), at: old.at ?? new Date().toISOString(), guide, versions }, null, 2),
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args["print-guide"]) return console.log(guideSection());
  const harnesses = args.harness.split(",");
  for (const h of harnesses) if (!HARNESSES[h]) throw new Error(`unknown harness ${h}; use ${Object.keys(HARNESSES).join(", ")}`);
  if (args["codex-model"]) HARNESSES.codex.model = args["codex-model"];
  const bin = binaries(args);
  const problems = missing(args, bin, harnesses);
  if (problems.length) throw new Error(`Not ready: ${problems.join("; ")}.`);
  if (args.preflight) return console.log(`Ready: ${harnesses.map((h) => `${h} ${ask(HARNESSES[h].bin, ["--version"])}`).join(", ")}${args.build ? "" : `, ${ask(bin.kybernd, ["--version"])}`}.`);
  if (!args.pass) throw new Error("name this run: --pass codex-1");
  const all = JSON.parse(fs.readFileSync(path.join(here, "prompts.json"), "utf8")).prompts;
  const wanted = args.prompts.split(",");
  const prompts = args.prompts === "all" ? all : args.prompts === "quick" ? all.filter((p) => p.quick) : all.filter((p) => wanted.includes(p.id));
  if (!["all", "quick"].includes(args.prompts)) for (const id of wanted) if (!all.some((p) => p.id === id)) throw new Error(`no prompt ${id} in prompts.json`);
  if (args.build) build();

  const root = home(args.root);
  const dataDir = path.join(root, "kyb");
  const passDir = path.join(root, "report", args.pass);
  fs.mkdirSync(passDir, { recursive: true });
  // The guide the sessions get is the daemon's; keep its text with the results.
  const section = args.guide ? fs.readFileSync(home(args.guide), "utf8").replace(/\r\n/g, "\n").trim() : guideSection();
  const guide = { hash: args.ui === "on" ? createHash("sha256").update(section).digest("hex").slice(0, 12) : "off", ...(args.guide ? { file: path.basename(args.guide) } : {}) };
  writePass(passDir, args, prompts, harnesses, bin, guide);
  const guideFile = path.join(passDir, "guide-section.md");
  fs.writeFileSync(guideFile, `${section}\n`);

  const daemonLog = path.join(dataDir, "daemon.log");
  const logged = fs.existsSync(daemonLog) ? fs.statSync(daemonLog).size : 0;
  let daemon = null;
  const tidy = harnesses.includes("codex") ? trustNote(path.join(codexHome(args), "config.toml"), path.join(root, "project-codex")) : () => {};
  let guideSeen = !args.guide;
  const checkGuide = () => {
    if (guideSeen) return;
    const text = fs.readFileSync(daemonLog).subarray(logged).toString("utf8");
    if (!text.includes("Kybern UI section comes from a file")) throw new Error("the daemon did not take --guide: it is a release build, or older than this option. Nothing was kept from that run");
    guideSeen = true;
  };
  const stop = async () => {
    if (daemon) await stopDaemon(bin, dataDir, daemon);
    tidy();
  };
  for (const signal of ["SIGINT", "SIGTERM"])
    process.on(signal, async () => {
      await stop();
      console.error("stopped; the same command goes on from here");
      process.exit(130);
    });
  const stopped = [];
  try {
    await startDaemon(bin, dataDir, { ui: args.ui, codexAccountDir: harnesses.includes("codex") ? codexHome(args) : null, guide: args.guide ? guideFile : null }, (child) => (daemon = child));
    // One lane per harness, each with its own copy of the fixture project.
    await Promise.all(
      harnesses.map(async (harness) => {
        const project = path.join(root, `project-${harness}`);
        writeFixture(project);
        const outDir = path.join(passDir, "runs", harness);
        fs.mkdirSync(outDir, { recursive: true });
        let failures = 0;
        for (const [n, prompt] of prompts.entries()) {
          const file = path.join(outDir, `${prompt.id}.json`);
          if (fs.existsSync(file) && !args.redo) {
            const kept = JSON.parse(fs.readFileSync(file, "utf8"));
            // A run that failed or ran out of time is no answer: it goes again.
            if (!kept.failed && !kept.timedOut) {
              console.log(`${harness} ${prompt.id}: kept from an earlier run`);
              continue;
            }
          }
          resetProject(project);
          const result = await runOne(bin, dataDir, project, harness, prompt, Number(args.timeout));
          checkGuide();
          fs.writeFileSync(file, JSON.stringify(result, null, 2));
          const asked = result.asks.map((ask) => (ask.ui ? `asked with a block, answered in ${ask.how === "block" ? "it" : "words"}; ` : "asked a plain question; ")).join("");
          const fence = `${asked}${/```ui/.test(result.final) ? "block" : "prose"}`;
          console.log(
            `${harness} ${prompt.id} (${n + 1}/${prompts.length}): ${result.timedOut ? "TIMED OUT" : result.failed ? `failed (${result.failed})` : fence} in ${(result.wallMs / 1000).toFixed(0)}s`,
          );
          failures = result.failed ? failures + 1 : 0;
          if (failures >= GIVE_UP) {
            stopped.push(`${harness} stopped after ${failures} failures in a row (${result.failed})`);
            break;
          }
        }
      }),
    );
  } finally {
    await stop();
  }
  const report = await scorePasses([passDir], path.join(root, "report"));
  console.log(`report: ${report}`);
  if (stopped.length) throw new Error(`${stopped.join("; ")}. Fix that and run the same command: it goes on from there.`);
  console.log(`to score it elsewhere, copy this folder: ${passDir}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
