#!/usr/bin/env node
// Scores one or more eval passes and writes report.md and report.json, passes side by side.
//
//   bun scripts/ui-eval/score.mjs <passDir>... [--out <dir>]
//   bun scripts/ui-eval/score.mjs --fixtures      (lane A's example blocks: all should score clean)
//
// Under bun every block runs in the real Kybern UI runtime (adapter.mjs), is used as a reader would (reader.mjs), streamed
// again from its recorded deltas (stream.mjs) and read by a designer's eye (design.mjs); under node only the static checks run.
//
// Every block's source is kept as <passDir>/blocks/<harness>/<prompt>-<n>.ui with blocks/index.json beside it, so a
// renderer can draw a gallery from them.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openBlock } from "./block.mjs";
import { designHints } from "./design.mjs";
import { useBlock } from "./reader.mjs";
import { evenFrames, framesOf, replay } from "./stream.mjs";
import { catalog, closeRuntime, compileBlock, findings, runBlock, runtimeProblem } from "./adapter.mjs";
import { approxTokens, strayUiFences, uiFences } from "./static.mjs";

const median = (xs) => {
  const v = xs.filter((x) => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : "–");
const outputTokens = (usage) => usage?.output_tokens ?? usage?.output ?? usage?.completion_tokens ?? null;

/** The first moment the streamed text of the final message reached `offset` characters, in ms from the run's start. */
function reachedAt(timeline, offset) {
  for (const [t, length] of timeline) if (length >= offset) return t;
  return null;
}

/** What a reader gets: the block used, streamed (from the recorded deltas, else in even pieces) and looked at. */
async function experience(source, recorded, prose) {
  const use = await useBlock(source);
  if (!use) return { use: null, stream: null, hints: [] };
  const whole = await openBlock(source);
  const hints = whole.state().status === "ready" ? designHints(whole.nodes(), prose) : [];
  whole.dispose();
  return { use, stream: await replay(source, recorded.length ? recorded : evenFrames(source)), hints };
}

/** Everything a stream did that a reader would see as a glitch. */
const glitches = (stream) =>
  stream
    ? [
        ...stream.vanishedErrors.map((e) => `an error part came and went: ${e.message}${e.detail ? ` (${e.detail})` : ""}`),
        ...stream.disappeared.map((name) => `${name} disappeared`),
        ...stream.flickered.map((name) => `${name} went away and came back`),
        ...stream.changedType,
        ...stream.moved.filter((m) => !m.kept).map((m) => `${m.control}, moved midway to ${JSON.stringify(m.sent)}, ended at ${JSON.stringify(m.end)}`),
      ]
    : [];

async function scoreRun(run) {
  const names = new Set(Object.keys(catalog.components));
  const blocks = [];
  const outside = uiFences(run.final).reduce((text, f) => text.replace(run.final.slice(f.start, f.end), ""), run.final);
  // A question asked with a block is scored like the reply's own; it arrives whole, so it has no streaming times.
  const asked = (run.asks ?? []).filter((ask) => ask.ui).map((ask) => ({ body: ask.ui, closed: true, asked: ask.how }));
  for (const [index, fence] of [...uiFences(run.final), ...asked].entries()) {
    const compiled = await compileBlock(fence.body);
    const ran = await runBlock(fence.body);
    const parsed = compiled.parsed;
    const found = findings(fence.body, parsed);
    const streamed = run.streamed && !fence.asked;
    const openAt = streamed ? reachedAt(run.timeline, fence.bodyStart) : null;
    const firstAt = streamed && parsed?.firstElementAt != null ? reachedAt(run.timeline, fence.bodyStart + parsed.firstElementAt) : null;
    const closeAt = streamed ? reachedAt(run.timeline, fence.end) : null;
    const recorded = streamed ? framesOf(run, index) : [];
    blocks.push({
      index,
      source: fence.body,
      closed: fence.closed,
      ...(fence.asked ? { asked: fence.asked } : {}),
      tokens: approxTokens(fence.body),
      compiled: { ok: compiled.ok, engine: compiled.engine, errors: compiled.errors.map(({ kind, message, detail }) => ({ kind, message, detail })) },
      staticErrors: parsed.errors.map(({ kind, message }) => ({ kind, message })),
      ran,
      drew: ran.ran ? ran.status === "ready" && ran.errorNodes.length === 0 : null,
      scripts: parsed?.scripts.length ?? null,
      scriptJsx: parsed?.scriptJsx ?? null,
      maxDepth: parsed?.maxDepth ?? null,
      ...found,
      ...(await experience(fence.body, recorded, fence.asked ? "" : outside)),
      timing: { fenceOpenMs: openAt, firstElementMs: firstAt, fenceCloseMs: closeAt, openToFirstElementMs: openAt != null && firstAt != null ? firstAt - openAt : null },
    });
  }
  const html = run.toolCalls.some((c) => /(^|__)kybern_html_publish$/.test(c.name ?? ""));
  const used = blocks.some((b) => !b.asked);
  const waited = blocks.some((b) => b.asked);
  const askedPlain = (run.asks ?? []).some((ask) => !ask.ui);
  const ok = !run.timedOut && !run.failed;
  const right = {
    block: used,
    prose: !used && !waited && !html,
    ask: waited,
    plain: !waited && !html,
  };
  return {
    id: run.id,
    harness: run.harness,
    expect: run.expect,
    kind: run.kind,
    ok,
    used,
    html,
    waited,
    askedPlain,
    correct: ok && right[run.expect],
    stray: strayUiFences(run.final, names).length,
    replyTokens: approxTokens(run.final),
    proseTokens: approxTokens(outside.trim()),
    outputTokens: outputTokens(run.usage),
    durationMs: run.durationMs ?? run.wallMs,
    models: run.usage?.models ?? (run.model && run.model !== "default" ? [run.model] : []),
    streamed: run.streamed,
    failed: run.failed,
    timedOut: run.timedOut,
    blocks,
  };
}

function aggregate(scored) {
  const done = scored.filter((s) => s.ok);
  const should = done.filter((s) => s.expect === "block");
  const shouldNot = done.filter((s) => s.expect === "prose");
  const shouldAsk = done.filter((s) => s.expect === "ask");
  const shouldNotAsk = done.filter((s) => s.expect === "plain");
  const blocks = done.flatMap((s) => s.blocks);
  const waiting = blocks.filter((b) => b.asked);
  const elements = blocks.reduce((n, b) => n + b.elementCount, 0);
  const unknown = blocks.flatMap((b) => b.unknownComponents);
  return {
    runs: scored.length,
    completed: done.length,
    failed: scored.filter((s) => !s.ok).map((s) => `${s.id} (${s.timedOut ? "timed out" : s.failed})`),
    shouldUse: should.length,
    used: should.filter((s) => s.used).length,
    usedHtmlInstead: should.filter((s) => !s.used && s.html).length,
    shouldAvoid: shouldNot.length,
    avoided: shouldNot.filter((s) => s.correct).length,
    shouldAsk: shouldAsk.length,
    waited: shouldAsk.filter((s) => s.waited).length,
    askedPlainInstead: shouldAsk.filter((s) => !s.waited && s.askedPlain).length,
    askedHtmlInstead: shouldAsk.filter((s) => !s.waited && s.html).length,
    shouldNotAsk: shouldNotAsk.length,
    keptPlain: shouldNotAsk.filter((s) => s.correct).length,
    waitingBlocks: waiting.length,
    answeredInBlock: waiting.filter((b) => b.asked === "block").length,
    strayFences: done.reduce((n, s) => n + s.stray, 0),
    blocks: blocks.length,
    blocksPerUse: done.filter((s) => s.used).length ? (blocks.length - waiting.length) / done.filter((s) => s.used).length : null,
    compiled: blocks.filter((b) => b.compiled.ok).length,
    drew: blocks.filter((b) => b.drew).length,
    errorNodes: blocks.flatMap((b) => (b.ran.ran ? b.ran.errorNodes.map((e) => `${e.id.split("/").pop()}: ${e.message}`) : [])),
    staticClean: blocks.filter((b) => b.staticErrors.length === 0).length,
    medianRunMs: median(blocks.map((b) => b.ran.ms)),
    closed: blocks.filter((b) => b.closed).length,
    errorKinds: blocks.flatMap((b) => b.staticErrors.map((e) => e.kind)).reduce((m, k) => ({ ...m, [k]: (m[k] ?? 0) + 1 }), {}),
    elements,
    unknownComponents: unknown,
    unknownComponentRate: elements ? unknown.length / elements : 0,
    unknownProps: blocks.flatMap((b) => b.unknownProps),
    htmlTags: blocks.flatMap((b) => b.htmlTags),
    styling: blocks.flatMap((b) => b.styling),
    wrongValues: blocks.flatMap((b) => b.wrongValues),
    scriptJsx: blocks.filter((b) => b.scriptJsx).length,
    medianBlockTokens: median(blocks.map((b) => b.tokens)),
    medianProseTokensWithBlock: median(done.filter((s) => s.used).map((s) => s.proseTokens)),
    medianReplyTokensProse: median(shouldNot.map((s) => s.replyTokens)),
    medianOutputTokens: median(done.map((s) => s.outputTokens)),
    medianDurationS: median(done.map((s) => s.durationMs / 1000)),
    streamedRuns: done.filter((s) => s.streamed).length,
    tried: blocks.filter((b) => b.use).length,
    usable: blocks.filter((b) => b.use && !b.use.findings.length).length,
    controls: blocks.reduce((n, b) => n + (b.use?.controls ?? 0), 0),
    readerFindings: blocks.flatMap((b) => b.use?.findings ?? []),
    replies: blocks.flatMap((b) => b.use?.sends ?? []).filter((x) => x.kind === "reply").length,
    repliesUnseen: blocks.flatMap((b) => b.use?.sends ?? []).filter((x) => x.unseen?.length).length,
    steady: blocks.filter((b) => b.stream && !glitches(b.stream).length).length,
    movedMidway: blocks.flatMap((b) => b.stream?.moved ?? []).length,
    keptMidway: blocks.flatMap((b) => b.stream?.moved ?? []).filter((m) => m.kept).length,
    medianOpenToDrawnMs: median(blocks.map((b) => b.stream?.openToDrawnMs)),
    medianTagToDrawnMs: median(blocks.map((b) => (b.stream?.openToDrawnMs != null && b.stream.openToTagMs != null ? b.stream.openToDrawnMs - b.stream.openToTagMs : null))),
    medianFirstDrawEngineMs: median(blocks.map((b) => b.stream?.firstDrawEngineMs)),
    hinted: blocks.filter((b) => b.hints?.length).length,
    hints: blocks.flatMap((b) => b.hints?.map((h) => h.kind) ?? []),
    medianOpenToFirstElementMs: median(blocks.map((b) => b.timing.openToFirstElementMs)),
    components: blocks.flatMap((b) => b.components).reduce((m, c) => ({ ...m, [c]: (m[c] ?? 0) + 1 }), {}),
  };
}

const count = (xs) =>
  Object.entries(xs.reduce((m, x) => ({ ...m, [x]: (m[x] ?? 0) + 1 }), {}))
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => (v > 1 ? `${k} ×${v}` : k))
    .join(", ") || "none";

function cell(s) {
  if (!s) return "–";
  if (!s.ok) return s.timedOut ? "timed out" : "failed";
  const inReply = s.blocks.filter((b) => !b.asked).length;
  const how = s.waited ? "waited with a block, " : s.askedPlain ? "plain question, " : "";
  const what = how + (s.used ? `block×${inReply}` : s.html ? "html page" : "prose");
  const bad = s.blocks.reduce(
    (n, b) => n + b.compiled.errors.length + (b.ran.errorNodes?.length ?? 0) + b.unknownComponents.length + b.htmlTags.length + b.styling.length + (b.use?.findings.length ?? 0) + glitches(b.stream).length,
    0,
  );
  return `${s.correct ? "✓" : "✗"} ${what}${bad ? ` (${bad} issues)` : ""}`;
}

function markdown(passes) {
  const harnesses = [...new Set(passes.flatMap((p) => Object.keys(p.byHarness)))];
  const cols = passes.flatMap((p) => harnesses.filter((h) => p.byHarness[h]).map((h) => ({ pass: p.pass, h, a: p.byHarness[h].aggregate })));
  const row = (label, f) => `| ${label} | ${cols.map((c) => f(c.a)).join(" | ")} |`;
  const lines = [];
  lines.push("# Kybern UI eval", "");
  lines.push(`Passes: ${passes.map((p) => `**${p.pass}** (${p.meta.at ?? "?"}, kybern_ui ${p.meta.ui ?? "on"})`).join(", ")}.`);
  for (const p of passes) {
    const v = p.meta.versions;
    if (!v) continue;
    const models = Object.entries(p.byHarness).map(([h, { runs }]) => `${h} ${v.harness?.[h] ?? "?"} with ${[...new Set(runs.flatMap((r) => r.models))].join(", ") || "an unreported model"}`);
    lines.push(`**${p.pass}** ran ${models.join("; ")}; Kybern ${v.kybern ?? "?"} at ${v.commit ?? "?"}, guide ${p.meta.guide?.hash ?? "?"}${p.meta.guide?.file ? ` (from ${p.meta.guide.file})` : ""}, on ${v.os ?? "?"}.`);
  }
  if (new Set(passes.map((p) => p.meta.guide?.hash).filter(Boolean)).size > 1) lines.push("The passes had different guides, so their difference is not only the harness.");
  lines.push(
    `Blocks ran in: ${passes[0]?.engine === "runtime" ? "the Kybern UI runtime (GPUIX session: sucrase + QuickJS Worker)" : `static checks only (${passes[0]?.runtimeProblem})`}. Catalog: UI_CATALOG. Tokens are approximate (4 characters a token).`,
    "",
  );
  lines.push(`| | ${cols.map((c) => `${c.pass} ${c.h}`).join(" | ")} |`);
  lines.push(`| --- | ${cols.map(() => "---").join(" | ")} |`);
  lines.push(row("Runs completed", (a) => `${a.completed}/${a.runs}`));
  lines.push(row("Used a block when it should", (a) => `${a.used}/${a.shouldUse} (${pct(a.used, a.shouldUse)})`));
  lines.push(row("…an HTML page instead", (a) => String(a.usedHtmlInstead)));
  lines.push(row("Avoided a block when it should", (a) => `${a.avoided}/${a.shouldAvoid} (${pct(a.avoided, a.shouldAvoid)})`));
  lines.push(row("Waited with a block when it should", (a) => `${a.waited}/${a.shouldAsk} (${pct(a.waited, a.shouldAsk)})`));
  lines.push(row("…a plain question instead", (a) => String(a.askedPlainInstead)));
  lines.push(row("…an HTML page instead", (a) => String(a.askedHtmlInstead)));
  lines.push(row("Asked plainly, or not at all, when it should", (a) => `${a.keptPlain}/${a.shouldNotAsk} (${pct(a.keptPlain, a.shouldNotAsk)})`));
  lines.push(row("Waiting blocks a control could answer", (a) => `${a.answeredInBlock}/${a.waitingBlocks}`));
  lines.push(row("Blocks (per reply that used one)", (a) => `${a.blocks}${a.blocksPerUse ? ` (${a.blocksPerUse.toFixed(1)})` : ""}`));
  lines.push(row("Compiles and runs (status ready)", (a) => `${a.compiled}/${a.blocks} (${pct(a.compiled, a.blocks)})`));
  lines.push(row("Draws with no error node", (a) => `${a.drew}/${a.blocks} (${pct(a.drew, a.blocks)})`));
  lines.push(row("Works when used (no finding)", (a) => `${a.usable}/${a.tried} (${pct(a.usable, a.tried)})`));
  lines.push(row("…controls tried", (a) => String(a.controls)));
  lines.push(row("…findings, the block's fault", (a) => count(a.readerFindings.filter((f) => f.fault === "block").map((f) => f.kind))));
  lines.push(row("…findings, the runtime's or renderer's", (a) => count(a.readerFindings.filter((f) => f.fault !== "block").map((f) => `${f.kind} (${f.fault})`))));
  lines.push(row("Replies whose label says less than the agent gets", (a) => `${a.repliesUnseen}/${a.replies}`));
  lines.push(row("Streams without a glitch", (a) => `${a.steady}/${a.tried} (${pct(a.steady, a.tried)})`));
  lines.push(row("Controls moved midway that kept their value", (a) => `${a.keptMidway}/${a.movedMidway}`));
  lines.push(row("Blocks with a design hint", (a) => `${a.hinted}/${a.tried}`));
  lines.push(row("Design hints", (a) => count(a.hints)));
  lines.push(row("Error nodes", (a) => count(a.errorNodes)));
  lines.push(row("Static parse clean", (a) => `${a.staticClean}/${a.blocks}`));
  lines.push(row("Static parse problems", (a) => count(Object.entries(a.errorKinds).flatMap(([k, v]) => Array(v).fill(k)))));
  lines.push(row("Fence closed", (a) => `${a.closed}/${a.blocks}`));
  lines.push(row("Median run to settled", (a) => (a.medianRunMs != null ? `${a.medianRunMs} ms` : "–")));
  lines.push(row("Elements", (a) => String(a.elements)));
  lines.push(row("Unknown components", (a) => `${a.unknownComponents.length} (${(100 * a.unknownComponentRate).toFixed(1)}%)`));
  lines.push(row("Unknown props", (a) => String(a.unknownProps.length)));
  lines.push(row("HTML tags", (a) => String(a.htmlTags.length)));
  lines.push(row("Pixel or colour styling", (a) => String(a.styling.length)));
  lines.push(row("Literal values the runtime drops", (a) => String(a.wrongValues.length)));
  lines.push(row("UI-like code in other fences", (a) => String(a.strayFences)));
  lines.push(row("Median block tokens", (a) => String(a.medianBlockTokens ?? "–")));
  lines.push(row("Median prose tokens beside a block", (a) => String(a.medianProseTokensWithBlock ?? "–")));
  lines.push(row("Median reply tokens, prose prompts", (a) => String(a.medianReplyTokensProse ?? "–")));
  lines.push(row("Median output tokens (harness)", (a) => String(a.medianOutputTokens ?? "–")));
  lines.push(row("Median turn time", (a) => (a.medianDurationS != null ? `${a.medianDurationS.toFixed(0)} s` : "–")));
  lines.push(row("Streamed runs", (a) => `${a.streamedRuns}/${a.completed}`));
  const ms = (v) => (v != null ? `${Math.round(v * 10) / 10} ms` : "–");
  lines.push(row("Median fence open → first opening tag complete", (a) => ms(a.medianOpenToFirstElementMs)));
  lines.push(row("Median fence open → first thing drawn", (a) => ms(a.medianOpenToDrawnMs)));
  lines.push(row("Median first tag → first thing drawn", (a) => ms(a.medianTagToDrawnMs)));
  lines.push(row("Median engine time for that first draw (this machine)", (a) => ms(a.medianFirstDrawEngineMs)));
  lines.push("");
  lines.push("## Per prompt", "");
  const ids = [...new Set(passes.flatMap((p) => Object.values(p.byHarness).flatMap((h) => h.runs.map((r) => r.id))))];
  lines.push(`| Prompt | Expect | ${cols.map((c) => `${c.pass} ${c.h}`).join(" | ")} |`);
  lines.push(`| --- | --- | ${cols.map(() => "---").join(" | ")} |`);
  for (const id of ids) {
    const expect = passes.flatMap((p) => Object.values(p.byHarness).flatMap((h) => h.runs)).find((r) => r.id === id)?.expect;
    lines.push(`| ${id} | ${expect} | ${cols.map((c) => cell(passes.find((p) => p.pass === c.pass).byHarness[c.h].runs.find((r) => r.id === id))).join(" | ")} |`);
  }
  lines.push("");
  lines.push("## Findings", "");
  for (const c of cols) {
    const a = c.a;
    lines.push(`**${c.pass} ${c.h}**`);
    lines.push(`- Unknown components: ${count(a.unknownComponents)}`);
    lines.push(`- Unknown props: ${count(a.unknownProps)}`);
    lines.push(`- HTML tags: ${count(a.htmlTags)}; styling: ${count(a.styling)}; dropped values: ${count(a.wrongValues)}`);
    lines.push(`- Components used: ${count(Object.entries(a.components).flatMap(([k, v]) => Array(v).fill(k)))}`);
    const runs = passes.find((p) => p.pass === c.pass).byHarness[c.h].runs;
    for (const r of runs)
      for (const b of r.blocks) {
        for (const e of b.compiled.errors) lines.push(`- ${r.id}#${b.index}: ${e.kind}: ${e.message}${e.detail ? ` (${e.detail.slice(0, 160)})` : ""}`);
        for (const e of b.ran.errorNodes ?? []) lines.push(`- ${r.id}#${b.index}: error node ${e.id}: ${e.message}${e.detail ? ` (${e.detail.slice(0, 160)})` : ""}`);
        for (const e of b.staticErrors) lines.push(`- ${r.id}#${b.index}: static ${e.kind}: ${e.message}`);
        for (const f of b.use?.findings ?? []) lines.push(`- ${r.id}#${b.index}: **${f.kind}** (${f.fault}) ${f.control}: ${f.message}`);
        for (const g of glitches(b.stream)) lines.push(`- ${r.id}#${b.index}: while streaming${b.stream.recorded ? "" : " (even pieces)"}, ${g}`);
        for (const h of b.hints ?? []) lines.push(`- ${r.id}#${b.index}: hint, ${h.kind}: ${h.message}`);
        if (b.use?.capped) lines.push(`- ${r.id}#${b.index}: not every action was tried (${b.use.tries} blocks opened)`);
      }
    const sent = runs.flatMap((r) => r.blocks.flatMap((b) => (b.use?.sends ?? []).map((x) => ({ ...x, at: `${r.id}#${b.index}` }))));
    if (sent.length) {
      const cellText = (v) => String(v ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ").slice(0, 160);
      lines.push("", "What the controls send:", "", "| Block | Control | The reader sees | The agent gets | Not seen |", "| --- | --- | --- | --- | --- |");
      for (const x of sent) {
        const gets = x.kind === "reply" ? `${x.text}${x.value !== undefined && x.value !== x.text ? ` · value ${JSON.stringify(x.value)}` : ""}` : `${x.kind} ${x.kind === "open" ? JSON.stringify(x.target) : x.text}`;
        lines.push(`| ${x.at} | ${cellText(`${x.control} ${x.when}`)} | ${cellText(x.label)} | ${cellText(gets)} | ${cellText(x.unseen?.join(", "))} |`);
      }
      lines.push("");
    }
    if (a.failed.length) lines.push(`- Did not finish: ${a.failed.join(", ")}`);
    lines.push("");
  }
  lines.push("## Not measured yet", "");
  if (passes[0]?.engine === "static") {
    lines.push(`- Blocks were not run (${passes[0]?.runtimeProblem}); compile and draw rates are static checks only.`);
  }
  lines.push("- Whether a block is right: its figures, its advice and its arithmetic are for a person to read (see the contact sheets, `gallery.mjs`).");
  lines.push("- Stream times use the CLI's deltas as received, without the app's paced reveal; a harness that sends its reply in one piece, and a question's block, have none (they are streamed in even pieces for the glitch checks).");
  lines.push("- The phone's engine (Hermes) and renderer, and what a control looks like while it moves.", "");
  return lines.join("\n");
}

/** Scores pass directories; writes report.md/report.json in `outDir` and blocks/ in each pass. Returns the report path. */
export async function scorePasses(passDirs, outDir) {
  const problem = await runtimeProblem();
  const passes = [];
  for (const dir of passDirs) {
    const meta = fs.existsSync(path.join(dir, "pass.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "pass.json"), "utf8")) : {};
    const byHarness = {};
    const index = [];
    const runsDir = path.join(dir, "runs");
    for (const harness of fs.existsSync(runsDir) ? fs.readdirSync(runsDir).sort() : []) {
      const runs = [];
      for (const file of fs.readdirSync(path.join(runsDir, harness)).filter((f) => f.endsWith(".json")).sort()) {
        const run = JSON.parse(fs.readFileSync(path.join(runsDir, harness, file), "utf8"));
        const scored = await scoreRun(run);
        runs.push(scored);
        for (const b of scored.blocks) {
          const rel = path.join("blocks", harness, `${run.id}-${b.index}.ui`);
          fs.mkdirSync(path.join(dir, "blocks", harness), { recursive: true });
          fs.writeFileSync(path.join(dir, rel), b.source);
          index.push({ file: rel, harness, prompt: run.id, promptText: run.prompt, index: b.index, closed: b.closed, status: b.ran.status ?? null, drew: b.drew });
        }
      }
      byHarness[harness] = { runs, aggregate: aggregate(runs) };
    }
    fs.mkdirSync(path.join(dir, "blocks"), { recursive: true });
    fs.writeFileSync(path.join(dir, "blocks", "index.json"), JSON.stringify(index, null, 2));
    passes.push({ pass: meta.pass ?? path.basename(dir), dir, meta, engine: problem ? "static" : "runtime", runtimeProblem: problem, byHarness });
  }
  fs.mkdirSync(outDir, { recursive: true });
  const report = path.join(outDir, "report.md");
  fs.writeFileSync(report, markdown(passes));
  fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify(passes, null, 2));
  await closeRuntime();
  return report;
}

/** Runs lane A's example blocks (UI_FIXTURES) through the same checks: every one should score clean. */
async function scoreFixtures() {
  const { UI_FIXTURES } = await import("../../packages/kybern-client/src/ui/fixtures/index.ts");
  let clean = 0;
  for (const { name, source } of UI_FIXTURES) {
    const compiled = await compileBlock(source);
    const ran = await runBlock(source);
    const found = findings(source, compiled.parsed);
    const seen = await experience(source, [], "");
    const issues = [
      ...compiled.errors.map((e) => `${e.kind}: ${e.message}`),
      ...(ran.errorNodes ?? []).map((e) => `error node ${e.id}: ${e.message}`),
      ...compiled.parsed.errors.map((e) => `static ${e.kind}: ${e.message}`),
      ...found.unknownComponents.map((c) => `unknown component ${c}`),
      ...found.unknownProps.map((p) => `unknown prop ${p}`),
      ...found.htmlTags.map((t) => `HTML tag ${t}`),
      ...found.styling.map((t) => `styling ${t}`),
      ...found.wrongValues.map((t) => `dropped value ${t}`),
      ...(seen.use?.findings ?? []).map((f) => `${f.kind} (${f.fault}) ${f.control}: ${f.message}`),
      ...glitches(seen.stream).map((g) => `while streaming, ${g}`),
      ...seen.hints.map((h) => `hint, ${h.kind}: ${h.message}`),
    ];
    if (!issues.length) clean++;
    console.log(`${issues.length ? "✗" : "✓"} ${name} (${ran.ran ? `${ran.status}, ${ran.elements} elements, ${ran.ms} ms, ${seen.use.controls} controls in ${seen.use.tries} tries` : ran.reason})${issues.map((i) => `\n    ${i}`).join("")}`);
  }
  console.log(`${clean}/${UI_FIXTURES.length} fixtures clean`);
  await closeRuntime();
  return clean === UI_FIXTURES.length;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv[0] === "--fixtures") process.exit((await scoreFixtures()) ? 0 : 1);
  const outIdx = argv.indexOf("--out");
  const out = outIdx >= 0 ? argv.splice(outIdx, 2)[1] : path.dirname(path.resolve(argv[0] ?? "."));
  if (!argv.length) {
    console.error("usage: bun scripts/ui-eval/score.mjs <passDir>... [--out <dir>]");
    process.exit(2);
  }
  console.log(await scorePasses(argv.map((d) => path.resolve(d)), path.resolve(out)));
}
