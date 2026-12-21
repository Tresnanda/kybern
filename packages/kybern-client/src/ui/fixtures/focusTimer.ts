// A timer: useInterval, start and pause buttons, a meter.
export default `<script>
  const total = 25 * 60
  const [left, setLeft] = useState(total)
  const [running, setRunning] = useState(false)
  useInterval(() => setLeft(s => (s > 0 ? s - 1 : 0)), running && left > 0 ? 1000 : null)
  const mm = String(Math.floor(left / 60)).padStart(2, "0")
  const ss = String(left % 60).padStart(2, "0")
</script>
<Card title="Focus">
  <Heading level={1}>{mm}:{ss}</Heading>
  <Meter value={total - left} max={total} />
  <Stack direction="row" gap="sm">
    <Button variant="primary" icon={running ? "pause" : "play"} onClick={() => setRunning(r => !r)}>{running ? "Pause" : "Start"}</Button>
    <Button variant="ghost" onClick={() => { setRunning(false); setLeft(total) }}>Reset</Button>
  </Stack>
</Card>
`;
