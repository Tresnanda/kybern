// Coding: compare two libraries and let the reader pick (a handler that replies with more than the label).
export default `<script>
  const libs = [
    { name: "zod", size: "13.2 kB", weekly: "28M", style: "Method chains", why: "Nothing to migrate" },
    { name: "valibot", size: "1.4 kB", weekly: "2.1M", style: "Composed functions", why: "11.8 kB less on every page" },
  ]
  const choose = (name) => kybern.reply(\`Use \${name} for request validation.\`, { label: \`Use \${name}\`, value: { library: name } })
</script>
<Table
  columns={[{ key: "name", label: "Library" }, { key: "style", label: "Style" }, { key: "size", label: "Min + gzip" }, { key: "weekly", label: "Downloads a week" }]}
  rows={libs}
/>
<Choice label="Which one should I use?" options={libs.map(l => ({ label: l.name, value: l.name, hint: l.why }))} onChoose={choose} />
`;
