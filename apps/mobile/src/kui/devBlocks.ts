// Blocks for the development gallery (`app/dev-ui.tsx`) that try what the shared fixtures leave out: every control, a
// slider the block clamps, long labels, wide tables, a picture whose address is made at run time, a block that fails.
import type { UiFixture } from "../../../../packages/kybern-client/src/ui/fixtures/index.ts";

export const DEV_BLOCKS: readonly UiFixture[] = [
  {
    name: "dev-controls",
    source: `<script>
  const [plan, setPlan] = useState("Monthly")
  const [seats, setSeats] = useState(4)
  const [audit, setAudit] = useState(true)
  const [region, setRegion] = useState("eu")
</script>
<Heading level={1}>Team plan</Heading>
<Segmented options={["Monthly", "Yearly"]} value={plan} onChange={setPlan} />
<Slider label="Seats, 8 at most" min={1} max={20} value={seats} onChange={v => setSeats(Math.min(v, 8))} format="{value} seats" />
<Select label="Region" options={[{ label: "Europe", value: "eu" }, { label: "United States", value: "us" }]} value={region} onChange={setRegion} />
<Switch label="Audit log" checked={audit} onChange={setAudit} />
<Checkbox label="Invoice by email" checked={audit} onChange={setAudit} />
<Stack direction="row">
  <Stat label="Per seat" value={plan === "Yearly" ? "$8" : "$10"} delta={plan === "Yearly" ? -2 : 0} better="down" />
  <Stat label="Total" value={"$" + seats * (plan === "Yearly" ? 96 : 10)} hint={plan === "Yearly" ? "a year" : "a month"} />
</Stack>
<Progress label="Seats used" value={seats} max={8} />
<TextField label="Workspace name" placeholder="Acme" />
<Stack direction="row" gap="sm"><Button variant="primary" onClick={() => kybern.reply("Buy it")}>Start the plan</Button><Button onClick={() => kybern.copy("ACME-42")}>Copy code</Button></Stack>`,
  },
  {
    name: "dev-charts",
    source: `<script>
  const days = Array.from({ length: 60 }, (_, i) => ({ day: "Day " + (i + 1), ms: Math.round(180 + 60 * Math.sin(i / 7) + i), p99: Math.round(320 + 90 * Math.sin(i / 5) + i) }))
  const share = [{ lang: "Rust", loc: 61 }, { lang: "TypeScript", loc: 31 }, { lang: "Kotlin and Swift", loc: 8 }]
  const team = [{ team: "API", open: 12 }, { team: "Mobile", open: 7 }, { team: "Desktop", open: 18 }, { team: "Infra", open: 4 }]
</script>
<Heading>Latency</Heading>
<Chart kind="line" data={days} x="day" y={["ms", "p99"]} unit="ms" />
<Heading>Open bugs</Heading>
<Chart kind="bar" data={team} x="team" y="open" height={140} />
<Heading>Code by language</Heading>
<Chart kind="pie" data={share} x="lang" y="loc" unit="%" />`,
  },
  {
    name: "dev-tables",
    source: `<script>
  const rows = [
    { plan: "Hobby", price: "$0", seats: 1, storage: "512 MB", region: "Shared", support: "Community" },
    { plan: "Team", price: "$25", seats: 10, storage: "50 GB", region: "EU or US", support: "Next business day" },
    { plan: "Enterprise", price: "$1,200", seats: 250, storage: "2 TB", region: "Any region", support: "24 hours, by phone" },
  ]
</script>
<Table rows={rows} />
<Table columns={["Endpoint", "p50", "p99"]} rows={[["GET /projects", "12 ms", "88 ms"], ["POST /threads/{id}/messages", "31 ms", "402 ms"], ["GET /usage", "9 ms", "—"]]} />
<Table>
  <Row header><Cell>Check</Cell><Cell>Result</Cell><Cell>Time</Cell></Row>
  <Row><Cell>typecheck</Cell><Cell><Badge tone="success">passed</Badge></Cell><Cell>14 s</Cell></Row>
  <Row><Cell>unit tests</Cell><Cell><Badge tone="danger">2 failed</Badge></Cell><Cell>48 s</Cell></Row>
</Table>`,
  },
  {
    name: "dev-text",
    source: `<Heading level={1}>Moving the queue to Postgres</Heading>
<Text>One database to back up, and jobs commit with the rows they belong to.</Text>
<Heading level={2}>What changes</Heading>
<List><Item>Workers claim jobs with <Kbd>SKIP LOCKED</Kbd></Item><Item>Retries live in one table, so a failed job can be read and replayed by hand</Item><Item><Card title="Redis goes away"><Text>Two alerts and one bill fewer.</Text></Card></Item></List>
<List ordered><Item>Ship the table</Item><Item>Write to both</Item><Item>Read from Postgres</Item></List>
<Heading level={3}>Order of work</Heading>
<Timeline><Event title="Schema merged" time="Mon" tone="success">Behind a flag.</Event><Event title="Dual writes" time="Wed" tone="accent">10% of jobs first.</Event><Event title="Redis off" time="Next week" /></Timeline>
<Callout tone="success" title="Safe to undo">Turn the flag off and the old queue is still full.</Callout>
<Callout tone="danger">Do not drain Redis before step 3.</Callout>
<Callout tone="info">Workers need no redeploy.</Callout>
<Stack direction="row" gap="sm"><Badge>draft</Badge><Badge tone="accent">3 services</Badge><Badge tone="warning">needs review</Badge></Stack>
<Tabs><Tab title="Before"><Text>Jobs in Redis, rows in Postgres.</Text></Tab><Tab title="After"><Text>Both in Postgres.</Text></Tab></Tabs>`,
  },
  {
    name: "dev-long-segments",
    source: `<script>const [c, setC] = useState("Amsterdam")</script>
<Segmented options={["Amsterdam", "San Francisco", "Rio de Janeiro", "Yogyakarta"]} value={c} onChange={setC} />
<Text>{c}</Text>`,
  },
  {
    name: "dev-images",
    source: `<script>const who = "me"</script>
<Image src="https://placehold.co/600x300.png" alt="Written in the block" />
<Image src={"https://placehold.co/600x300.png?from=" + who} alt="Address made at run time" />
<Image src="assets/missing.png" alt="Release diagram" />`,
  },
  {
    name: "dev-stress-charts",
    source: `<script>
const wave = Array.from({length:2000},(_, i)=>({t:i, v: i===1210 ? 400 : i>500&&i<700 ? null : 100+i%37}))
const weeks = Array.from({length:12},(_, i)=>({w:"W"+(40+i), p50:20+i, p90:48+i*2, p95:70+(i%4)*9, p99:130+(i%5)*22}))
const [at, setAt] = useState(1700)
</script>
<Text>{"Point " + at}</Text>
<Chart kind="line" unit="ms" data={wave} x="t" y="v" height={130} selected={at} onSelect={setAt} />
<Button onClick={() => setAt(at + 1)}>Next point</Button>
<Chart kind="bar" data={wave.map(w => ({day: "d" + w.t, v: w.v}))} x="day" y="v" height={110} />
<Chart kind="bar" unit="s" data={[{t:"network::relay::reconnects_after_sleep",s:41},{t:"session_import::imports_all_harnesses",s:28},{t:"mcp_gateway::pool::restarts_once",s:19},{t:"storage::vacuum_into",s:12}]} x="t" y="s" />
<Chart kind="bar" unit="%" data={[{m:"Jan",v:4},{m:"Feb",v:-3},{m:"Mar",v:-6},{m:"Apr",v:2},{m:"May",v:7}]} x="m" y="v" height={130} selected={2} />
<Chart kind="line" unit="$" data={[{y:2021,v:1200000},{y:2022,v:3400000},{y:2023,v:2900000},{y:2024,v:5100000}]} x="y" y="v" height={120} />
<Chart kind="line" unit="ms" data={weeks} x="w" y={["p50","p90","p95","p99"]} selected={7} onSelect={() => {}} />
<Chart kind="area" stacked data={weeks} x="w" y={["p50","p90","p95"]} height={130} />
<Chart kind="scatter" data={[{x:5,y:4},{x:1,y:3},{x:2,y:5},{x:7,y:8},{x:4,y:7},{x:6,y:9}]} x="x" y="y" />
<Chart kind="pie" data={["TypeScript","Rust","Swift","Kotlin","Python","Shell","CSS","HTML","SQL"].map((k, i)=>({k, v: Math.round(4000/(i+1))}))} x="k" y="v" />
<Chart kind="line" data={[{d:"Mon", v:4}]} x="d" y="v" height={110} />
<Chart data={[]} x="a" y="b" height={90} />`,
  },
  {
    name: "dev-stress-tables",
    source: `<Table columns={["File", "Lines"]} rows={Array.from({length:5000},(_, i)=>["src/module"+i+".ts", 120*i+7])} />
<Table columns={["Service","Region","Owner","Requests","p50","p95","p99","Errors","Cost","Last deploy","Status"]} rows={[["checkout-api","eu-west-1","Payments","1.2M","12 ms","48 ms","210 ms","0.02%","$412","2 d","Healthy"],["search","us-east-1","Discovery","8.4M","31 ms","90 ms","402 ms","0.11%","$1,204","5 h","Degraded"]]} />
<Table columns={Array.from({length:30},(_, i)=>"C"+(i+1))} rows={[Array.from({length:30},(_, i)=>i*3)]} />
<Table columns={["Approach", "What it does", "When it hurts"]} rows={[["Optimistic lock", "Writes check a version and retry when someone else got there first.", "Many writers on one row retry each other to a standstill."],["Queue", "One worker takes jobs in order.", "Latency is the queue's length."]]} />
<Table columns={["Name", "Count"]} rows={[]} />`,
  },
  {
    name: "dev-stress-parts",
    source: `<Heading level={2}>Donaudampfschifffahrtselektrizitätenhauptbetriebswerkbauunterbeamtengesellschaft</Heading>
<Text>Press <Kbd>⌘+K</Kbd>, type <Code>kybern doctor</Code> and look for <Badge tone="success">Passing</Badge>. It takes about a minute on a cold cache.</Text>
<Text>Set <Code>KYBERN_DATA_DIR</Code> to a <Text weight="semibold">scratch</Text> folder first.</Text>
<Card title="Outer"><Text>A card in a card is one group.</Text><Card title="Inner"><Callout tone="warning">A callout inside it.</Callout><File path="src/a/very/deep/folder/structure/that/goes/on/component.tsx" line={3} /><Code lang="ts">const x = 1</Code></Card><Choice label="Inside a card" options={["One", "Two"]} /></Card>
<Details summary="Open me" open><List><Item>One</Item><Item>Two with <Code>code</Code> in it</Item></List><Details summary="And me"><Text>Deep.</Text></Details></Details>
<Details summary="Closed"><Text>Hello.</Text></Details>
<Segmented options={Array.from({length:20},(_, i)=>"W"+(i+1))} value="W3" />
<Choice label="Which file?" options={Array.from({length:40},(_, i)=>"src/module"+i+".ts")} />
<Choice label="Which one?" options={[{label:"Rewrite the scheduler around a priority queue and drop the polling loop", hint:"About two weeks; touches every worker and the dashboard"},{label:"Leave it"}]} />
<Slider label="How many replicas should be drained at the same time" min={1} max={12} value={3} format="{value} of 12 replicas" />
<Code lang="diff">@@ -1,3 +1,3 @@
 import { z } from "zod"
-export const Order = z.object({ id: z.string() })
+export const Order = z.object({ id: z.string(), total: z.number() })</Code>`,
  },
  { name: "dev-broken", source: `<script>const a = </script><Text>never</Text>` },
];
