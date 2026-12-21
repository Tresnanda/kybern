// Coding: compare two libraries and let the reader pick (a handler that replies).
export default `<script>
  const libs = [
    { name: "zod", size: 13.2, weekly: "28M", types: "inferred", errors: "detailed" },
    { name: "valibot", size: 1.4, weekly: "2.1M", types: "inferred", errors: "detailed" },
  ]
  const [chosen, setChosen] = useState(null)
  const choose = (value) => {
    setChosen(value)
    kybern.reply(\`Use \${value} for request validation.\`, { label: \`Chose \${value}\`, value: { library: value } })
  }
</script>
<Table
  columns={[{ key: "name", label: "Library" }, { key: "size", label: "Min+gz (kB)" }, { key: "weekly", label: "Weekly downloads" }, { key: "errors", label: "Errors" }]}
  rows={libs}
/>
<Grid columns={2}>
  <Stat label="Bundle saved with valibot" value={\`\${(libs[0].size - libs[1].size).toFixed(1)} kB\`} better="down" delta={-(libs[0].size - libs[1].size)} />
  <Stat label="Ecosystem" value="zod" hint="tRPC, react-hook-form adapters" />
</Grid>
<Choice label="Which one?" options={libs.map(l => l.name)} onChoose={choose} />
{chosen && <Text muted>Sent: use {chosen}.</Text>}
`;
