// Coding: a pull request review: what it is about, each finding with its place in the code, and one button that acts on them.
export default `<script>
  const findings = [
    { level: "Must fix", title: "token logged on retry", file: "src/auth/refresh.ts", line: 57, note: "The retry path logs the whole request, bearer token included." },
    { level: "Should fix", title: "one query per row in the list view", file: "src/api/projects.ts", line: 120, note: "Each row loads its owner separately; 200 rows make 201 queries." },
    { level: "Minor", title: "no test for the empty state", file: "src/ui/ProjectList.tsx", line: 33, note: "Nothing covers zero projects." },
  ]
</script>
<Pr number={512} />
<Heading level={3}>Three findings, one to fix before merging</Heading>
{findings.map((f, i) => (
  <Details key={f.title} summary={\`\${f.level}: \${f.title}\`} open={i === 0}>
    <Text>{f.note}</Text>
    <File path={f.file} line={f.line} />
  </Details>
))}
<Button variant="primary" onClick={() => kybern.reply("Fix the must-fix finding and add the missing test.", { label: "Fix the findings" })}>Fix the findings</Button>
`;
