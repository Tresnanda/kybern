// The eval's own eyes: what it must catch in a block, and what it must leave alone. `bun test scripts/ui-eval` (the runtime
// needs Bun and GPUIX's dependencies; under Node these are skipped).
import assert from "node:assert/strict";
import { test } from "node:test";
import { runtimeProblem } from "./adapter.mjs";
import { openBlock } from "./block.mjs";
import { designHints } from "./design.mjs";
import { useBlock } from "./reader.mjs";
import { evenFrames, framesOf, replay } from "./stream.mjs";

const check = (await runtimeProblem()) ? test.skip : test;
const kinds = async (source) => (await useBlock(source)).findings.map((f) => `${f.kind} ${f.control}`).sort();

check("a handler that throws, a refused open and a button that does nothing", async () => {
  assert.deepEqual(
    await kinds(`<Button onClick={() => missing.go()}>Throw</Button>
<Button onClick={() => kybern.open({ kind: "file", path: "../../etc/passwd" })}>Open</Button>
<Button onClick={() => {}}>Nothing</Button>
<Button>Bare</Button>`),
    ['dead Button "Bare"', 'dead Button "Nothing"', 'refused Button "Open"', 'throws Button "Throw"'],
  );
});

check("a control that does not follow, one the block fights, and one that works", async () => {
  const found = await kinds(`<script>
  const [a, setA] = useState(3)
  const [b, setB] = useState(3)
</script>
<Slider label="Stuck" max={10} value={3} onChange={() => {}} />
<Slider label="Capped" max={10} value={a} onChange={v => setA(Math.min(v, 5))} />
<Slider label="Good" max={10} value={b} onChange={setB} />
<Text>{a} and {b}</Text>`);
  assert.ok(found.includes('does-not-follow Slider "Stuck"'));
  assert.ok(found.includes('fights Slider "Capped"'));
  assert.ok(!found.some((f) => f.includes("Good")), found.join("\n"));
});

check("a sum that fails at one end, and words the agent meant", async () => {
  const { findings } = await useBlock(`<script>const [n, setN] = useState(4)</script>
<Slider label="People" min={0} max={8} value={n} onChange={setN} />
<Stat label="Each pays" value={\`\${(100 / n).toFixed(2)} €\`} />
<Stat label="Half" value={n / 0 * 0} />
<Text>A missing key gives you undefined.</Text>`);
  assert.deepEqual(findings.map((f) => f.kind).sort(), ["bad-text", "empty-value"]);
  assert.match(findings.find((f) => f.kind === "bad-text").message, /at 0: .*Infinity/);
});

check("a way through that runs past its end, and one that stops", async () => {
  const quiz = (guard) => `<script>
  const parts = ["one", "two", "three"].map(name => ({ name }))
  const [i, setI] = useState(0)
</script>
<Text>{parts[i].name.toUpperCase()}</Text>
<Button onClick={() => setI(${guard ? "Math.min(i + 1, parts.length - 1)" : "i + 1"})}>Next</Button>
<Button onClick={() => setI(Math.max(0, i - 1))}>Back</Button>`;
  assert.deepEqual(await kinds(quiz(false)), ['error-node Button "Next"']);
  assert.deepEqual(await kinds(quiz(true)), [], "Back does nothing at the start and is not dead");
});

check("a timer is run for 30 seconds without waiting for them", async () => {
  const { findings, ticks } = await useBlock(`<script>
  const [left, setLeft] = useState(20)
  const [on, setOn] = useState(false)
  useInterval(() => setLeft(s => s - 1), on ? 1000 : null)
</script>
<Text>{"abcdefghijklmnopqrstuvwxyz"[left].toUpperCase()}</Text>
<Button onClick={() => setOn(true)}>Start</Button>`);
  assert.equal(ticks, 30);
  assert.deepEqual(findings.map((f) => f.kind), ["error-node"]);
});

check("a choice whose options all say the same, and what a label leaves out", async () => {
  const { findings, sends } = await useBlock(`<Choice options={[{ label: "Pilot", value: "pilot" }, { label: "Stay", value: "stay" }]}
  onChoose={o => kybern.reply(o.value === "pilot" ? "Run a pilot." : "Stay as it is.", o)} />
<Button onClick={() => kybern.reply("Delete the staging database and start.", { label: "Start" })}>Start</Button>`);
  assert.deepEqual(findings.map((f) => f.kind), ["same-reply"]);
  assert.deepEqual(sends.find((s) => s.label === "Start").unseen, ["delete", "staging", "database"]);
});

check("a segmented control whose value is none of its options", async () => {
  const { findings } = await useBlock(`<script>const [n, setN] = useState(2)</script>
<Slider label="Servings" min={1} max={4} value={n} onChange={setN} />
<Segmented options={[{ label: "2", value: 2 }, { label: "4", value: 4 }]} value={n} onChange={setN} />
<Text>{n}</Text>`);
  assert.deepEqual(findings.map((f) => [f.kind, f.fault]), [["wrong-option", "renderer"]]);
});

check("a stream: when something is drawn, an error that comes and goes, and a value that is lost", async () => {
  const source = `<Stack>
<Slider label="Days" max={9} value={days} onChange={setDays} />
<Stat label="Total" value={total} />
</Stack>
<script>const total = 3</script>`;
  const whole = `<script>const [days, setDays] = useState(1)</script>\n${source}`;
  const run = { final: `Hi\n\`\`\`ui\n${whole}\n\`\`\`\nBye`, timeline: [] };
  for (let at = 20, t = 100; at < run.final.length + 20; at += 20, t += 10) run.timeline.push([t, Math.min(at, run.final.length)]);
  const seen = await replay(whole, framesOf(run, 0));
  assert.equal(seen.recorded, true);
  assert.ok(seen.openToDrawnMs > seen.openToTagMs, "an open Stack shows nothing yet");
  assert.deepEqual(seen.moved, [{ control: 'Slider "Days"', sent: 9, end: 9, kept: true }]);

  // The part reads what a later script defines, so it fails until that script has arrived.
  const late = `<Stat label="Total" value={typeof sum === "undefined" ? missing : sum} />
<Stack><Text>${"More words to stream. ".repeat(4)}</Text></Stack>
<script>var sum = 3, missing = 0</script>`;
  const lateRun = await replay(late, evenFrames(late));
  assert.deepEqual([lateRun.vanishedErrors.length, lateRun.changedType, lateRun.disappeared], [1, [], []]);

  const reset = `<script>const [d, setD] = useState(1)</script>
<Slider label="Days" max={9} value={d} onChange={setD} />
<Text>{d} days</Text>
<script>const [ready, setReady] = useState(false); if (!ready) { setReady(true); setD(1) }</script>`;
  assert.deepEqual((await replay(reset, evenFrames(reset))).moved.map((m) => m.kept), [false]);
});

check("hints: a chart without its unit, two units on one axis, two main buttons; none for a good block", async () => {
  const hints = async (source, prose) => designHints((await openBlock(source)).nodes(), prose).map((h) => h.kind);
  const data = `data={[{ day: "Mon", ms: 12, pct: 40 }, { day: "Tue", ms: 18, pct: 55 }, { day: "Wed", ms: 15, pct: 52 }]}`;
  assert.deepEqual(await hints(`<Chart ${data} x="day" y="ms" />`), ["chart-unit"]);
  assert.deepEqual(await hints(`<Chart ${data} x="day" y="ms" unit="ms" />`), []);
  assert.deepEqual(await hints(`<Chart ${data} x="day" y={["ms", "pct"]} unit="ms" />`), ["mixed-units"]);
  assert.deepEqual(await hints(`<Stack direction="row"><Button variant="primary">Go</Button><Button variant="primary">Stop</Button></Stack>`), ["primary-buttons"]);
  const table = `<Table columns={["Library", "Size"]} rows={[["zod", "13 kB"], ["valibot", "1.4 kB"], ["arktype", "39 kB"], ["yup", "12 kB"]]} />`;
  assert.deepEqual(await hints(table, "- zod is 13 kB\n- valibot is 1.4 kB\n- arktype is 39 kB\n- yup is 12 kB"), ["repeated"]);
  assert.deepEqual(await hints(table, "I would take **valibot**: at 1.4 kB it is a tenth of zod."), []);
});
