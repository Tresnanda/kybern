// Kybern UI: the last check on what a block asks to open, on the client that opens it. Project rows pass what the agent
// wrote straight from their props, so they need it as much as `kybern.open` does.

import type { UiOpenTarget } from "./contract.ts";

const MAX_PATH = 1024;
const text = (value: unknown, max: number): string | null =>
  typeof value === "string" && value.trim() !== "" && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value) ? value.trim() : null;
const count = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null);

/** A path the daemon will judge (inside the workspace, or outside it with the reader's permission): never a URL, a network
 *  share, a home shorthand or a path that climbs with `..`, whose name would not say where it leads. */
function filePath(value: unknown): string | null {
  const path = text(value, MAX_PATH);
  return path && !/^([\\/]{2}|~)/.test(path) && !path.split(/[\\/]/).includes("..") && (!/^[a-z][a-z0-9+.-]*:/i.test(path) || /^[a-z]:[\\/]/i.test(path)) ? path : null;
}

/** A sha or ref as git names one, never an option or a range (`Repo::resolve_commit` holds the same rule). */
export function uiRevision(value: unknown): string | null {
  const revision = text(value, 256);
  return revision && !revision.startsWith("-") && !revision.includes("..") && !/[\s:?*[\\]/.test(revision) ? revision : null;
}

/** An id as Kybern writes them: a uuid, a task key. */
const itemId = (value: unknown): string | null => {
  const id = text(value, 128);
  return id && /^[\w-]+$/.test(id) ? id : null;
};

/** `target` with every field checked, or null when it may not open. */
export function safeUiTarget(target: UiOpenTarget): UiOpenTarget | null {
  switch (target.kind) {
    case "file": {
      const path = filePath(target.path), line = count(target.line), endLine = count(target.endLine);
      return path ? { kind: "file", path, ...(line ? { line } : {}), ...(endLine ? { endLine } : {}) } : null;
    }
    case "diff": {
      const path = target.path === undefined ? undefined : filePath(target.path);
      const base = target.base === undefined ? undefined : uiRevision(target.base);
      const head = target.head === undefined ? undefined : uiRevision(target.head);
      if (path === null || base === null || head === null) return null;
      return { kind: "diff", ...(path ? { path } : {}), ...(base ? { base } : {}), ...(head ? { head } : {}) };
    }
    case "commit": {
      const sha = uiRevision(target.sha);
      return sha ? { kind: "commit", sha } : null;
    }
    case "pr": {
      const number = count(target.number);
      return number ? { kind: "pr", number } : null;
    }
    case "task":
    case "note":
    case "thread": {
      const id = itemId(target.id);
      return id ? { kind: target.kind, id } : null;
    }
    case "url": {
      const raw = text(target.url, 4096);
      try {
        const url = new URL(raw ?? "");
        return (url.protocol === "https:" || url.protocol === "http:") && url.hostname && !url.username && !url.password ? { kind: "url", url: url.href } : null;
      } catch {
        return null;
      }
    }
    default:
      return null;
  }
}
