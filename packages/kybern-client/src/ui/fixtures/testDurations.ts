// Coding: test durations over the last ten CI runs, with a suite filter and the slowest tests.
export default `<script>
  const runs = [
    { run: "#4810", unit: 41, integration: 188, e2e: 402 },
    { run: "#4815", unit: 43, integration: 191, e2e: 395 },
    { run: "#4821", unit: 42, integration: 240, e2e: 410 },
    { run: "#4826", unit: 44, integration: 236, e2e: 398 },
    { run: "#4830", unit: 45, integration: 251, e2e: 420 },
    { run: "#4833", unit: 44, integration: 249, e2e: 415 },
    { run: "#4840", unit: 46, integration: 262, e2e: 431 },
    { run: "#4844", unit: 45, integration: 259, e2e: 428 },
    { run: "#4851", unit: 47, integration: 271, e2e: 440 },
    { run: "#4856", unit: 47, integration: 268, e2e: 436 },
  ]
  const [suite, setSuite] = useState("integration")
  const slow = [
    { test: "sync › resumes after a dropped socket", suite: "integration", s: 38.2 },
    { test: "import › 2,000 sessions", suite: "integration", s: 31.5 },
    { test: "checkout › pays with a saved card", suite: "e2e", s: 44.0 },
    { test: "parser › every fixture", suite: "unit", s: 6.1 },
  ].filter(t => t.suite === suite)
  const first = runs[0][suite], last = runs[runs.length - 1][suite]
  const slower = last - first
</script>
<Segmented options={["unit", "integration", "e2e"]} value={suite} onChange={setSuite} />
<Chart kind="area" data={runs} x="run" y={suite} unit="s" height={160} />
<Stat label={\`Since \${runs[0].run}\`} value={\`+\${slower} s\`} hint={\`\${Math.round((slower / first) * 100)}% slower\`} />
<Table columns={["Slowest tests", "Time"]} rows={slow.map(t => [t.test, \`\${t.s.toFixed(1)} s\`])} />
`;
