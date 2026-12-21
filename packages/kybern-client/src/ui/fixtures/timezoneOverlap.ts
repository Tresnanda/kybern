// OpenAI-style: where three teams' working hours overlap, drawn as bars on a 24-hour axis.
export default `<script>
  const teams = [
    { city: "San Francisco", offset: -8, start: 9, end: 17 },
    { city: "London", offset: 0, start: 9, end: 17.5 },
    { city: "Jakarta", offset: 7, start: 9, end: 18 },
  ]
  const [zone, setZone] = useState("London")
  const ref = teams.find(t => t.city === zone)
  const toRef = (t, h) => ((h - t.offset + ref.offset) % 24 + 24) % 24
  const spans = teams.map(t => ({ ...t, from: toRef(t, t.start), to: toRef(t, t.end) }))
  const inSpan = (s, h) => s.from < s.to ? h >= s.from && h < s.to : h >= s.from || h < s.to
  const shared = Array.from({ length: 48 }, (_, i) => i / 2).filter(h => spans.every(s => inSpan(s, h)))
</script>
<Segmented options={teams.map(t => t.city)} value={zone} onChange={setZone} />
<Drawing width={240} height={90}>
  {spans.map((s, i) => (
    <Group key={s.city}>
      <Label x={0} y={i * 26 + 12} size="sm" tone="muted">{s.city}</Label>
      {s.from < s.to
        ? <Rect x={80 + s.from * 6.5} y={i * 26 + 2} width={(s.to - s.from) * 6.5} height={14} rx={3} fill="accent" />
        : <Group>
            <Rect x={80 + s.from * 6.5} y={i * 26 + 2} width={(24 - s.from) * 6.5} height={14} rx={3} fill="accent" />
            <Rect x={80} y={i * 26 + 2} width={s.to * 6.5} height={14} rx={3} fill="accent" />
          </Group>}
    </Group>
  ))}
  <Line x1={80} y1={84} x2={236} y2={84} tone="muted" />
</Drawing>
{shared.length
  ? <Callout tone="success" title="Overlap">{shared.length / 2} hours, from {shared[0]}:00 {zone} time.</Callout>
  : <Callout tone="warning" title="No overlap">No hour works for all three; rotate the early call.</Callout>}
`;
