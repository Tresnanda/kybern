import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const harness = fileURLToPath(new URL("./attention-machines.harness.mjs", import.meta.url));

/** One cold start of the phone (its own process, as reopening Expo Go is), with the paired Mac on or off. */
function coldStart(mode) {
  const dir = mkdtempSync(join(tmpdir(), "kybern-attention-"));
  try {
    const run = spawnSync(process.execPath, ["--no-warnings", "--experimental-strip-types", harness, mode, dir], { encoding: "utf8", timeout: 60_000 });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout.trim().split("\n").pop());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("Home's 'needs you' count is the same whichever machine answers", () => {
  const on = coldStart("on");
  const off = coldStart("off");
  // The Mac's approval (its last known state while it is away) and fedora's delegated agent waiting on an approval.
  // The three failures the reader dismissed stay dismissed with the Mac away: the marks are the phone's, not the
  // answering machine's, and they no longer wait for the Mac's event subscription to load.
  assert.deepEqual(on.needs, ["fed-child-waits", "mac-approval"]);
  assert.deepEqual(off.needs, on.needs);
  assert.equal(off.count, on.count);
  assert.equal(off.listed, on.listed, "the Mac's threads stay listed from the cache");
  assert.deepEqual(off.offline, ["mac-approval", "mac-done", "mac-failed-1", "mac-failed-2"]);
  assert.deepEqual(on.offline, []);
});
