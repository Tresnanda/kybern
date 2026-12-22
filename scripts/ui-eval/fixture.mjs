// The throwaway project every eval prompt runs in: a tiny TypeScript service in its own git repository.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const FILES = {
  "README.md": "# orders-api\n\nA small REST service for orders. `npm test` runs the tests.\n",
  "package.json": JSON.stringify(
    { name: "orders-api", version: "0.4.2", type: "module", scripts: { test: "vitest run", start: "node dist/server.js" } },
    null,
    2,
  ),
  "src/server.ts": 'import { routes } from "./routes.js"\n\nexport function start(port = 3000) {\n  return routes.listen(port)\n}\n',
  "src/routes.ts":
    'import { Cache } from "./cache.js"\nimport { findOrders } from "./db.js"\n\nconst orders = new Cache<unknown[]>()\n\nexport const routes = {\n  listen(port: number) { return port },\n  async list(customer: string) {\n    return orders.get(customer) ?? findOrders(customer)\n  },\n}\n',
  "src/cache.ts":
    "export class Cache<V> {\n  private map = new Map<string, V>()\n  get(key: string) { return this.map.get(key) }\n  set(key: string, value: V) { this.map.set(key, value) }\n}\n",
  "src/db.ts":
    'export async function findOrders(customer: string) {\n  // SELECT * FROM orders WHERE customer_id = $1 AND status IN (\'open\',\'pending\') ORDER BY created_at DESC LIMIT 20\n  return [] as unknown[]\n}\n',
  "test/cache.test.ts":
    'import { Cache } from "../src/cache.js"\nimport { expect, test } from "vitest"\n\ntest("cache keeps a value", () => {\n  const c = new Cache<number>()\n  c.set("a", 1)\n  expect(c.get("a")).toBe(1)\n})\n',
};

/** Creates the project at `dir` once (a git repository with one commit); later calls leave it as it is. */
export function writeFixture(dir) {
  if (fs.existsSync(path.join(dir, ".git"))) return;
  for (const [file, text] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  const git = (...args) => spawnSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("-c", "user.name=ui-eval", "-c", "user.email=ui-eval@localhost", "commit", "-qm", "orders-api");
}
