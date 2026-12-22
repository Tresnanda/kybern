// Ten realistic blocks built by hand on the contract (`fixture.ts`), as the runtime would commit them, and a board of
// every component. They test layout without the runtime: the gallery's catalog and streaming strip, and the unit tests.
// The real ```ui sources (run through the engine) are `UI_FIXTURES` in packages/kybern-client.
import { UI_FIXTURES } from '../../../../packages/kybern-client/src/ui/fixtures/index.ts'
import { UI_STRESS } from './stress.ts'
import { el, fail, type Draft, type FixtureProgram } from './fixture.ts'

export interface UiExample { title: string; program: FixtureProgram }

const runs = [
  { day: 'Nov 4', min: 32.6 }, { day: 'Nov 11', min: 31.9 }, { day: 'Nov 18', min: 32.2 }, { day: 'Nov 25', min: 31.0 },
  { day: 'Dec 2', min: 31.4 }, { day: 'Dec 9', min: 30.1 }, { day: 'Dec 16', min: 28.9 },
]
const runs5k: FixtureProgram = ({ state, on }) => {
  const [pick, setPick] = state('pick', runs.length - 1)
  const run = runs[pick]!, first = runs[0]!
  return [
    el('Chart', { kind: 'line', data: runs, x: 'day', y: 'min', unit: 'min', height: 180, selected: pick, onSelect: on('pick', i => setPick(i as number)) }),
    el('Stack', { direction: 'row' },
      el('Stat', { label: run.day, value: `${run.min} min`, delta: Number((run.min - first.min).toFixed(1)), better: 'down', hint: 'Against your first run this block' }),
      el('Stat', { label: 'Best', value: `${Math.min(...runs.map(r => r.min))} min` }),
      el('Stat', { label: 'Pace', value: `${(run.min / 5).toFixed(2)} min/km` })),
  ]
}

const ingredients = [
  { name: 'Flour', grams: 250, cups: 2 }, { name: 'Butter', grams: 115, cups: 0.5 }, { name: 'Sugar', grams: 100, cups: 0.5 },
  { name: 'Eggs', grams: 2, cups: 2, count: true }, { name: 'Milk', grams: 120, cups: 0.5 },
]
const recipe: FixtureProgram = ({ state, on }) => {
  const [servings, setServings] = state('servings', 4)
  const [units, setUnits] = state('units', 'Metric')
  const f = servings / 4
  return [
    el('Stack', { direction: 'row', justify: 'between', align: 'center' },
      el('Heading', { level: 3 }, 'Brown butter loaf'),
      el('Segmented', { options: ['Metric', 'Imperial'], value: units, onChange: on('units', v => setUnits(v as string)) })),
    el('Slider', { label: 'Servings', min: 1, max: 12, value: servings, onChange: on('servings', v => setServings(v as number)) }),
    el('Table', {
      columns: [{ key: 'name', label: 'Ingredient' }, { key: 'amount', label: 'Amount', align: 'end' }],
      rows: ingredients.map(i => ({ name: i.name, amount: i.count ? `${Math.round(i.grams * f)}` : units === 'Metric' ? `${Math.round(i.grams * f)} g` : `${Number((i.cups * f).toFixed(2))} cup` })),
    }),
    el('Text', { size: 'sm', muted: true }, `Bake 50–55 minutes at 175 °C. ${servings > 6 ? 'Use two tins past six servings.' : ''}`.trim()),
  ]
}

// Working hours in UTC: San Francisco 17–01, London 9–17, Jakarta 2–10.
const zones = [{ city: 'San Francisco', from: 17, to: 25 }, { city: 'London', from: 9, to: 17 }, { city: 'Jakarta', from: 2, to: 10 }]
const timeZones: FixtureProgram = ({ state, on }) => {
  const [hour, setHour] = state('hour', 9)
  const inside = (z: typeof zones[number], h: number) => (h >= z.from && h < z.to) || (h + 24 >= z.from && h + 24 < z.to)
  const local = (offset: number) => { const h = (hour + offset + 24) % 24; return `${String(h).padStart(2, '0')}:00` }
  return [
    el('Drawing', { width: 480, height: 128, label: 'Working hours by city over a UTC day' },
      ...zones.flatMap((z, i) => [
        el('Label', { x: 0, y: 26 + i * 34, tone: 'muted', size: 'md' }, z.city),
        el('Rect', { x: 120 + (z.from % 24) * 15, y: 14 + i * 34, width: Math.min(24 - (z.from % 24), z.to - z.from) * 15, height: 18, rx: 4, fill: 'info' }),
        z.to > 24 ? el('Rect', { x: 120, y: 14 + i * 34, width: (z.to - 24) * 15, height: 18, rx: 4, fill: 'info' }) : null,
      ].filter(Boolean) as Draft[]),
      el('Line', { x1: 120 + hour * 15 + 7.5, y1: 6, x2: 120 + hour * 15 + 7.5, y2: 112, tone: 'danger', width: 2 }),
      el('Label', { x: 120, y: 124, tone: 'muted' }, '00'), el('Label', { x: 300, y: 124, tone: 'muted', anchor: 'middle' }, '12 UTC'), el('Label', { x: 480, y: 124, tone: 'muted', anchor: 'end' }, '24')),
    el('Slider', { label: 'Meeting (UTC)', min: 0, max: 23, value: hour, format: '{value}:00', onChange: on('hour', v => setHour(v as number)) }),
    el('Grid', { columns: 3 },
      el('Stat', { label: 'San Francisco', value: local(-8), hint: inside(zones[0]!, hour) ? 'Working hours' : 'Outside hours' }),
      el('Stat', { label: 'London', value: local(0), hint: inside(zones[1]!, hour) ? 'Working hours' : 'Outside hours' }),
      el('Stat', { label: 'Jakarta', value: local(7), hint: inside(zones[2]!, hour) ? 'Working hours' : 'Outside hours' })),
  ]
}

const cities = [
  { city: 'Lisbon', high: 15, low: 9, rain: 9 }, { city: 'Portland', high: 8, low: 3, rain: 18 },
  { city: 'Kyoto', high: 10, low: 2, rain: 5 }, { city: 'Cape Town', high: 26, low: 16, rain: 2 },
]
const weather: FixtureProgram = ({ state, on }) => {
  const [pick, setPick] = state('city', 0)
  return [
    el('Chart', { kind: 'bar', data: cities, x: 'city', y: ['high', 'low'], unit: '°C', height: 170, selected: pick, onSelect: on('city', i => setPick(i as number)) }),
    el('Table', { columns: [{ key: 'city', label: 'City' }, { key: 'high', label: 'High °C' }, { key: 'low', label: 'Low °C' }, { key: 'rain', label: 'Rain days' }], rows: cities }),
    el('Choice', { options: cities.map(c => c.city) }, el('Text', { size: 'sm', muted: true }, 'Where should the offsite go?')),
  ]
}

const stepper: FixtureProgram = () => [
  el('Steps', null,
    el('Step', { title: 'Create the new key' }, el('Code', { lang: 'bash' }, 'openssl genpkey -algorithm ed25519 -out signing-2027.pem')),
    el('Step', { title: 'Add it to the keyring' }, el('Text', null, 'Upload the public half to the release keyring before anything signs with it.'), el('Code', { lang: 'bash' }, 'kybern keys add signing-2027.pem --role release')),
    el('Step', { title: 'Sign a dry run' }, el('Text', null, 'Build a dev release and check that both keys verify it.')),
    el('Step', { title: 'Switch CI' }, el('Text', null, 'Point RELEASE_SIGNING_KEY at the new secret.'), el('Callout', { tone: 'warning', title: 'Keep the old key' }, el('Text', null, 'Installs from before 0.30 still verify with it until they update.'))),
    el('Step', { title: 'Publish the key' }, el('Text', null, 'Add the fingerprint to the website and RELEASING.md.')),
    el('Step', { title: 'Retire the old key' }, el('Text', null, 'After 90 days, remove it from the keyring.'))),
]

/** The sun's bearing at sunset through the year at 52° N, by month (degrees from north). */
const sunset = [233, 248, 266, 284, 300, 307, 303, 290, 272, 254, 237, 229]
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const bearing: FixtureProgram = ({ state, on }) => {
  const [month, setMonth] = state('month', 11)
  const b = sunset[month]!
  const rad = (b * Math.PI) / 180
  const cx = 160, cy = 120, r = 92
  const tip = { x: cx + r * Math.sin(rad), y: cy - r * Math.cos(rad) }
  return [
    el('Drawing', { width: 320, height: 240, label: `Sunset bearing in ${MONTHS[month]}: ${b}°` },
      el('Circle', { cx, cy, r, tone: 'muted' }),
      el('Circle', { cx, cy, r: 3, fill: 'muted' }),
      ...[['N', 0], ['E', 90], ['S', 180], ['W', 270]].map(([name, deg]) => {
        const a = ((deg as number) * Math.PI) / 180
        return el('Label', { x: cx + (r + 14) * Math.sin(a), y: cy - (r + 14) * Math.cos(a) + 4, anchor: 'middle', tone: 'muted' }, name as string)
      }),
      el('Path', { d: `M ${cx + r * Math.sin((229 * Math.PI) / 180)} ${cy - r * Math.cos((229 * Math.PI) / 180)} A ${r} ${r} 0 0 1 ${cx + r * Math.sin((307 * Math.PI) / 180)} ${cy - r * Math.cos((307 * Math.PI) / 180)}`, tone: 'warning', width: 3 }),
      el('Line', { x1: cx, y1: cy, x2: tip.x, y2: tip.y, tone: 'accent', width: 2 }),
      el('Circle', { cx: tip.x, cy: tip.y, r: 9, fill: 'warning' }),
      el('Label', { x: tip.x + (tip.x < cx ? -16 : 16), y: tip.y + 4, anchor: tip.x < cx ? 'end' : 'start', tone: 'ink', size: 'md' }, `${b}°`)),
    el('Slider', { label: 'Month', min: 0, max: 11, value: month, format: MONTHS[month], onChange: on('month', v => setMonth(v as number)) }),
    el('Text', { size: 'sm', muted: true }, 'The orange arc is where the sun sets through the year, from 229° in December to 307° in June.'),
  ]
}

const diffExplain: FixtureProgram = () => [
  el('Text', null, 'The retry now waits on the socket instead of a timer, so a reconnect can never overtake the send it retries.'),
  el('Diff', { path: 'apps/gpuix/src/composer/store.ts' }),
  el('File', { path: 'apps/gpuix/src/composer/store.ts', line: 396, endLine: 404 }),
  el('Callout', { tone: 'info', title: 'Why the order matters' }, el('Text', null, 'A queued follow-up used to reach the daemon first on a worktree thread, whose send takes seconds.')),
]

const libraries = [
  { name: 'zod', size: '13.2 kB', speed: '1×', types: 'Inferred', ecosystem: 'Largest' },
  { name: 'valibot', size: '1.4 kB', speed: '2.1×', types: 'Inferred', ecosystem: 'Growing' },
  { name: 'arktype', size: '39 kB', speed: '6.4×', types: 'Inferred, string syntax', ecosystem: 'Small' },
]
const libraryChoice: FixtureProgram = () => [
  el('Table', { columns: [{ key: 'name', label: 'Library' }, { key: 'size', label: 'Bundle' }, { key: 'speed', label: 'Parse speed' }, { key: 'types', label: 'Types' }, { key: 'ecosystem', label: 'Ecosystem' }], rows: libraries }),
  el('Choice', { options: [
    { label: 'Keep zod', value: 'zod', detail: 'No migration; the mobile bundle stays 12 kB heavier' },
    { label: 'Move to valibot', value: 'valibot', detail: 'About 40 schemas to rewrite; smallest bundle' },
    { label: 'Try arktype in one package', value: 'arktype', detail: 'Fastest parse; an unfamiliar syntax for contributors' },
  ] }),
]

const migration: FixtureProgram = ({ state, on }) => {
  const [done, setDone] = state<boolean[]>('done', [true, true, false, false])
  const tasks = ['Add the column, nullable', 'Backfill in batches of 10k', 'Switch reads to the new column', 'Drop the old column']
  const count = done.filter(Boolean).length
  return [
    el('Progress', { label: 'Migration', value: count, max: tasks.length }),
    el('Timeline', null,
      el('Event', { title: 'Expand', time: 'Mon', tone: 'success' }, el('Text', { size: 'sm', muted: true }, 'Migration 42 adds owner_id beside user_id.')),
      el('Event', { title: 'Backfill', time: 'Tue', tone: 'success' }, el('Text', { size: 'sm', muted: true }, '1.8M rows, about 6 minutes at 10k a batch.')),
      el('Event', { title: 'Switch reads', time: 'Wed', tone: 'accent' }, el('Text', { size: 'sm', muted: true }, 'Behind the owner_reads flag; watch p95 on the threads list.')),
      el('Event', { title: 'Contract', time: 'Next week' }, el('Text', { size: 'sm', muted: true }, 'Only once every client is on 0.33.'))),
    el('Stack', { gap: 'xs' }, ...tasks.map((task, i) => el('Checkbox', { label: task, checked: done[i]!, onChange: on(`task-${i}`, v => setDone(done.map((d, j) => (j === i ? !!v : d)))) }))),
  ]
}

const weeks = ['W40', 'W41', 'W42', 'W43', 'W44', 'W45', 'W46', 'W47', 'W48', 'W49', 'W50', 'W51']
const unit = [212, 218, 224, 231, 229, 240, 246, 251, 249, 262, 270, 238]
const integration = [388, 402, 395, 420, 436, 441, 452, 470, 468, 489, 497, 412]
const testDurations: FixtureProgram = ({ state, on }) => {
  const [pick, setPick] = state('week', weeks.length - 1)
  return [
    el('Chart', { kind: 'area', data: weeks.map((week, i) => ({ week, unit: unit[i]!, integration: integration[i]! })), x: 'week', y: ['integration', 'unit'], unit: 's', height: 190, selected: pick, onSelect: on('week', i => setPick(i as number)) }),
    el('Stack', { direction: 'row' },
      el('Stat', { label: 'This week', value: `${unit[pick]! + integration[pick]!} s`, delta: pick > 0 ? unit[pick]! + integration[pick]! - unit[pick - 1]! - integration[pick - 1]! : 0, better: 'down' }),
      el('Stat', { label: 'Slowest test', value: '41 s', hint: 'network::relay::reconnects_after_sleep' })),
    el('Details', { summary: 'Slowest five' },
      el('Table', { columns: [{ key: 'test', label: 'Test' }, { key: 's', label: 'Seconds' }], rows: [
        { test: 'network::relay::reconnects_after_sleep', s: 41 }, { test: 'session_import::imports_all_harnesses', s: 28 },
        { test: 'mcp_gateway::pool::restarts_once', s: 19 }, { test: 'orchestrator::turn::steer_during_tool', s: 14 }, { test: 'storage::vacuum_into', s: 12 },
      ] })),
  ]
}

export const UI_EXAMPLES: Record<string, UiExample> = {
  'runs-5k': { title: 'Your 5K runs', program: runs5k },
  recipe: { title: 'Recipe scaler', program: recipe },
  'time-zones': { title: 'Time-zone overlap', program: timeZones },
  weather: { title: 'City weather', program: weather },
  stepper: { title: 'Six-step stepper', program: stepper },
  bearing: { title: 'Sunset bearing', program: bearing },
  'diff-explain': { title: 'A diff, explained', program: diffExplain },
  libraries: { title: 'Choosing a library', program: libraryChoice },
  migration: { title: 'Migration plan', program: migration },
  'test-durations': { title: 'Test durations', program: testDurations },
}

/** The catalog, one of each, for the gallery's board. */
export const catalogProgram: FixtureProgram = ({ state, on }) => {
  const [on1, setOn1] = state('switch', true)
  const [seg, setSeg] = state('seg', 'Week')
  const [text, setText] = state('text', 'Portland')
  const [count, setCount] = state('count', 3)
  const [choice, setChoice] = state('select', 'tsx')
  return [
    el('Grid', { columns: 2, gap: 'lg' },
      el('Stack', { gap: 'sm' },
        el('Heading', { level: 1 }, 'Heading one'), el('Heading', { level: 2 }, 'Heading two'), el('Heading', { level: 3 }, 'Heading three'),
        el('Text', null, 'Body text at the reply\'s own size.'), el('Text', { size: 'sm', muted: true }, 'Small, muted text for a note.'),
        el('Text', null, 'Press ', el('Kbd', null, '⌘+K'), ' to search, then ', el('Badge', { tone: 'success' }, 'Passing')),
        el('Stack', { direction: 'row', gap: 'xs' }, el('Badge', null, 'Neutral'), el('Badge', { tone: 'info' }, 'Info'), el('Badge', { tone: 'warning' }, 'Warning'), el('Badge', { tone: 'danger' }, 'Failed')),
        el('Stack', { direction: 'row', gap: 'sm' }, ...['check', 'alert', 'clock', 'branch', 'terminal', 'sun', 'moon'].map(name => el('Icon', { name })))),
      el('Stack', { gap: 'sm' },
        el('Callout', { tone: 'info', title: 'Info' }, el('Text', null, 'A callout in each tone.')),
        el('Callout', { tone: 'success', title: 'Done' }, el('Text', null, 'All checks passed.')),
        el('Callout', { tone: 'danger', title: 'Two tests failed' }, el('Text', null, 'Both time out waiting for the relay.')))),
    el('Divider'),
    el('Grid', { columns: 3 },
      el('Stat', { label: 'Turns', value: 1284, delta: 112 }), el('Stat', { label: 'p95 latency', value: '212 ms', delta: -18, better: 'down' }), el('Stat', { label: 'Cost', value: '$41.20', hint: 'Last 30 days' })),
    el('Grid', { columns: 2, gap: 'lg' },
      el('Stack', { gap: 'md' },
        el('Progress', { label: 'Upload', value: 62 }),
        el('Meter', { label: 'Context', value: 148, max: 200, low: 120, high: 180, valueLabel: '148k of 200k' }),
        el('List', null, el('Item', null, 'Plain item'), el('Item', { title: 'Titled item', detail: 'With a detail line' }))),
      el('Stack', { gap: 'md' },
        el('Switch', { label: 'Run tests on save', checked: on1, onChange: on('sw', v => setOn1(!!v)) }),
        el('Checkbox', { label: 'Include drafts', checked: false }),
        el('Segmented', { options: ['Day', 'Week', 'Month'], value: seg, onChange: on('seg', v => setSeg(v as string)) }),
        el('Select', { label: 'Language', options: ['tsx', 'rust', 'python'], value: choice, onChange: on('sel', v => setChoice(v as string)) }),
        el('Stack', { direction: 'row', align: 'end' }, el('TextField', { label: 'City', value: text, onChange: on('text', v => setText(v as string)) }), el('NumberField', { label: 'Nights', value: count, min: 1, onChange: on('count', v => setCount(v as number)) })),
        el('Stack', { direction: 'row', gap: 'sm' }, el('Button', { variant: 'primary' }, 'Apply'), el('Button', null, 'Preview'), el('Button', { variant: 'ghost' }, 'Skip')))),
    el('Divider'),
    el('Grid', { columns: 2, gap: 'lg' },
      el('Chart', { kind: 'scatter', data: [{ x: 1, y: 3 }, { x: 2, y: 5 }, { x: 3, y: 4 }, { x: 4, y: 7 }, { x: 5, y: 6 }, { x: 6, y: 9 }, { x: 7, y: 8 }], x: 'x', y: 'y', height: 140 }),
      el('Chart', { kind: 'pie', data: [{ k: 'Claude', v: 61 }, { k: 'Codex', v: 24 }, { k: 'OpenCode', v: 9 }, { k: 'Other', v: 6 }], x: 'k', y: 'v', unit: '%', height: 140 })),
    el('Tabs', null,
      el('Tab', { title: 'Summary' }, el('Text', null, 'Tabs switch content in place.')),
      el('Tab', { title: 'Details' }, el('Text', null, 'Second tab.'))),
    el('Details', { summary: 'Show the raw numbers' }, el('Code', { lang: 'json' }, '{ "turns": 1284, "p95": 212 }')),
    el('Stack', { direction: 'row' }, el('Commit', { sha: '5571ad88b2', message: 'Release 0.32.0' }), el('Task', { id: 'ADE-128', title: 'Kybern UI renderer' })),
    el('Stack', { direction: 'row' }, el('Pr', { number: 519, title: 'Usage and cost you can trust' }), el('Terminal', { id: 't1', title: 'pnpm dev' })),
    el('Misspelt', null, el('Text', { size: 'sm', muted: true }, 'An unknown element draws its children.')),
    fail('This part of the interface could not be drawn', 'TypeError: runs.map is not a function at line 4'),
  ]
}

/** The transcript demo's reply: a sentence, a real ```ui source from the shared fixtures, and a closing line. */
export function demoReply(name = 'runs-chart'): string {
  const source = [...UI_FIXTURES, ...UI_STRESS].find(f => f.name === name)?.source ?? UI_FIXTURES[0]!.source
  return `Here are your 5K runs this month. Pick a run to compare it with the first.\n\n\`\`\`ui\n${source.trim()}\n\`\`\`\n\nThe Dec 16 run was your best by more than two minutes. Keep the long run on Sundays and the gains should hold.`
}
export type { Draft }
