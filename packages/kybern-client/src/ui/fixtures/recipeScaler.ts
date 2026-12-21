// OpenAI-style: scale a recipe with a slider.
export default `<script>
  const base = 4
  const ingredients = [
    { name: "Spaghetti", amount: 400, unit: "g" },
    { name: "Guanciale", amount: 150, unit: "g" },
    { name: "Egg yolks", amount: 6, unit: "" },
    { name: "Pecorino Romano", amount: 60, unit: "g" },
    { name: "Black pepper", amount: 2, unit: "tsp" },
  ]
  const [servings, setServings] = useState(base)
  const scale = servings / base
  const fmt = (n) => n >= 10 ? Math.round(n) : Math.round(n * 4) / 4
</script>
<Heading level={2}>Carbonara for {servings}</Heading>
<Slider label="Servings" min={1} max={12} step={1} value={servings} onChange={setServings} format="{value} people" />
<Table
  columns={["Ingredient", "Amount"]}
  rows={ingredients.map(i => [i.name, \`\${fmt(i.amount * scale)} \${i.unit}\`.trim()])}
/>
{servings > 8 && <Callout tone="warning" title="Big batch">Cook the pasta in two pots so the water stays at a boil.</Callout>}
`;
