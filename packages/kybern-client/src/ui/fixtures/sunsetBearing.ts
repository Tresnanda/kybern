// OpenAI-style: where the sun sets on a given day, as a compass drawing with a date slider.
export default `<script>
  const lat = 52.37 // Amsterdam
  const [day, setDay] = useState(355)
  const rad = Math.PI / 180
  const decl = -23.44 * Math.cos((360 / 365) * (day + 10) * rad)
  const azimuth = Math.acos(Math.max(-1, Math.min(1, Math.sin(decl * rad) / Math.cos(lat * rad)))) / rad
  const bearing = 360 - azimuth
  const date = new Date(Date.UTC(2026, 0, day))
  const label = date.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })
  const r = 72, cx = 100, cy = 96
  const at = (deg, d) => ({ x: cx + d * Math.sin(deg * rad), y: cy - d * Math.cos(deg * rad) })
  const sun = at(bearing, r)
</script>
<Drawing width={200} height={192}>
  <Circle cx={cx} cy={cy} r={r} tone="neutral" />
  {["N", "E", "S", "W"].map((name, i) => (
    <Label key={name} x={at(i * 90, r + 14).x} y={at(i * 90, r + 14).y + 4} anchor="middle" tone="muted">{name}</Label>
  ))}
  <Line x1={cx} y1={cy} x2={sun.x} y2={sun.y} tone="warning" width={2} />
  <Circle cx={sun.x} cy={sun.y} r={8} fill="warning" />
</Drawing>
<Slider label="Day" min={1} max={365} value={day} onChange={setDay} format={label} />
<Stat label="Sunset in Amsterdam" value={\`\${Math.round(bearing)}°\`} hint={Math.round(bearing) === 270 ? "Due west" : bearing < 270 ? "South of west" : "North of west"} />
`;
