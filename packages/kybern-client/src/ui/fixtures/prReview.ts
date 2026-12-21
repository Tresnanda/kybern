// Coding: a pull request review summary with findings and a reply button.
export default `<script>
  const findings = [
    { tone: "danger", title: "Token logged on retry", file: "src/auth/refresh.ts", line: 57, note: "The retry path logs the whole request, bearer token included." },
    { tone: "warning", title: "N+1 query in the list view", file: "src/api/projects.ts", line: 120, note: "Each row loads its owner separately; 200 rows make 201 queries." },
    { tone: "info", title: "Missing test for the empty state", file: "src/ui/ProjectList.tsx", line: 33, note: "Nothing covers zero projects." },
  ]
</script>
<Stack direction="row" gap="sm" align="center">
  <Pr number={512} />
  <Commit sha="9f3c2ab" />
</Stack>
<Grid columns={3}>
  <Stat label="Must fix" value={findings.filter(f => f.tone === "danger").length} />
  <Stat label="Should fix" value={findings.filter(f => f.tone === "warning").length} />
  <Stat label="Nits" value={findings.filter(f => f.tone === "info").length} />
</Grid>
{findings.map(f => (
  <Details key={f.title} summary={f.title} open={f.tone === "danger"}>
    <Callout tone={f.tone}>{f.note}</Callout>
    <File path={f.file} line={f.line} />
  </Details>
))}
<Button variant="primary" onClick={() => kybern.reply("Fix the must-fix finding and add the missing test.", { label: "Fix the findings" })}>Ask to fix</Button>
`;
