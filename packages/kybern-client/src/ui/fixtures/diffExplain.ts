// Coding: explain a change with the diff and the three places that matter.
export default `<Callout tone="info" title="What changed">
  Retries moved from the HTTP client into the queue worker, so a failed upload is retried once per job instead of three times per request.
</Callout>
<Diff path="src/upload/worker.ts" />
<List>
  <Item><File path="src/upload/worker.ts" line={42} endLine={61} /> The worker now owns the backoff: 1s, 4s, 16s.</Item>
  <Item><File path="src/http/client.ts" line={88} /> The client no longer retries on 5xx; it returns the error.</Item>
  <Item><File path="src/upload/worker.test.ts" line={12} /> New test: three failures mark the job failed.</Item>
</List>
<Stack direction="row" gap="sm">
  <Badge tone="success">+64</Badge>
  <Badge tone="danger">−38</Badge>
  <Badge>3 files</Badge>
</Stack>
`;
