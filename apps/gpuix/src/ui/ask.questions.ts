// The questions `ask.agent.ts` asks, one per case `ask.verify.ts` drives.
const plain = (question: string, options: string[], more: object = {}) => [{ question, header: 'Question', options: options.map(label => ({ label })), ...more }]
const LIBRARIES = `<Heading level={2}>Which validation library?</Heading>
<Table columns={["Library", "Size", "Weekly downloads", "Types"]} rows={[["zod", "13.2 kB", "28M", "Inferred"], ["valibot", "1.4 kB", "2.1M", "Inferred"], ["ajv", "32 kB", "110M", "Separate"]]} />
<Choice options={[{ label: "zod", value: "zod", description: "What the team knows" }, { label: "valibot", value: "valibot", description: "A tenth of the size" }, { label: "ajv", value: "ajv", description: "JSON Schema, no inference" }]} />`
const BUDGET = `<script>
  const [budget, setBudget] = useState(140)
  const room = budget < 110 ? "Hostel, private room" : budget < 200 ? "Guesthouse in Graça" : "Hotel in Chiado"
  const meals = budget < 110 ? "Markets and bakeries" : budget < 200 ? "One sit-down meal a day" : "Two sit-down meals a day"
</script>
<Slider label="Budget per day" min={60} max={300} step={10} value={budget} onChange={setBudget} format="€{value}" />
<Grid columns={2}>
  <Stat label="Room" value={room} />
  <Stat label="Meals" value={meals} />
</Grid>
<Button variant="primary" onClick={() => kybern.reply(\`Plan for \${budget} euros a day.\`, { label: \`€\${budget} a day\`, value: { budget } })}>{\`Use €\${budget}\`}</Button>`

export const ASKS: Record<string, { questions: object[]; ui?: string; deadline_seconds?: number }> = {
  libraries: { questions: plain('Which validation library should I use?', ['zod', 'valibot', 'ajv']), ui: LIBRARIES },
  budget: { questions: plain('What is your daily budget?', ['Under €110', '€110 to €200', 'Over €200']), ui: BUDGET },
  deadline: { questions: plain('Which validation library should I use?', ['zod', 'valibot', 'ajv'], { default: 'valibot' }), ui: LIBRARIES, deadline_seconds: 30 },
  broken: { questions: plain('Which layout should I build?', ['Tabs', 'Sidebar']), ui: '<Choice options={[{ label: "Tabs" ' },
  throws: { questions: plain('Which layout should I build?', ['Tabs', 'Sidebar']), ui: '<Choice options={layouts.map(l => l.name)} />' },
  silent: { questions: plain('Which layout should I build?', ['Tabs', 'Sidebar']), ui: '<Grid columns={2}><Card title="Tabs"><Text>Two clicks to any setting.</Text></Card><Card title="Sidebar"><Text>One click, and room to grow.</Text></Card></Grid>' },
  plain: { questions: plain('Which layout should I build?', ['Tabs', 'Sidebar']) },
}
