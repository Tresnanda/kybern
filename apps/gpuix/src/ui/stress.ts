// Blocks that push on the layout, for the gallery (`KIT_SECTION=ui-stress`): what an agent writes on a bad day.
//   page 1  long words and labels, deep nesting, one element, empty data (in a narrow pane)
//   page 2  charts of 1, 2, 30 and 300 points, negative values, gaps, long names (in a narrow pane)
//   page 3  long and wide tables, many series, a pie with many parts (in the reply's column)
export interface UiStress { name: string; page: number; source: string }

const LONG = 'Donaudampfschifffahrtselektrizitätenhauptbetriebswerkbauunterbeamtengesellschaft'

export const UI_STRESS: readonly UiStress[] = [
  // Every control that moves, for `motion.verify.ts`: one slider the block clamps at 5, one whose change it refuses.
  { name: 'controls', page: 0, source: `<script>
const [day, setDay] = useState(0)
const [view, setView] = useState("Day")
const [few, setFew] = useState(2)
const [fixed] = useState(3)
const runs = [{d:"Mon",v:4},{d:"Tue",v:9},{d:"Wed",v:6},{d:"Thu",v:12},{d:"Fri",v:7}]
</script>
<Steps><Step title="First"><Text>One.</Text></Step><Step title="Second"><Text>Two.</Text></Step><Step title="Third"><Text>Three.</Text></Step></Steps>
<Segmented options={["Day","Week","Month"]} value={view} onChange={setView} />
<Chart kind="line" data={runs} x="d" y="v" unit="km" height={120} selected={day} onSelect={setDay} />
<Slider label="Clamped" min={0} max={10} value={few} onChange={v => setFew(Math.min(5, v))} />
<Slider label="Refused" min={0} max={10} value={fixed} onChange={() => {}} />
<Text size="sm">{"Block says " + few + " and " + view + " and " + day}</Text>
<Code lang="sh">pnpm install</Code>
<Button onClick={() => setDay(Math.min(4, day + 1))}>Next day</Button>
<Choice label="Heard by the block" options={["zod", "valibot"]} onChoose={() => {}} />
<Choice label="Answered" options={["Portland", "Seattle"]} />` },
  { name: 'long words', page: 1, source: `<Heading level={2}>${LONG}</Heading>
<Text>See https://example.com/a/very/long/path/that/never/breaks/because/it/has/no/spaces/at/all.html for more.</Text>
<Stack direction="row"><Stat label="A label that needs two lines to fit" value="1,284,993 requests" delta={-1200} /><Stat label="p95" value="12 ms" /></Stack>
<Callout tone="danger" title="${LONG}">org.springframework.context.annotation.AnnotationConfigApplicationContext</Callout>` },
  { name: 'long labels', page: 1, source: `<Segmented options={["Everything in this repository", "Only the changed files", "Nothing at all"]} value="Only the changed files" />
<Segmented options={["Everything", "Changed files", "Nothing"]} value="Everything" />
<Checkbox label="Run the integration tests again after the migration has finished on every replica" checked />
<Switch label="Keep the old column until the next release" />
<Stack direction="row" gap="sm"><Button variant="primary">Apply to every environment</Button><Button>Preview the changes</Button><Button variant="ghost">Skip</Button></Stack>
<Slider label="How many replicas should be drained at the same time" min={1} max={12} value={3} format="{value} of 12 replicas" />
<Choice label="Which one?" options={[{label:"Rewrite the scheduler around a priority queue and drop the polling loop", hint:"About two weeks; touches every worker and the dashboard"},{label:"Leave it"}]} />` },
  { name: 'nested', page: 1, source: `<Card title="Outer"><Text>A card in a card is one group.</Text><Card title="Inner"><Callout tone="warning">A callout inside it.</Callout><Card title="Innermost"><File path="src/a/very/deep/folder/structure/that/goes/on/component.tsx" line={3} /><Code lang="ts">const x = 1</Code></Card></Card></Card>
<Details summary="Open me" open><List><Item>One</Item><Item>Two with <Code inline>code</Code> in it</Item></List><Details summary="And me"><Text>Deep.</Text></Details></Details>` },
  { name: 'one stat', page: 1, source: `<Stat label="Open issues" value={12} />` },
  { name: 'one badge', page: 1, source: `<Badge tone="success">Passing</Badge>` },
  { name: 'inline marks', page: 1, source: `<Text>Press <Kbd>⌘+K</Kbd>, type <Code>kybern doctor</Code> and look for <Badge tone="success">Passing</Badge>. It takes about a minute on a cold cache.</Text>
<Text>Set <Code>KYBERN_DATA_DIR</Code> to a <Text weight="semibold">scratch</Text> folder first.</Text>` },
  { name: 'empty', page: 1, source: `<Table columns={["Name", "Count"]} rows={[]} /><Chart data={[]} x="a" y="b" height={90} />` },
  { name: 'mixed list', page: 1, source: `<List ordered><Item>First thing</Item><Item>Second thing, which runs on for long enough to wrap onto another line in a narrow pane</Item></List>
<List><Item><Card title="A card"><Text>With words.</Text></Card></Item><Item><Card title="Another"><Text>With words.</Text></Card></Item></List>` },
  { name: '1 point', page: 2, source: `<Chart kind="line" data={[{d:"Mon", v:4}]} x="d" y="v" height={110} />` },
  { name: '2 points', page: 2, source: `<Chart kind="area" data={[{d:"Mon", v:4},{d:"Tue", v:9}]} x="d" y="v" height={110} />` },
  { name: '30 points, gaps', page: 2, source: `<Chart kind="line" unit="ms" data={Array.from({length:30},(_, i)=>({d:"Dec "+(i+1), v: i>9&&i<14||i===16||i===18 ? null : Math.round(120+40*Math.sin(i/3))}))} x="d" y="v" height={130} />` },
  { name: '300 points', page: 2, source: `<Chart kind="area" unit="%" data={Array.from({length:300},(_, i)=>({t:i, cpu: Math.round(50+30*Math.sin(i/20)+12*Math.sin(i*1.7))}))} x="t" y="cpu" height={130} />` },
  { name: 'negative bars', page: 2, source: `<Chart kind="bar" unit="%" data={[{m:"Jan",v:4},{m:"Feb",v:-3},{m:"Mar",v:-6},{m:"Apr",v:2},{m:"May",v:7}]} x="m" y="v" height={130} selected={2} />` },
  { name: 'negative line', page: 2, source: `<Chart kind="area" unit="°C" data={[{m:"Mon",v:4},{m:"Tue",v:-3},{m:"Wed",v:-6},{m:"Thu",v:2},{m:"Fri",v:7}]} x="m" y="v" height={130} />` },
  { name: 'long names', page: 2, source: `<Chart kind="bar" unit="s" data={[{t:"network::relay::reconnects_after_sleep",s:41},{t:"session_import::imports_all_harnesses",s:28},{t:"mcp_gateway::pool::restarts_once",s:19},{t:"storage::vacuum_into",s:12}]} x="t" y="s" />` },
  { name: '30 bars', page: 2, source: `<Chart kind="bar" data={Array.from({length:30},(_, i)=>({d:"Dec "+(i+1), v: Math.round(1200+900*Math.sin(i/4))}))} x="d" y="v" height={130} />` },
  { name: 'big numbers', page: 2, source: `<Chart kind="line" unit="$" data={[{y:2021,v:1200000},{y:2022,v:3400000},{y:2023,v:2900000},{y:2024,v:5100000}]} x="y" y="v" height={120} />` },
  { name: '2,000 values', page: 4, source: `<script>
const wave = Array.from({length:2000},(_, i)=>({t:i, v: i===1210 ? 400 : i>500&&i<700 ? null : 100+i%37}))
const [at, setAt] = useState(1700)
</script>
<Text>{"Point " + at}</Text>
<Chart kind="line" unit="ms" data={wave} x="t" y="v" height={130} selected={at} onSelect={setAt} />
<Chart kind="bar" data={wave.map(w => ({day: "d" + w.t, v: w.v}))} x="day" y="v" height={110} />` },
  { name: '5,000 rows', page: 4, source: `<Table columns={["File", "Lines"]} rows={Array.from({length:5000},(_, i)=>["src/module"+i+".ts", 120*i+7])} />` },
  { name: '30 columns', page: 4, source: `<Table columns={Array.from({length:30},(_, i)=>"C"+(i+1))} rows={[Array.from({length:30},(_, i)=>i*3)]} />` },
  { name: '40 options', page: 4, source: `<Choice label="Which file?" options={Array.from({length:40},(_, i)=>"src/module"+i+".ts")} />` },
  { name: '20 segments', page: 4, source: `<Segmented options={Array.from({length:20},(_, i)=>"W"+(i+1))} value="W3" />` },
  { name: '40 rows', page: 3, source: `<Table columns={["File", "Language", "Lines", "Size", "Changed"]} rows={Array.from({length:40},(_, i)=>["src/module"+i+".ts", i%3?"TypeScript":"Rust", 120*i+7, (i*1.7+0.4).toFixed(1)+" kB", (i%9)+" d"])} />` },
  { name: 'wide table', page: 3, source: `<Table columns={["Service","Region","Owner","Requests","p50","p95","p99","Errors","Cost","Last deploy","Status"]} rows={[["checkout-api","eu-west-1","Payments","1.2M","12 ms","48 ms","210 ms","0.02%","$412","2 d","Healthy and serving traffic"],["search-indexer","us-east-1","Discovery","840k","8 ms","31 ms","96 ms","0.4%","$188","5 h","Degraded"]]} />` },
  { name: 'words table', page: 3, source: `<Table columns={["Approach", "What it does", "When it hurts"]} rows={[["Optimistic lock", "Writes check a version and retry when someone else got there first.", "Many writers on one row retry each other to a standstill."],["Queue", "One worker applies every write in order.", "The queue is one more thing to run and watch."]]} />` },
  { name: 'child rows', page: 3, source: `<Table><Row header><Cell>Check</Cell><Cell>State</Cell><Cell align="end">Time</Cell></Row><Row><Cell>Lint</Cell><Cell><Badge tone="success">Passed</Badge></Cell><Cell>12 s</Cell></Row><Row><Cell>Integration tests</Cell><Cell><Badge tone="danger">Failed</Badge></Cell><Cell>4 m</Cell></Row></Table>` },
  { name: 'four series', page: 3, source: `<Chart kind="line" unit="ms" data={Array.from({length:12},(_, i)=>({w:"W"+(40+i), p50:20+i, p90:48+i*2, p95:70+(i%4)*9, p99:130+(i%5)*22}))} x="w" y={["p50","p90","p95","p99"]} selected={7} onSelect={() => {}} />` },
  { name: 'stacked', page: 3, source: `<Chart kind="area" stacked data={Array.from({length:12},(_, i)=>({w:"W"+(40+i), Claude:30+i*3, Codex:18+(i%4)*4, Other:6+(i%3)}))} x="w" y={["Claude","Codex","Other"]} /><Chart kind="bar" stacked height={130} data={Array.from({length:8},(_, i)=>({w:"W"+(40+i), Claude:30+i*3, Codex:18+(i%4)*4, Other:6+(i%3)}))} x="w" y={["Claude","Codex","Other"]} />` },
  { name: 'many slices', page: 3, source: `<Chart kind="pie" data={["TypeScript","Rust","Swift","Kotlin","Python","Shell","CSS","HTML","SQL"].map((k, i)=>({k, v: Math.round(4000/(i+1))}))} x="k" y="v" />` },
  { name: 'timeline', page: 3, source: `<Timeline><Event title="Deployed" time="09:12" tone="success"><Text size="sm" muted>Version 0.32.0 to every region.</Text></Event><Event title="Error rate rose" time="09:20" tone="danger" /><Event title="Rolled back" time="09:31" /></Timeline>` },
]
