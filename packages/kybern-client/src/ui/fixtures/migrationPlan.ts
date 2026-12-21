// Coding: a database migration plan in steps, with a copy button per command.
export default `<script>
  const steps = [
    { title: "Add the nullable column", cmd: "ALTER TABLE orders ADD COLUMN region text;", risk: "low" },
    { title: "Backfill in batches", cmd: "UPDATE orders SET region = 'eu' WHERE id BETWEEN $1 AND $2;", risk: "medium" },
    { title: "Deploy readers", cmd: "kybern deploy api --canary 10", risk: "low" },
    { title: "Make it NOT NULL", cmd: "ALTER TABLE orders ALTER COLUMN region SET NOT NULL;", risk: "high" },
  ]
  const tone = { low: "success", medium: "warning", high: "danger" }
</script>
<Callout tone="warning" title="Downtime">None expected; step 4 takes a brief lock on orders (≈2 s at 40M rows).</Callout>
<Steps>
  {steps.map((s, i) => (
    <Step key={i} title={s.title}>
      <Stack direction="row" gap="sm" align="center">
        <Badge tone={tone[s.risk]}>{s.risk} risk</Badge>
        <Button variant="ghost" icon="link" onClick={() => kybern.copy(s.cmd)}>Copy</Button>
      </Stack>
      <Code lang="sql">{s.cmd}</Code>
    </Step>
  ))}
</Steps>
`;
