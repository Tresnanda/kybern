// Coding: explain a change with the diff and the three places that matter, one remark each.
export default `<Text>Retries moved from the HTTP client into the queue worker, so a failed upload is retried once per job instead of three times per request.</Text>
<Diff path="src/upload/worker.ts" />
<Heading level={3}>Where to look</Heading>
<List>
  <Item><File path="src/upload/worker.ts" line={42} endLine={61} /> The worker now owns the backoff: 1, 4, then 16 seconds.</Item>
  <Item><File path="src/http/client.ts" line={88} /> The client no longer retries on 5xx; it returns the error.</Item>
  <Item><File path="src/upload/worker.test.ts" line={12} /> New test: three failures mark the job failed.</Item>
</List>
`;
