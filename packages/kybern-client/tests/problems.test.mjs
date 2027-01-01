import assert from "node:assert/strict";
import test from "node:test";
import { RpcCallError } from "../src/client.ts";
import { OfflineError } from "../src/machineClient.ts";
import * as problems from "../src/problems.ts";
import { SANDBOX_SUBJECTS } from "../src/types.ts";

const { describeProblem, describeSandboxProblem, describeTurnFailure, mainSandboxProblem, plainSentence, sandboxFixes } = problems;
const rpc = (code, message, data) => new RpcCallError({ code, message, ...(data ? { data } : {}) });

/** Words that never belong in a headline (the spec's copy rules). */
const JARGON = /RpcCallError|invalid params|not found:|os error|exit code|EPERM|EACCES|[A-Za-z]:\\|\/Users\/|\/home\/|program not found|Error:/i;

// Real error texts, from the daemon (old ones without `data.problem` and current ones with it) and from the client.
// [what, error, context, expected kind, expected subject, expected primary action id]
const CASES = [
  ["gh missing, daemon 0.21.1", rpc(-32602, "run gh"), "load pull requests", "tool_missing", "gh", "install_tool"],
  ["gh missing, cause kept", rpc(-32602, "run gh: program not found"), "load pull requests", "tool_missing", "gh", "install_tool"],
  ["gh missing, current daemon", rpc(-32010, "The GitHub CLI (gh) isn't installed. Install it from cli.github.com, run gh auth login, and try again. (run gh: program not found)", {
    problem: { kind: "tool_missing", subject: "gh", action: { id: "install_tool", label: "Install GitHub CLI", params: { tool: "gh" } }, detail: "github.pr.list: run gh: program not found", retryable: true },
  }), "load pull requests", "tool_missing", "gh", "install_tool"],
  ["gh signed out", rpc(-32602, "gh pr list: To get started with GitHub CLI, please run:  gh auth login"), "load workflow runs", "signed_out", "gh", "sign_in"],
  ["git missing, old daemon", rpc(-32602, "run git"), "commit your changes", "tool_missing", "git", "install_tool"],
  ["git missing, Unix cause", rpc(-32602, "checkpoint: run git: No such file or directory (os error 2)"), "commit your changes", "tool_missing", "git", "install_tool"],
  ["git missing, current daemon", rpc(-32010, "Git isn't installed on this computer, or Kybern can't find it. Install it, then try again. (run git: program not found)", {
    problem: { kind: "tool_missing", subject: "git", detail: "run git: program not found", retryable: true },
  }), "commit your changes", "tool_missing", "git", "install_tool"],
  ["harness missing", rpc(-32602, "claude isn’t installed or isn’t on PATH"), "send your message", "tool_missing", "claude", "install_tool"],
  ["tailscale missing", rpc(-32603, "Tailscale is not installed on this machine"), "turn on the machine network", "tool_missing", "tailscale", "install_tool"],
  ["npm needs node", rpc(-32602, "The agent installs with npm, which comes with Node.js. Install Node.js, then try again."), "set up the agent", "tool_missing", "node", "install_tool"],
  ["npm ci failed", rpc(-32603, "npm ci failed: npm ERR! code ERESOLVE\nnpm ERR! ERESOLVE could not resolve"), "set up the agent", "internal", undefined, "retry"],
  ["invalid params", rpc(-32602, "invalid params: missing field `thread_id` at line 1 column 2"), "rename the thread", "invalid_input", undefined, undefined],
  ["terminal gone", rpc(-32003, "not found: terminal"), "type in the terminal", "not_found", "terminal", "retry"],
  ["machine offline, daemon", rpc(-32013, "SatyaMas is offline."), "read notes", "offline", "SatyaMas", "retry"],
  ["machine offline, client", new OfflineError("m-1", false), "open the thread", "offline", undefined, "retry"],
  ["machine offline, named client", new OfflineError("m-1", false, "SatyaMas is offline. Try again when it reconnects."), "open the thread", "offline", "SatyaMas", "retry"],
  ["machine error code", { code: "unreachable", message: "Unable to connect to SatyaMas: Network request failed" }, "connect", "offline", undefined, "retry"],
  ["EPERM on Windows", new Error("EPERM: operation not permitted, symlink 'C:\\Program Files\\Kybern\\kybern.exe' -> 'C:\\Users\\Bagus\\bin\\kybern.exe'"), "add kybern to PATH", "permission", undefined, "retry"],
  ["Windows access denied", rpc(-32602, "write C:\\work\\a.txt: Access is denied. (os error 5)"), "save the file", "permission", undefined, "retry"],
  ["method missing", rpc(-32601, "method not found: notes.history"), "show note history", "update_needed", undefined, "update"],
  ["anything else", rpc(-32603, "threads.rename: save thread: database is locked"), "rename the thread", "internal", undefined, "retry"],
  ["a plain Error", new Error("boom"), "rename the thread", "internal", undefined, "retry"],
  ["a string", "RpcCallError: something odd", "rename the thread", "internal", undefined, "retry"],
];

for (const [what, error, action, kind, subject, actionId] of CASES) {
  test(`describeProblem: ${what}`, () => {
    const view = describeProblem(error, { action });
    assert.equal(view.kind, kind);
    assert.equal(view.subject, subject);
    assert.equal(view.action?.id, actionId);
    assert.ok(view.title.length > 0 && !/[.]$/.test(view.title), `a headline without a final period: ${view.title}`);
    assert.doesNotMatch(view.title, JARGON);
    assert.doesNotMatch(view.body, JARGON);
    assert.ok(view.body.length > 0);
    // The technical text is kept, verbatim, for Details.
    assert.ok(view.detail.length > 0);
  });
}

test("headlines name the fix and what it unlocks", () => {
  assert.equal(describeProblem(rpc(-32602, "run gh"), { action: "load pull requests", goal: "see pull requests" }).title, "Install GitHub CLI to see pull requests");
  assert.equal(describeProblem(rpc(-32602, "run git: program not found"), { action: "commit your changes" }).title, "Install Git to commit your changes");
  assert.equal(describeProblem(rpc(-32603, "database is locked"), { action: "rename the thread" }).title, "Couldn't rename the thread");
  assert.equal(describeProblem(rpc(-32013, "SatyaMas is offline."), { action: "read notes" }).title, "SatyaMas is offline");
  const remote = describeProblem(rpc(-32602, "run gh: program not found"), { action: "load pull requests", machine: "SatyaMas" });
  assert.match(remote.body, /isn't installed on SatyaMas/);
});

test("the detail is the daemon's full chain, else the message", () => {
  const sent = rpc(-32010, "Git isn't installed.", { problem: { kind: "tool_missing", subject: "git", detail: "checkpoint: run git: program not found" } });
  assert.equal(describeProblem(sent, { action: "save" }).detail, "checkpoint: run git: program not found");
  assert.equal(describeProblem(rpc(-32602, "invalid params: bad"), { action: "save" }).detail, "invalid params: bad");
});

test("the daemon's title and hint are the fallback only where the client has no words", () => {
  const unknownTool = rpc(-32010, "x", { problem: { kind: "tool_missing", title: "Install the helper", hint: "Kybern needs a helper program. Install it, then try again." } });
  const view = describeProblem(unknownTool, { action: "start" });
  assert.equal(view.title, "Install the helper");
  assert.equal(view.body, "Kybern needs a helper program. Install it, then try again.");
  // Client copy wins for a subject it knows.
  const gh = rpc(-32010, "x", { problem: { kind: "tool_missing", subject: "gh", title: "Daemon words" } });
  assert.equal(describeProblem(gh, { action: "load pull requests" }).title, "Install GitHub CLI to load pull requests");
});

test("a send naming an upload the chat's machine lacks names the file, and the machine when it is another one", () => {
  const missing = rpc(-32003, "clipboard.png didn't upload to this machine. Attach it again.", { problem: { kind: "not_found", subject: "attachment", title: "clipboard.png didn't upload", hint: "Attach it again." } });
  const here = describeProblem(missing, { action: "send your message" });
  assert.deepEqual([here.title, here.body], ["clipboard.png didn't upload", "Attach it again."]);
  assert.equal(describeProblem(missing, { action: "send your message", machine: "fedora" }).title, "clipboard.png didn't upload to fedora");
});

test("a plain daemon sentence becomes the body; technical text never does", () => {
  assert.equal(describeProblem(rpc(-32004, "This note changed on another device. Choose which version to keep."), { action: "save the note" }).body, "This note changed on another device. Choose which version to keep.");
  assert.equal(plainSentence("The file changed on disk since you opened it"), "The file changed on disk since you opened it.");
  for (const technical of ["invalid params: x", "RpcCallError: x", "not found: terminal", "run git: program not found", "C:\\Users\\a is not a directory", "read /Users/me/x: denied", "git worktree add failed: fatal: x", "line one\nline two"])
    assert.equal(plainSentence(technical), null, technical);
});

test("String(error) never prints the class name", () => {
  const error = rpc(-32602, "run gh");
  assert.equal(String(error), "run gh");
  assert.equal(`${error}`, "run gh");
  const sent = rpc(-32010, "x", { problem: { kind: "tool_missing", subject: "gh" } });
  assert.deepEqual(sent.problem, { kind: "tool_missing", subject: "gh" });
  assert.equal(rpc(-32602, "x").problem, undefined);
});

test("plainSentence keeps sentences and drops method-prefixed and one-word messages", () => {
  assert.equal(plainSentence("No agent is signed in"), "No agent is signed in.");
  assert.equal(plainSentence("threads.rename: save thread: database is locked"), null);
  assert.equal(plainSentence("boom"), null);
});

test("a repository another machine added to a group keeps the daemon's wording and offers Try again", () => {
  const problem = {
    kind: "signed_out",
    subject: "group_member",
    title: "Couldn't add docs to this group here",
    hint: "Sign in to github.com with git on this machine, then try again.",
    action: { id: "retry", label: "Try again", params: { project_id: "p" } },
    detail: "git@github.com: Permission denied (publickey).",
    retryable: true,
  };
  const view = describeProblem({ message: "", data: { problem } }, { action: "add the repository" });
  assert.equal(view.title, "Couldn't add docs to this group here");
  assert.equal(view.body, "Sign in to github.com with git on this machine, then try again.");
  assert.equal(view.action?.id, "retry");
  assert.equal(view.detail, "git@github.com: Permission denied (publickey).");
  assert.doesNotMatch(view.title, JARGON);
});

test("a large group repository offers its own copy button", () => {
  const problem = {
    kind: "conflict",
    subject: "group_member",
    title: "Couldn't add assets to this group here",
    hint: "It's 850 MB, so Kybern didn't copy it from another machine by itself.",
    action: { id: "retry", label: "Copy it (850 MB)", params: { project_id: "p", copy_large: true } },
    retryable: true,
  };
  const view = describeProblem({ message: "", data: { problem } }, { action: "add the repository" });
  assert.equal(view.action?.label, "Copy it (850 MB)");
  assert.equal(view.action?.params?.copy_large, true);
});

test("a named Antigravity sign-in keeps agy's words in the detail and never says the code was wrong", () => {
  const agy = 'couldn\'t log in: token exchange failed: Post "https://oauth2.googleapis.com/token": dial tcp: no such host';
  const failed = describeProblem({ message: "x", data: { problem: { kind: "internal", subject: "antigravity_login", detail: agy } } }, { action: "sign in" });
  assert.equal(failed.title, "Antigravity couldn't finish signing in");
  assert.match(failed.body, /newest link/);
  assert.equal(failed.detail, agy);
  const replaced = describeProblem({ message: "x", data: { problem: { kind: "conflict", subject: "antigravity_shared_login", detail: "changed" } } }, { action: "sign in", machine: "MacBook" });
  assert.equal(replaced.title, "Antigravity may have replaced MacBook's own sign-in");
  assert.doesNotMatch(replaced.body, /code/);
});

test("a sandbox's missing sign-in keeps the daemon's words and its fix", () => {
  const problem = {
    kind: "signed_out",
    subject: "sandbox_agent_signed_out",
    title: "Sign in to Claude Code for sandboxes",
    hint: "Sign in once, and every sandbox uses it.",
    action: { id: "sandbox_sign_in", label: "Sign in", params: { agent: "claude-code" } },
    detail: "there is no sign-in for sandboxes",
  };
  const shown = describeProblem(new RpcCallError({ code: -32003, message: "x", data: { problem } }), { action: "start the thread" });
  const turn = describeTurnFailure({ error: "401", problem }, { provider: "claude-code" });
  for (const view of [shown, turn]) {
    assert.equal(view.title, problem.title);
    assert.equal(view.body, problem.hint);
    assert.deepEqual(view.action, problem.action);
    assert.equal(view.detail, problem.detail);
  }
  // A phone doesn't sign in on a computer.
  assert.equal(describeTurnFailure({ error: "401", problem }, { provider: "claude_code", phone: true }).action, undefined);
});

/** Words that people don't read about sandboxes (`docs/design/sandboxes.md`). */
const SANDBOX_JARGON = /\b(box|daemon|token|rpc|error|chat)\b/i;
const SANDBOX_PROBLEM_SUBJECTS = [...Object.values(SANDBOX_SUBJECTS), "sandbox_sign_in", "sandbox_github", "sandbox_setup", "sandbox_of_tomorrow"];

for (const subject of SANDBOX_PROBLEM_SUBJECTS) {
  test(`${subject} has a headline and one sentence of help without the daemon's words`, () => {
    const view = describeSandboxProblem({ kind: "internal", subject, detail: "the service said: status 418" });
    assert.match(view.title, /^[A-Z].*[^.]$/);
    assert.match(view.body, /^[A-Z][^.]*\.$/);
    assert.doesNotMatch(`${view.title} ${view.body}`, SANDBOX_JARGON);
    assert.doesNotMatch(view.title, JARGON);
    assert.doesNotMatch(view.title, /^Couldn't start the sandbox$/, "words of its own");
    // A project's sandboxes are no failure, and the headline has their number.
    assert.equal(view.detail, subject === SANDBOX_SUBJECTS.projectHasBoxes ? "" : "the service said: status 418");
    assert.ok(view.secondary);
    // A turn that failed for it says the same, not that the agent stopped.
    assert.equal(describeTurnFailure({ error: "x", problem: { kind: "signed_out", subject } }, { provider: "codex" }).title, view.title);
  });
}

test("the daemon names the service, and its fixes come along with their parameters", () => {
  const problem = {
    kind: "conflict", subject: SANDBOX_SUBJECTS.unsaved, title: "Some work is only in this sandbox", hint: "It would be deleted.", detail: "unsaved",
    action: { id: "sandbox_retry", label: "Try again" },
    secondary: { id: "sandbox_run_here", label: "Run here without it", params: { leave_unsaved: true } },
  };
  const view = describeSandboxProblem(problem);
  assert.deepEqual([view.title, view.body, view.action, view.secondary], [problem.title, problem.hint, problem.action, problem.secondary]);
  assert.deepEqual(sandboxFixes(problem), [problem.action, problem.secondary]);
});

test("a failed sandbox always offers to try again and to run on this computer, after the fix", () => {
  const key = { kind: "signed_out", subject: SANDBOX_SUBJECTS.keyExpired, title: "Your Boat API key has expired", action: { id: "sandbox_settings", label: "Add a new key" }, secondary: { id: "sandbox_retry", label: "Try again" } };
  assert.deepEqual(sandboxFixes(key).map((fix) => fix.id), ["sandbox_settings", "sandbox_retry", "sandbox_run_here"]);
  assert.deepEqual(sandboxFixes(undefined).map((fix) => fix.id), ["sandbox_retry", "sandbox_run_here"]);
});

test("of several sandbox problems the one the person can fix is shown", () => {
  const of = (subject) => ({ kind: "internal", subject });
  const [busy, gone, key, off] = [SANDBOX_SUBJECTS.rateLimited, SANDBOX_SUBJECTS.unreachable, SANDBOX_SUBJECTS.keyRefused, SANDBOX_SUBJECTS.off].map(of);
  assert.equal(mainSandboxProblem([busy, null, gone, key]), key);
  assert.equal(mainSandboxProblem([key, off]), off);
  assert.equal(mainSandboxProblem([undefined, of("something_new"), busy]), busy);
  assert.equal(mainSandboxProblem([null, undefined]), undefined);
});

test("an agent's own failure in a sandbox offers the sandboxes' sign-in, never this computer's accounts or updates", () => {
  const signedOut = describeTurnFailure({ error: "401", problem: { kind: "signed_out", subject: "codex" } }, { provider: "codex", sandbox: true });
  assert.deepEqual(signedOut.action, { id: "sandbox_sign_in", label: "Sign in", params: { agent: "codex" } });
  assert.equal(signedOut.secondary, undefined);
  const limited = describeTurnFailure({ error: "429", problem: { kind: "permission", subject: "rate_limit", hint: "Your limit resets at 5 PM. Or not." } }, { provider: "codex", sandbox: true });
  assert.equal(limited.action, undefined);
  assert.match(limited.body, /^Your limit resets at 5 PM\. Wait for the limit to reset, or choose another model/);
  const old = describeTurnFailure({ error: "x", problem: { kind: "update_needed", subject: "codex" } }, { provider: "codex", sandbox: true });
  assert.notEqual(old.action.id, "update_agent");
  // On the computer, as before.
  assert.equal(describeTurnFailure({ error: "401", problem: { kind: "signed_out", subject: "codex" } }, { provider: "codex" }).action.id, "sign_in");
});

test("a phone's problem is told in the daemon's words, and its raw text stays in the details", () => {
  const problem = { kind: "offline", subject: "phone_helpers", title: "Phones couldn’t be set up", hint: "Check the internet connection, then try again.", detail: "getaddrinfo ENOTFOUND" };
  const view = describeProblem({ message: "getaddrinfo ENOTFOUND", data: { problem } }, { action: "set up phones" });
  assert.deepEqual([view.title, view.body, view.detail, view.action.id], [problem.title, problem.hint, problem.detail, "retry"]);
});
