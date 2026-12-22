// OpenAI-style: compare the weekend weather in three cities, the recommendation first (a helper component and a Choice).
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
        <Stat label="High" value={\`\${city.high}°\`} hint={\`Low \${city.low}°\`} />
        <Text size="sm" muted>Wind {city.wind} km/h</Text>
      </Card>
    )
  }
</script>
<Heading level={2}>{best.name} has the best weekend</Heading>
<Text>Warmest and driest of the three, with the lightest wind.</Text>
<Grid columns={3}>
  {cities.map(c => <CityCard key={c.name} city={c} />)}
</Grid>
<Heading level={3}>Chance of rain</Heading>
<Chart kind="bar" data={cities} x="name" y="rain" unit="%" height={140} />
<Choice label="Where should I plan the trip?" options={cities.map(c => c.name)} />
`;
