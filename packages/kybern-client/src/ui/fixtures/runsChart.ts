// OpenAI-style: a month of 5K runs; tap a point to compare it with the first run.
export default `<script>
  const runs = [
    { day: "Dec 2", min: 31.4 },
    { day: "Dec 5", min: 30.8 },
    { day: "Dec 9", min: 30.1 },
    { day: "Dec 12", min: 29.7 },
    { day: "Dec 16", min: 28.9 },
    { day: "Dec 19", min: 29.2 },
  ]
  const [pick, setPick] = useState(runs.length - 1)
  const first = runs[0], run = runs[pick]
  const best = Math.min(...runs.map(r => r.min))
</script>
<Chart kind="line" data={runs} x="day" y="min" height={180} selected={pick} onSelect={setPick} />
<Stack direction="row">
  <Stat label={run.day} value={\`\${run.min} min\`} delta={+(run.min - first.min).toFixed(1)} better="down" />
  <Stat label="Best" value={\`\${best} min\`} hint="Dec 16" />
  <Stat label="Pace" value={\`\${(run.min / 5).toFixed(2)} min/km\`} />
</Stack>
<Text muted>Tap a run to compare it with your first run of the month.</Text>
`;
