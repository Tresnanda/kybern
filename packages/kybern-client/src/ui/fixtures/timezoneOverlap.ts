// OpenAI-style: where three teams' working hours fall, as bars on a labelled 24-hour axis in the reader's chosen zone.
export default `<script>
  const teams = [
    { city: "San Francisco", offset: -8, start: 9, end: 17 },
    { city: "London", offset: 0, start: 9, end: 17.5 },
    { city: "Jakarta", offset: 7, start: 9, end: 18 },
  ]
  const [zone, setZone] = useState("London")
  const ref = teams.find(t => t.city === zone)
  const local = (t, h) => ((h - t.offset + ref.offset) % 24 + 24) % 24
  const spans = teams.map(t => ({ ...t, from: local(t, t.start), to: local(t, t.end) }))
  const works = (s, h) => s.from < s.to ? h >= s.from && h < s.to : h >= s.from || h < s.to
  const half = Array.from({ length: 48 }, (_, i) => i / 2)
  const clock = h => \`\${String(Math.floor(h) % 24).padStart(2, "0")}:\${h % 1 ? "30" : "00"}\`
  const shared = other => {
    const hours = half.filter(h => works(other, h) && works(spans.find(s => s.city === zone), h))
    return hours.length ? \`\${clock(hours[0])}–\${clock(hours[hours.length - 1] + 0.5)}\` : "None"
  }
  const x = h => h * 20
</script>
<Segmented options={teams.map(t => t.city)} value={zone} onChange={setZone} />
<Drawing width={480} height={162}>
  {[6, 12, 18].map(h => <Line key={h} x1={x(h)} y1={0} x2={x(h)} y2={142} tone="neutral" />)}
  {[0, 6, 12, 18, 24].map(h => (
    <Label key={h} x={x(h)} y={158} anchor={h === 0 ? "start" : h === 24 ? "end" : "middle"} tone="muted">{clock(h)}</Label>
  ))}
  {spans.map((s, i) => {
    const bars = s.from < s.to ? [[s.from, s.to]] : [[s.from, 24], [0, s.to]]
    const fill = s.city === zone ? "accent" : "neutral"
    return (
      <Group key={s.city} transform={\`translate(0 \${i * 48})\`}>
        <Label x={0} y={12}>{s.city}</Label>
        {bars.map(([a, b]) => <Rect key={a} x={x(a)} y={20} width={x(b - a)} height={18} rx={5} fill={fill} />)}
      </Group>
    )
  })}
</Drawing>
<Table
  columns={["Team", \`Works, \${zone} time\`, "Shared hours"]}
  rows={spans.map(s => [s.city, \`\${clock(s.from)}–\${clock(s.to)}\`, s.city === zone ? "" : shared(s)])}
/>
`;
