// Every state a sandbox can be in, for looking at the phone's screens: a made-up daemon with sample threads, cards, agents and
// costs. Never connects to a real daemon, service or agent.
//   node --experimental-strip-types perf/sandbox-fixture.mjs      KYBERN_FIXTURE_PORT (4230), KYBERN_FIXTURE_OLD=1 for a daemon without sandboxes
// Cards can be answered and messages sent; POST /reset puts everything back.
import http from "node:http";
import { createRequire } from "node:module";
import { agentsCard, envCard, limitCard, pullCard, setupCard, thread as sample } from "../tests/sandbox-fixtures.mjs";
const require = createRequire(import.meta.url);
const expoRequire = createRequire(require.resolve("expo/package.json"));
const { WebSocketServer } = createRequire(expoRequire.resolve("@expo/cli/package.json"))("ws");

const port = Number(process.env.KYBERN_FIXTURE_PORT ?? 4230);
const old = process.env.KYBERN_FIXTURE_OLD === "1";
const environment = "30000000-0000-4000-8000-000000000001";
const minutesAgo = (n) => new Date(Date.now() - n * 60_000).toISOString();
const text = (words) => ({ parts: [{ type: "text", text: words }] });

let world;
function reset() {
  const at = minutesAgo(9000);
  const project = (id, name) => ({ id, name, path: `/work/${name}`, is_git: true, created_at: at, updated_at: at });
  const projects = [project("project", "shop"), project("project-docs", "handbook")];
  const threads = new Map();
  const talks = new Map();
  // Always ahead of what a phone saw before a restart, or it would take the events for old ones.
  let seq = Math.floor(Date.now() / 100);
  /** `said` is a list of [who, words]; a last "you" is a message nobody answered yet. */
  const add = (id, title, minutes, said, sandbox, over = {}) => {
    const thread = { ...sample(id, title, sandbox ?? {}, { created_at: minutesAgo(minutes + 30), updated_at: minutesAgo(minutes), last_seq: ++seq, latest_reply_preview: said.findLast(([who]) => who === "agent")?.[1] ?? null, ...over }) };
    if (sandbox === null) Object.assign(thread, { sandbox: null, worktree: null, cwd: "/work/shop" });
    else if (old) Object.assign(thread, { sandbox: undefined });
    threads.set(id, thread);
    talks.set(id, said);
    return thread;
  };
  const queue = [];
  const waits = (id, words) => queue.push({ id: `q-${id}`, thread_id: id, message: text(words), created_at: minutesAgo(1), position: queue.length });

  // Threads without a sandbox, for comparison.
  add("t-footer", "Update the footer", 3, [["you", "Put the new address in the footer."], ["agent", "The footer has the new address and opening hours. I also fixed the link to the map, which opened the old one."]], null);
  add("t-guide", "Welcome guide for new people", 64, [["you", "Write a first week guide."], ["agent", "The guide covers the first week day by day, with who to ask for what."]], null, { project_id: "project-docs", provider: { kind: "codex", instance: "default" } });

  // One per stage.
  add("s-working", "Fix the login form", 1, [["you", "The login form forgets what I typed."], ["agent", "I found it: the form is made again whenever the error changes. I am moving the fields out of it now."], ["you", "Good. Keep the error next to the field."]], { stage: "working" }, { status: "running" });
  add("s-idle", "Show delivery dates", 5, [["you", "Show a delivery date for each product."], ["agent", "Every product now shows its delivery date. Products without stock say when they are back."]], { stage: "idle" });
  add("s-asleep", "Speed up the tests", 12, [["you", "The tests take too long."], ["agent", "The tests finish in 40 seconds instead of six minutes. Most of the time went to a database that was made again for every file."]], { stage: "asleep", state: "asleep" });
  add("s-asleep-2", "Write the changelog", 124, [["you", "Write the changelog for this month."], ["agent", "The changelog lists eleven changes, newest first, with a line on what each one means for a customer."]], { stage: "asleep", state: "asleep", service: "instabox", box_id: "box-2", name: "shop-2" });
  add("s-starting", "Copy the reviews over", 0, [["you", "Copy the reviews from the old shop."]], { stage: "starting", state: "starting", step: "copying_project", name: undefined, box_id: "box-5" });
  // The questions.
  add("q-env", "Add search to the shop", 0, [], { stage: "starting", state: "starting", step: null, name: undefined, box_id: "box-6" }, { status: "awaiting-approval" });
  waits("q-env", "Add search to the shop, with recent searches and a proper empty state.");
  add("q-many", "Set up the staging shop", 0, [], { stage: "starting", state: "starting", step: null, name: undefined, box_id: "box-7" }, { status: "awaiting-approval" });
  waits("q-many", "Set up a staging shop we can try things in.");
  add("q-setup", "Move to the new checkout", 0, [], { stage: "starting", state: "starting", step: "setting_up", box_id: "box-8", name: "shop-3" }, { status: "awaiting-approval" });
  waits("q-setup", "Move the shop to the new checkout.");
  add("q-limit", "Split the checkout", 0, [["you", "Split the checkout into two steps and delegate the parts."]], { stage: "working" }, { status: "awaiting-approval" });
  add("q-agents", "Clean up old products", 2, [["you", "Go through the old products and clean them up. Use agents where it helps."]], { stage: "working" }, { status: "awaiting-approval" });
  add("q-pull", "Move the cart to the new API", 2, [["you", "Open a pull request when the tests pass."], ["agent", "All tests pass. I am opening the pull request now."]], { stage: "working" }, { status: "awaiting-approval" });
  // Failed and lost.
  const failed = (id, title, words, problem, sandbox = {}) => {
    add(id, title, 1, [], { stage: "failed", box_id: null, name: undefined, checkout: null, problem, ...sandbox });
    waits(id, words);
  };
  failed("f-key", "Import the orders", "Import last month's orders and check the totals.", { kind: "permission", subject: "sandbox_key_refused", title: "instabox no longer accepts Kybern's connection", hint: "Approve Kybern there again.", detail: "POST /v1/machines: 401 unauthorized\nrequest 7f3a-22" }, { service: "instabox" });
  failed("f-start", "Rename the categories", "Rename the categories the way we discussed.", { kind: "internal", subject: "sandbox_no_capacity", title: "Boat has no room for a new sandbox right now", hint: "Try again in a few minutes.", detail: "503 no_capacity", retryable: true });
  failed("f-bare", "Check the coupons", "Check that old coupons still work.", undefined);
  add("s-lost", "Tidy the styles", 60, [["you", "Tidy the styles."], ["agent", "The styles are in one place now, and the unused ones are gone."]], { stage: "deleted", state: "gone", box_id: null, name: undefined, checkout: null, service: "instabox" });
  // A thread whose agents work in two sandboxes and on the computer.
  const lead = add("lead", "Split the checkout in parts", 1, [["you", "Split the checkout into two steps and delegate the parts."], ["agent", "I gave the parts to five agents in two sandboxes, and one agent checks the docs on your computer."]], { stage: "working", box_id: "box-1", name: "shop-1" }, { status: "running" });
  const agent = (id, title, minutes, sandbox, over = {}, delegation = {}) => {
    const started = minutesAgo(minutes);
    const child = add(id, title, minutes, [["you", `${title}. Report what you changed.`], ["agent", "I am reading the code first."]], sandbox && { stage: "working", ...sandbox }, {
      parent_thread_id: "lead", status: "running", created_at: started,
      delegation: { task_id: `task-${id}`, role: "implement", workspace: sandbox ? "sandbox" : "worktree", status: "running", started_at: started, ...delegation }, ...over });
    return child;
  };
  const two = { box_id: "box-2", service: "instabox", name: "shop-2" };
  agent("a-pay", "Add Apple Pay", 12, { box_id: "box-1" }, { status: "awaiting-approval" });
  agent("a-coupons", "Write tests for coupons", 9, { box_id: "box-1" });
  agent("a-google", "Add Google Pay", 13, two, { status: "awaiting-approval" });
  agent("a-cart", "Move the cart to the new API", 14, two, { provider: { kind: "codex", instance: "default" } });
  agent("a-totals", "Check the totals", 30, { ...two, stage: "idle" }, { status: "idle" }, { status: "completed", completed_at: minutesAgo(22) });
  agent("a-docs", "Update the help pages", 7, null);
  agent("a-old", "List every place that reads the old cart", 48, null, { status: "idle" }, { status: "completed", completed_at: minutesAgo(41) });
  // Only an agent waits here: Home and Threads count the thread it works for, once.
  add("lead-2", "Translate the shop", 8, [["you", "Translate the shop to German and Dutch."], ["agent", "Two agents translate, one for each language."]], null, { status: "idle" });
  agent("a-dutch", "Translate to Dutch", 6, { box_id: "box-9", name: "shop-4" }, { status: "awaiting-approval", parent_thread_id: "lead-2" });
  // An agent that needs a second sandbox: the thread that started it asks for it.
  add("lead-3", "Compare two search engines", 3, [["you", "Try both search engines and compare them."], ["agent", "One agent tries the first. The other needs a second sandbox."]], null, { status: "idle" });
  agent("a-second", "Try the second engine", 3, { stage: "starting", state: "starting", step: null, box_id: "box-10", name: undefined }, { status: "awaiting-approval", parent_thread_id: "lead-3" });

  const card = (from, id, thread_id, input = {}, more = {}) => ({ ...from, id, thread_id, turn_id: "00000000-0000-0000-0000-000000000000", created_at: minutesAgo(1), requested_at: minutesAgo(1), input: { ...from.input, ...input }, ...more });
  const command = (id, thread_id, run) => ({ id, thread_id, turn_id: "00000000-0000-0000-0000-000000000000", tool_name: "Bash", summary: "Bash", input: { command: run }, created_at: minutesAgo(2), requested_at: minutesAgo(2) });
  const steps = ["Install the packages|pnpm install --frozen-lockfile", "Create the database|pnpm db:setup && pnpm db:seed", "Build the shared packages|pnpm --filter './packages/*' build", "Download the browsers|pnpm exec playwright install --with-deps chromium", "Copy the sample pictures|pnpm media:sample", "Warm up the search index|pnpm search:index --all --concurrency 4", "Check the types once|pnpm typecheck", "Start the mail catcher|docker compose up -d mail", "Make a test customer|pnpm customers:create --sample"].map((line) => ({ name: line.split("|")[0], run: line.split("|")[1] }));
  const approvals = [
    card(envCard, "c-env", "q-env"),
    card(envCard, "c-env-2", "q-many", { service: "instabox", service_name: "instabox", env_files: [".env", ".env.local", "apps/web/.env.local", "apps/admin/.env.local", "apps/mail/.env", "packages/payments/.env.production", "packages/payments/.env.keys"].map((path) => ({ path, copied: false })) }),
    card(setupCard, "c-setup-2", "q-many"),
    card(setupCard, "c-setup", "q-setup", { steps }),
    card(limitCard, "c-limit", "q-limit", { price_micros_per_hour: 36_000 }),
    card(agentsCard, "c-agents", "q-agents"),
    card(pullCard, "c-pull", "q-pull"),
    card(envCard, "c-second", "a-second"),
    command("c-pay", "a-pay", "pnpm --filter checkout test apple-pay"),
    command("c-google", "a-google", "curl -s https://pay.example.com/v1/methods"),
    command("c-dutch", "a-dutch", "pnpm i18n:extract --locale nl"),
  ];
  world = { projects, threads, talks, queue, approvals, seq, lead, calls: [] };
}
reset();

const PER_HOUR = { "box-1": 36_000, "box-2": 136_000, "box-9": 36_000, "box-10": 36_000 };
function agentsSummary(threadId) {
  const running = [...world.threads.values()].filter((t) => t.parent_thread_id === threadId && t.delegation?.workspace === "sandbox");
  const at = running.filter((t) => t.delegation.status === "running");
  const boxes = [...new Set(at.map((t) => t.sandbox?.box_id).filter(Boolean))].map((id) => {
    const inside = running.filter((t) => t.sandbox?.box_id === id);
    const { service, name } = inside[0].sandbox;
    return { box_id: id, service, name, state: "awake", agents: inside.map((t) => t.id), price_micros_per_hour: PER_HOUR[id], currency: "USD" };
  });
  return { thread_id: threadId, running: at.length, price_micros_per_hour: boxes.reduce((sum, box) => sum + box.price_micros_per_hour, 0) || null, currency: "USD", sandboxes: boxes };
}
const isChild = (thread) => !!thread.parent_thread_id;
function activity() {
  const waiting = new Set(world.approvals.map((a) => a.thread_id));
  return [...world.threads.values()].flatMap((thread) => {
    const children = [...world.threads.values()].filter((t) => t.parent_thread_id === thread.id);
    const own = waiting.has(thread.id) ? "approval" : null;
    const child = children.some((t) => waiting.has(t.id)) ? "approval" : null;
    const active_children = children.filter((t) => t.delegation.status === "running").length;
    return own || child || active_children ? [{ thread_id: thread.id, state: active_children ? "working" : null, active_agents: 0, active_processes: 0, active_monitors: 0, active_children, pending_request: own, pending_child_request: child }] : [];
  });
}
function transcript(id) {
  const rows = [];
  let turn = 0;
  const talk = world.talks.get(id) ?? [];
  const thread = world.threads.get(id);
  talk.forEach(([who, words], i) => {
    if (who === "you") turn++;
    const base = { seq: rows.length + 1, turn_id: `${id}-turn-${turn}`, at: thread.updated_at, origin: { kind: "root" } };
    if (who === "you") rows.push({ ...base, role: "user", id: `${id}-u${i}`, message: text(words) });
    else {
      rows.push({ ...base, role: "assistant", id: `${id}-a${i}`, text: words, complete: true });
      if (thread.status !== "running" || i < talk.length - 1) rows.push({ ...base, seq: rows.length + 1, role: "turn_summary", stop_reason: "completed", usage: { input_tokens: 4200, output_tokens: 900, cached_input_tokens: 0 }, duration_ms: 64_000, terminal_message_id: `${id}-a${i}` });
    }
  });
  return rows;
}
const spend = (micros, hours) => ({ amounts: micros ? [{ micros, currency: "USD" }] : [], at_least: false, running_seconds: hours * 3600 });

/** A phone hears of everything on one subscription and of the thread it shows on another. */
const subscriptions = new Set();
function emit(threadId, payload) {
  const event = { seq: ++world.seq, thread_id: threadId, at: new Date().toISOString(), ...payload };
  const thread = world.threads.get(threadId);
  if (thread) thread.last_seq = world.seq;
  for (const { socket, id, only } of subscriptions) if (socket.readyState === 1 && (!only || only === threadId)) socket.send(JSON.stringify({ jsonrpc: "2.0", method: "event", params: { subscription_id: id, event } }));
}
function update(threadId, patch, sandbox) {
  const next = { ...world.threads.get(threadId), ...patch, updated_at: new Date().toISOString(), last_seq: world.seq + 1 };
  if (sandbox) next.sandbox = { ...next.sandbox, ...sandbox, since: new Date().toISOString() };
  world.threads.set(threadId, next);
  emit(threadId, { kind: "thread_updated", thread: next });
}
function agentsChanged(threadId) {
  for (const socket of new Set([...subscriptions].map((sub) => sub.socket))) if (socket.readyState === 1) socket.send(JSON.stringify({ jsonrpc: "2.0", method: "sandboxes.agents.changed", params: agentsSummary(threadId) }));
}

const NETWORK = "network-1";
const machine = (machine_id, name, status, self) => ({ machine_id, name, os: "linux", arch: "x86_64", status, is_self: self, version: "0.36.0", network_protocol: 1, features: [], harnesses: [], allow: {} });
const answers = {
  "daemon.info": () => ({ version: "0.36.0", protocol_version: 1, environment_id: environment, machine_id: environment, hostname: "fedora", machine_name: "fedora", os: "linux", arch: "x86_64", data_dir: "/data", scopes: ["orchestration.read", "orchestration.operate"], started_at: minutesAgo(500), features: ["network.v1", ...(old ? [] : ["sandboxes.v1"])] }),
  "network.status": () => ({ enabled: true, configured: true, network_id: NETWORK, self_machine: machine(environment, "fedora", "online", true), members: [machine(environment, "fedora", "online", true), machine("machine-2", "studio", "offline", false)], found: [], outbox: { total: 0, by_machine: [] }, tailscale: { available: false } }),
  "events.unsubscribe": (p) => (subscriptions.forEach((sub) => sub.id === p.subscription_id && subscriptions.delete(sub)), {}),
  "spaces.list": () => ({ spaces: ["Shop", "Notes"].map((name, position) => ({ id: `space-${position}`, name, color: ["blue", "green"][position], logo: { kind: "initials" }, position, is_default: !position, created_at: minutesAgo(9000), updated_at: minutesAgo(9000) })) }),
  "projects.list": () => ({ projects: world.projects }),
  "threads.list": (p) => p.parent_thread_id
    ? { threads: [...world.threads.values()].filter((t) => t.parent_thread_id === p.parent_thread_id), activity: [] }
    : { threads: [...world.threads.values()].filter((t) => !isChild(t)), activity: activity() },
  "threads.get": (p) => {
    const thread = world.threads.get(p.thread_id);
    return thread && { thread, transcript: transcript(p.thread_id), pending_approvals: world.approvals.filter((a) => a.thread_id === p.thread_id), pending_questions: [], runtime_tasks: [], provider_commands: [], provider_usage: {}, as_of_seq: world.seq };
  },
  "providers.list": () => ({ providers: [["claude-code", "Claude Code"], ["codex", "Codex"]].map(([kind, display_name]) => ({ kind, display_name, available: true, supported_permission_modes: ["supervised", "full-access"], supports_fork: false, supports_model_switch: true, instances: ["default"], models: [{ id: kind === "codex" ? "gpt" : "opus", display_name: kind === "codex" ? "GPT" : "Opus 5.6" }] })) }),
  "approvals.list": () => ({ approvals: world.approvals }),
  "queue.list": () => ({ messages: world.queue }),
  "settings.get": () => ({ default_provider: "claude-code", default_permission_mode: "supervised", worktrees_default: false, providers: {}, background: {}, access: {} }),
  "git.status": () => ({ branch: "main", clean: true, ahead: 0, behind: 0, files: [] }),
  "threads.diff": () => ({ from: "HEAD", to: "WORKTREE", files: [], patch: "" }),
  "approvals.respond": (p) => {
    const approval = world.approvals.find((a) => a.id === p.approval_id);
    if (!approval) return {};
    world.approvals = world.approvals.filter((a) => a !== approval);
    emit(approval.thread_id, { kind: "approval_resolved", approval_id: approval.id, decision: p.decision });
    const more = world.approvals.some((a) => a.thread_id === approval.thread_id);
    if (!more) update(approval.thread_id, { status: approval.thread_id.startsWith("q-") && world.queue.some((q) => q.thread_id === approval.thread_id) ? "idle" : "running" }, world.threads.get(approval.thread_id).sandbox?.stage === "starting" ? { step: "copying_project" } : undefined);
    const parent = world.threads.get(approval.thread_id).parent_thread_id;
    if (parent) agentsChanged(parent);
    return {};
  },
  "queue.add": (p) => {
    const message = { id: p.id, thread_id: p.thread_id, message: p.message, created_at: new Date().toISOString() };
    world.queue.push(message);
    emit(p.thread_id, { kind: "message_queued", message });
    return message;
  },
  "sandbox.retry": (p) => (setTimeout(() => update(p.thread_id, {}, { stage: "starting", state: "starting", step: "preparing_box", problem: undefined }), 700), {}),
  "sandbox.run_here": (p) => (setTimeout(() => update(p.thread_id, { sandbox: null }), 700), {}),
  "sandbox.sleep": (p) => (update(p.thread_id, {}, { stage: "asleep", state: "asleep" }), {}),
  "sandbox.get": (p) => p.thread_id === "s-lost"
    ? { threads: [], unsaved: [], lost: { found_at: minutesAgo(5), work_lost: true, since: minutesAgo(70) } }
    : { threads: [p.thread_id], titles: {}, unsaved: [p.thread_id], unsaved_work: [{ thread_id: p.thread_id, saved_at: minutesAgo(14) }] },
  "sandbox.delete": (p) => (update(p.thread_id, {}, { stage: "deleted", state: "gone", box_id: null }), {}),
  "sandboxes.agents.get": (p) => (old ? undefined : agentsSummary(p.thread_id)),
  "sandboxes.agents.stop": (p) => {
    const stopped = [...world.threads.values()].filter((t) => t.parent_thread_id === p.thread_id && t.sandbox && t.delegation?.status === "running").map((t) => t.id);
    world.approvals = world.approvals.filter((a) => !stopped.includes(a.thread_id));
    for (const id of stopped) update(id, { status: "idle", delegation: { ...world.threads.get(id).delegation, status: "cancelled", completed_at: new Date().toISOString() } }, { stage: "asleep", state: "asleep" });
    agentsChanged(p.thread_id);
    return { stopped };
  },
  "sandboxes.cost": () => old ? undefined : {
    estimate: true, since: minutesAgo(40_000), until: minutesAgo(0), total: spend(12_640_000, 190), sandboxes: [], projects: [],
    services: [{ service: "boat", service_name: "Boat", cost: spend(8_420_000, 140) }, { service: "instabox", service_name: "instabox", cost: spend(4_220_000, 50) }],
    limit: { limit: { micros: 20_000_000, currency: "USD" }, spent_micros: 12_640_000, held_micros: 0, left_micros: 7_360_000, at_least: false, reached: false, month_start: minutesAgo(40_000), month_end: minutesAgo(-4000) },
  },
  "usage.limits": () => ({ providers: [] }),
  "usage.summary": () => {
    const row = (key) => ({ key, turns: 41, cost_usd: 9.4, usage: { input_tokens: 812_000, output_tokens: 94_000, cache_read_tokens: 0, cache_write_tokens: 0 } });
    return { total: row("total"), rows: [row("claude-code")] };
  },
};

const server = http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk)).on("end", () => {
    if (req.url === "/pair") return res.end(JSON.stringify({ token: "local-fixture-only", environment_id: environment }));
    if (req.url === "/calls") return res.end(JSON.stringify(world.calls));
    if (req.method === "POST" && req.url === "/reset") {
      reset();
      for (const socket of wss.clients) socket.terminate();
      return res.end("{}");
    }
    res.statusCode = 404;
    res.end("{}");
  });
});
const wss = new WebSocketServer({ server });
wss.on("connection", (socket) => {
  socket.on("close", () => subscriptions.forEach((sub) => sub.socket === socket && subscriptions.delete(sub)));
  socket.on("message", (raw) => {
    const { id, method, params = {} } = JSON.parse(raw.toString());
    const send = (value) => socket.readyState === 1 && socket.send(JSON.stringify({ jsonrpc: "2.0", ...value }));
    if (method === "events.subscribe") {
      const subscription_id = `sub-${id}`;
      subscriptions.add({ socket, id: subscription_id, only: params.thread_id });
      send({ id, result: { subscription_id, head_seq: world.seq, replay_ready: true } });
      return send({ method: "events.ready", params: { subscription_id, head_seq: world.seq } });
    }
    if (!/\.(list|get|info|status)$|unsubscribe/.test(method)) world.calls.push({ method, params });
    const result = answers[method]?.(params);
    send(result === undefined ? { id, error: { code: -32601, message: `Not in the sample: ${method}` } } : { id, result });
  });
});
server.listen(port, "0.0.0.0", () => console.log(JSON.stringify({ port, environment, threads: [...world.threads.keys()] })));
