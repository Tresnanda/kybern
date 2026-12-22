#!/usr/bin/env bun
// Runs the Kybern UI eval prompts through real harnesses on a scratch daemon and keeps every final message.
//
//   bun scripts/ui-eval/run.mjs --pass p1 [--prompts quick|all|id,id] [--harness claude,codex] [--build] [--ui on|off]
//     [--codex-account-dir <CODEX_HOME of a signed-in Kybern Codex account>] [--redo]
//
// On fedora run it through ~/dev/heavy (see README.md). Writes <root>/report/<pass>/runs/<harness>/<id>.json,
// then scores the pass (score.mjs). Nothing here touches ~/.kybern: the daemon, its data and the projects live
// under --root (default ~/dev/tmp/kui-c).

import { spawn, spawnSync } from "node:child_process";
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

const HARNESSES = {
  claude: { provider: "claude-code", model: "opus" },
  codex: { provider: "codex", model: null },
};

function parseArgs(argv) {
  const args = { prompts: "quick", harness: "claude,codex", build: false, ui: "on", timeout: 600, root: path.join(os.homedir(), "dev/tmp/kui-c") };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, "");
    if (key === "build" || key === "redo") args[key] = true;
    else args[key] = argv[++i];
  }
  if (!args.pass) throw new Error("pass a name for this run: --pass p1");
  return args;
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
  const r = spawnSync(bin.kybern, ["--data-dir", dataDir, ...args], { input, encoding: "utf8" });
  return { ok: r.status === 0, stdout: r.stdout, stderr: r.stderr };
}

async function startDaemon(bin, dataDir, ui, codexAccountDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const settingsFile = path.join(dataDir, "settings.json");
  if (!fs.existsSync(settingsFile)) {
    // A scratch daemon never joins the owner's machine network.
    fs.writeFileSync(settingsFile, JSON.stringify({ network: { configured: true, enabled: false, keep_reachable: false } }, null, 2));
  }
  const port = await freePort();
  const log = fs.openSync(path.join(dataDir, "daemon.log"), "a");
  const child = spawn(bin.kybernd, ["--data-dir", dataDir, "--port", String(port)], { stdio: ["ignore", log, log] });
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
    // Codex signs in per account folder (CODEX_HOME); a scratch daemon has none until it is pointed at one.
    const codex = (settings.providers.codex ??= {});
    codex.accounts = { ...(codex.accounts ?? {}), "ui-eval": { name: "ui-eval", directory: codexAccountDir } };
    codex.default_account = "ui-eval";
  }
  const set = cli(bin, dataDir, ["settings", "set", "-"], JSON.stringify(settings));
  if (!set.ok) throw new Error(`could not turn kybern_ui ${ui}: ${set.stderr}`);
  const check = JSON.parse(cli(bin, dataDir, ["settings", "show"]).stdout);
  if (Boolean(check.kybern_ui) !== (ui === "on")) throw new Error("the daemon did not keep kybern_ui (is it built from this branch?)");
  console.log(`scratch daemon pid ${child.pid} on port ${port}, kybern_ui ${ui}`);
  return child;
}

async function stopDaemon(child) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  for (let i = 0; i < 40 && child.exitCode === null; i++) await sleep(250);
  if (child.exitCode === null) child.kill("SIGKILL");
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
    const child = spawn(bin.kybern, args, { stdio: ["pipe", "pipe", "pipe"] });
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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const all = JSON.parse(fs.readFileSync(path.join(here, "prompts.json"), "utf8")).prompts;
  const prompts =
    args.prompts === "all" ? all : args.prompts === "quick" ? all.filter((p) => p.quick) : all.filter((p) => args.prompts.split(",").includes(p.id));
  const harnesses = args.harness.split(",");
  for (const h of harnesses) if (!HARNESSES[h]) throw new Error(`unknown harness ${h}; use ${Object.keys(HARNESSES).join(", ")}`);
  if (args.build) build();
  const bin = { kybernd: path.join(repo, "target/debug/kybernd"), kybern: path.join(repo, "target/debug/kybern") };
  for (const b of Object.values(bin)) if (!fs.existsSync(b)) throw new Error(`${b} is missing: run with --build`);

  const root = path.resolve(args.root.replace(/^~/, os.homedir()));
  const dataDir = path.join(root, "kyb");
  const passDir = path.join(root, "report", args.pass);
  fs.mkdirSync(passDir, { recursive: true });
  fs.writeFileSync(
    path.join(passDir, "pass.json"),
    JSON.stringify({ pass: args.pass, ui: args.ui, prompts: prompts.map((p) => p.id), harnesses, at: new Date().toISOString() }, null, 2),
  );
  // The guide the sessions get is the daemon's; keep a copy of its source text with the results.
  fs.copyFileSync(path.join(repo, "crates/kybern-daemon/src/agent_guide_ui.golden.txt"), path.join(passDir, "guide.txt"));

  const daemon = await startDaemon(bin, dataDir, args.ui, args["codex-account-dir"]);
  const stop = () => stopDaemon(daemon);
  process.on("SIGINT", async () => {
    await stop();
    process.exit(130);
  });
  try {
    // One lane per harness, each with its own copy of the fixture project.
    await Promise.all(
      harnesses.map(async (harness) => {
        const project = path.join(root, `project-${harness}`);
        writeFixture(project);
        const outDir = path.join(passDir, "runs", harness);
        fs.mkdirSync(outDir, { recursive: true });
        for (const prompt of prompts) {
          const file = path.join(outDir, `${prompt.id}.json`);
          if (fs.existsSync(file) && !args.redo) {
            console.log(`${harness} ${prompt.id}: kept from an earlier run`);
            continue;
          }
          resetProject(project);
          const result = await runOne(bin, dataDir, project, harness, prompt, Number(args.timeout));
          fs.writeFileSync(file, JSON.stringify(result, null, 2));
          const asked = result.asks.map((ask) => (ask.ui ? `asked with a block, answered in ${ask.how === "block" ? "it" : "words"}; ` : "asked a plain question; ")).join("");
          const fence = `${asked}${/```ui/.test(result.final) ? "block" : "prose"}`;
          console.log(
            `${harness} ${prompt.id}: ${result.timedOut ? "TIMED OUT" : result.failed ? `failed (${result.failed})` : fence} in ${(result.wallMs / 1000).toFixed(0)}s`,
          );
        }
      }),
    );
  } finally {
    await stop();
  }
  const report = await scorePasses([passDir], path.join(root, "report"));
  console.log(`report: ${report}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
