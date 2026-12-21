// OpenAI-style: compare the weekend weather in three cities and recommend one (a helper component and a Choice).
export default `<script>
  const cities = [
    { name: "Portland", high: 14, low: 7, rain: 70, wind: 18 },
    { name: "Seattle", high: 12, low: 6, rain: 85, wind: 22 },
    { name: "San Diego", high: 21, low: 13, rain: 5, wind: 11 },
  ]
  const score = c => c.high - c.rain / 10 - c.wind / 5
  const best = cities.reduce((a, b) => (score(b) > score(a) ? b : a))
  function CityCard({ city }) {
    return (
      <Card title={city.name} tone={city === best ? "success" : "neutral"}>
        <Stat label="High / low" value={\`\${city.high}° / \${city.low}°\`} />
        <Text size="sm" muted>Rain {city.rain}% · wind {city.wind} km/h</Text>
      </Card>
    )
  }
</script>
<Grid columns={3}>
  {cities.map(c => <CityCard key={c.name} city={c} />)}
</Grid>
<Chart kind="bar" data={cities} x="name" y={["high", "rain"]} height={160} />
<Callout tone="info" title={\`Go to \${best.name}\`}>Warmest and driest of the three, with the lightest wind.</Callout>
<Choice label="Plan the trip to" options={cities.map(c => ({ label: c.name, value: c.name, hint: \`\${c.high}°, rain \${c.rain}%\` }))} />
`;
