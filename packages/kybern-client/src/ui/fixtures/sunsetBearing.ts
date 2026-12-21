// OpenAI-style: where the sun sets on a given day, as a compass drawing with a date slider.
export default `<script>
  const lat = 52.37 // Amsterdam
  const [day, setDay] = useState(355)
  const rad = Math.PI / 180
  const decl = -23.44 * Math.cos((360 / 365) * (day + 10) * rad)
  const azimuth = Math.acos(Math.max(-1, Math.min(1, -Math.sin(decl * rad) / Math.cos(lat * rad)))) / rad
  const bearing = 360 - azimuth
  const date = new Date(Date.UTC(2026, 0, day))
  const label = date.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })
  const r = 80, cx = 100, cy = 100
  const end = { x: cx + r * Math.sin(bearing * rad), y: cy - r * Math.cos(bearing * rad) }
</script>
<Drawing width={200} height={200}>
  <Circle cx={cx} cy={cy} r={r} tone="muted" />
  <Label x={cx} y={14} anchor="middle" tone="muted">N</Label>
  <Label x={cx} y={196} anchor="middle" tone="muted">S</Label>
  <Label x={8} y={104} tone="muted">W</Label>
  <Label x={186} y={104} tone="muted">E</Label>
  <Line x1={cx} y1={cy} x2={end.x} y2={end.y} tone="warning" width={3} />
  <Circle cx={end.x} cy={end.y} r={6} fill="warning" tone="warning" />
</Drawing>
<Slider label="Day" min={1} max={365} value={day} onChange={setDay} format={label} />
<Stat label={\`Sunset bearing on \${label}\`} value={\`\${Math.round(bearing)}°\`} hint={bearing < 270 ? "south of west" : "north of west"} />
`;
