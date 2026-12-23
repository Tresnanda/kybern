// Screens by round, as a list of objects: desktop and phone together, each round under its name, in window and phone frames.
export default `<script>
  const rounds = [
    { name: "First round", shots: [{ src: "ui-fixtures/settings-before.png", caption: "Plain rows" }, { src: "ui-fixtures/settings-after.png", caption: "Rows on cards" }, { src: "ui-fixtures/phone-long.png", caption: "The whole page on a phone" }] },
    { name: "Second round", shots: [{ src: "ui-fixtures/settings-dark.png", caption: "Dark mode" }, { src: "ui-fixtures/phone-1.png", caption: "Phone" }] },
  ]
</script>
{rounds.map(r => <Stack key={r.name}><Heading>{r.name}</Heading><Gallery images={r.shots} /></Stack>)}
<Gallery device="phone" images={["ui-fixtures/phone-1.png", "ui-fixtures/phone-2.png"]} />
<Image src="ui-fixtures/settings-after.png" caption="One picture on its own" />
`;
