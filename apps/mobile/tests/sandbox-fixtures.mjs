// Threads that run in a sandbox, as the daemon lists them: one per stage, and the two cards a project's first sandbox asks with.
export const AT = "2026-10-01T09:00:00Z";
export const thread = (id, title, sandbox = {}, over = {}) => ({
  id,
  project_id: "project",
  title,
  provider: { kind: "claude-code", instance: "default" },
  permission_mode: "supervised",
  status: "idle",
  cwd: `/home/.kybern/sandboxes/${id}`,
  pinned: false,
  last_seq: 10,
  created_at: AT,
  updated_at: AT,
  worktree: { path: `/home/.kybern/sandboxes/${id}`, branch: "kybern/task" },
  sandbox: { service: "boat", box_id: "box-1", name: "shop-1", checkout: "/work/projects/shop", state: "awake", stage: "idle", since: AT, ...sandbox },
  ...over,
});
export const stages = {
  starting: thread("s-starting", "Add search to the shop", { stage: "starting", state: "starting", step: "copying_project" }),
  working: thread("s-working", "Fix the login form", { stage: "working" }, { status: "running" }),
  idle: thread("s-idle", "Update the footer", { service: "instabox", box_id: "box-2", name: undefined }),
  asleep: thread("s-asleep", "Speed up the tests", { stage: "asleep", state: "asleep" }),
  saving: thread("s-saving", "Tidy the styles", { stage: "saving", box_id: "box-3", name: "shop-3" }),
  deleted: thread("s-deleted", "Write the changelog", { stage: "deleted", state: "gone", box_id: null, name: undefined, checkout: null }),
  failed: thread("s-failed", "Import the orders", {
    service: "instabox",
    stage: "failed",
    box_id: null,
    name: undefined,
    checkout: null,
    problem: { kind: "permission", subject: "sandbox_key_refused", title: "instabox no longer accepts Kybern's connection", hint: "Approve Kybern there again.", detail: "401 from the service" },
  }),
};
const approval = (id, thread_id, tool_name, input) => ({ id, thread_id, turn_id: "00000000-0000-0000-0000-000000000000", tool_name, summary: tool_name, input, requested_at: AT, created_at: AT });
export const envCard = approval("a-env", "s-starting", "kybern_sandbox_env_files", {
  project_id: "project",
  project_name: "shop",
  service: "boat",
  service_name: "Boat",
  env_files: [{ path: ".env", copied: false }, { path: "apps/web/.env.local", copied: false }],
});
export const setupCard = approval("a-setup", "s-idle", "kybern_sandbox_setup", {
  project_id: "project",
  project_name: "shop",
  steps: [
    { name: "Install the packages", run: "pnpm install --frozen-lockfile" },
    { name: "Create the database", run: "pnpm db:setup && pnpm db:seed" },
  ],
});
export const limitCard = approval("a-limit", "s-starting", "kybern_sandbox_limit", {
  project_id: "project",
  box_id: "box-9",
  service: "boat",
  service_name: "Boat",
  status: { limit: { micros: 20_000_000, currency: "USD" }, spent_micros: 20_310_000, held_micros: 0, left_micros: 0, at_least: false, reached: true, month_start: AT, month_end: AT },
  price_micros_per_hour: 34_000,
  currency: "USD",
});

// ---- a thread whose agents work in sandboxes ----

const MINUTE = 60_000;
const child = (id, title, minutes, sandbox, over = {}, kind = "claude-code", delegation = {}, now = Date.parse(AT)) => {
  const started = new Date(now - minutes * MINUTE).toISOString();
  return thread(id, title, { stage: "working", ...sandbox }, {
    provider: { kind, instance: "default" },
    status: "running",
    created_at: started,
    parent_thread_id: "lead",
    delegation: { task_id: `task-${id}`, role: "implement", workspace: "sandbox", status: "running", started_at: started, ...delegation },
    ...over,
  });
};
/** Five agents at work, one of them started by another, and one that is done. */
export const agentThreads = (now = Date.parse(AT)) => {
  const at = (...args) => child(...args.concat(Array(7 - args.length).fill(undefined)), now);
  return [
    at("a-cart", "Move the cart to the new API", 14, { box_id: "box-heavy" }),
    at("a-pay", "Add Apple Pay and Google Pay", 13, { box_id: "box-heavy" }, { status: "awaiting-approval" }, "codex"),
    at("a-coupons", "Write tests for coupons", 6, { box_id: "box-heavy" }, { parent_thread_id: "a-cart" }),
    at("a-browser", "Run the browser tests on the old checkout", 9, { box_id: "box-tests", service: "instabox" }),
    at("a-speed", "Measure how fast the pages load", 4, { box_id: "box-tests", service: "instabox" }, {}, "opencode"),
    at("a-audit", "List every place that reads the old cart", 30, { box_id: "box-heavy", stage: "idle" }, { status: "idle" }, "claude-code", {
      status: "completed",
      completed_at: new Date(now - 22 * MINUTE).toISOString(),
    }),
  ];
};
export const agentsSummary = {
  thread_id: "lead",
  running: 5,
  price_micros_per_hour: 248_000,
  currency: "USD",
  sandboxes: [
    { box_id: "box-heavy", service: "boat", name: "acme-web-6", label: "heavy", state: "awake", agents: ["a-audit", "a-cart", "a-pay", "a-coupons"], price_micros_per_hour: 200_000, currency: "USD" },
    { box_id: "box-tests", service: "instabox", name: "acme-web-7", label: "browser tests", state: "awake", agents: ["a-browser", "a-speed"], price_micros_per_hour: 48_000, currency: "USD" },
  ],
};
export const agentsCard = approval("a-agents", "lead", "kybern_sandbox_agents", {
  project_id: "project",
  project_name: "shop",
  service: "boat",
  service_name: "Boat",
  max_sandboxes: 5,
  max_cpus: 16,
});
export const pullCard = approval("a-pull", "lead", "kybern_pull_request_create", {
  title: "Move the checkout to the new cart API",
  branch: "kybern/4f2a91c3",
  base: "main",
  draft: false,
  body: "## What changed\n\n- The cart, the checkout and the receipt read prices from the new API.\n- A percentage coupon no longer discounts the shipping fee.\n- Apple Pay and Google Pay are offered where the browser has them.\n\n## How it was checked\n\nI ran the unit tests and the browser tests against a copy of the shop with 40 saved carts. All of them pass.",
});
