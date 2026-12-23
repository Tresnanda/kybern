// Proof of a change: one comparison, the phone screens beside each other, a file that is gone.
export default `<Heading level={1}>Settings are grouped by task</Heading>
<Text muted>Rows stand on cards and Save has a place of its own.</Text>
<Gallery compare>
  <Image src="ui-fixtures/settings-before.png" label="Before" />
  <Image src="ui-fixtures/settings-after.png" label="After" />
</Gallery>
<Heading>On the phone</Heading>
<Gallery>
  <Image src="ui-fixtures/phone-1.png" caption="Overview" />
  <Image src="ui-fixtures/phone-2.png" caption="Account" />
  <Image src="ui-fixtures/phone-3.png" caption="Account in dark mode" />
  <Image src="ui-fixtures/missing.png" caption="Sign out" />
</Gallery>
`;
