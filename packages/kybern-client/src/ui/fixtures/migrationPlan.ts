// Coding: a database migration plan in steps, a command each, with a warning only on the step that needs one.
export default `<script>
  const steps = [
    { title: "Add the nullable column", why: "Safe to run any time: nothing reads it yet.", cmd: "ALTER TABLE orders ADD COLUMN region text;", lang: "sql" },
    { title: "Backfill in batches", why: "10,000 rows at a time, so replicas keep up.", cmd: "UPDATE orders SET region = 'eu'\\nWHERE id BETWEEN $1 AND $2;", lang: "sql" },
    { title: "Deploy the readers", why: "Watch the error rate for an hour before going on.", cmd: "kybern deploy api --canary 10", lang: "sh" },
    { title: "Make it NOT NULL", lock: "Takes a lock on orders for about 2 s at 40M rows. Run it outside peak hours.", cmd: "ALTER TABLE orders ALTER COLUMN region SET NOT NULL;", lang: "sql" },
  ]
</script>
<Steps>
  {steps.map(s => (
    <Step key={s.title} title={s.title}>
      {s.lock ? <Callout tone="warning" title="Short lock">{s.lock}</Callout> : <Text>{s.why}</Text>}
      <Code lang={s.lang}>{s.cmd}</Code>
    </Step>
  ))}
</Steps>
`;
