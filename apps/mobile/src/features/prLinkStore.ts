// The pull requests behind in-thread PR cards, shared by the card and its sheet so the sheet opens on what the card
// already read and a merge in the sheet redraws the card. Like the desktop card (`apps/gpuix/src/transcript/PrCard.tsx`):
// the detail comes from `github.pr.detail` on a checkout of the repository: the one on the thread's own machine first,
// then the other machines' (online ones before cached ones), each asked on its own machine until one answers. Lists
// merge every machine's checkout into one project row named after the machine the phone is at, so that row's id can
// point at a machine that is asleep while the thread's own machine has the same repository. An answer is
// reused for a minute, the sheet reads again when it opens, and at most 32 are kept for the app session.
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { MachineId } from "../../../../packages/kybern-client/src/types";
import type { PrDetailResult, PrFile, Project, PullRequestLink } from "../state/protocol";
import type { ProblemModel } from "../state/problems";
import { listsOf, machineHub, problemFor, rpc, useApp } from "../state/runtime";
import { scopedKey } from "../../../../packages/kybern-client/src/machineMerge";
import { rankPrCheckouts, repoOf } from "./prSheetModel";

/** A checkout of the repository: the project and, with several machines, the machine it is on. */
export type PrTarget = { projectId: string; projectName: string; machineId?: MachineId };
export type PrEntry = {
  /** Null when no known project has the repository. */
  target: PrTarget | null;
  detail?: PrDetailResult;
  problem?: ProblemModel;
  at: number;
  loading: boolean;
};

const FRESH_MS = 60_000;
const KEPT = 32;
const cache = new Map<string, PrEntry>();
const inflight = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

export const prLinkKey = (link: Pick<PullRequestLink, "owner" | "repo" | "number">) =>
  `${link.owner}/${link.repo}#${link.number}`.toLowerCase();

function put(key: string, entry: PrEntry) {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > KEPT) cache.delete(cache.keys().next().value!);
  listeners.forEach((fn) => fn());
}

/**
 * The checkouts of `owner/repo` to ask, best first: the thread's own project, then the same repository on the thread's
 * machine, on other reachable machines, then on machines known only from their cached lists.
 */
export function targetsFor(link: Pick<PullRequestLink, "owner" | "repo">, threadId: string): PrTarget[] {
  const want = `${link.owner}/${link.repo}`.toLowerCase();
  const matches = (p: Project | undefined): p is Project => !!p && p.kind !== "group" && repoOf(p.repo?.remote) === want;
  const hub = machineHub();
  const view = hub.view();
  if (view.machines.length < 2) {
    const lists = listsOf(view, null);
    const own = lists.projects.find((p) => p.id === lists.threads.find((t) => t.id === threadId)?.project_id);
    const ordered = [own, ...lists.projects.filter((p) => p !== own)].filter(matches);
    return ordered.map((p) => ({ projectId: p.id, projectName: p.name }));
  }
  const home = hub.routeFor({ thread_id: threadId }) ?? hub.primaryMachineId;
  const checkouts = view.projects.flatMap((logical) => logical.instances);
  return rankPrCheckouts(checkouts, `${link.owner}/${link.repo}`, home, threadProjectOn(view, home, threadId));
}

/** The project id the thread has on its own machine (merged lists rename it to the row's id). */
function threadProjectOn(view: ReturnType<ReturnType<typeof machineHub>["view"]>, machineId: MachineId | undefined, threadId: string) {
  return machineId ? view.threads.byKey.get(scopedKey(machineId, threadId))?.thread.project_id : undefined;
}

/** Read the pull request again unless a read is under way. Keeps what was shown while it reads. */
export function loadPrLink(link: PullRequestLink, threadId: string): Promise<void> {
  const key = prLinkKey(link);
  const running = inflight.get(key);
  if (running) return running;
  const known = cache.get(key);
  const found = targetsFor(link, threadId);
  // The checkout that answered last goes first again.
  const targets = known?.target ? [known.target, ...found.filter((t) => !sameTarget(t, known.target!))] : found;
  const first = targets[0] ?? null;
  put(key, { target: first, detail: known?.detail, problem: known?.problem, at: known?.at ?? 0, loading: !!first });
  if (!first) return Promise.resolve();
  const work = (async () => {
    let failure: unknown;
    for (const target of targets) {
      try {
        const detail = await rpc("github.pr.detail", { project_id: target.projectId, number: link.number }, target.machineId);
        // An unchanged answer keeps the old object, so nothing redraws.
        const same = known?.detail && JSON.stringify(known.detail) === JSON.stringify(detail);
        put(key, { target, detail: same ? known!.detail : detail, at: Date.now(), loading: false });
        return;
      } catch (e) {
        failure ??= e;
      }
    }
    const problem = problemFor(failure, { action: "load this pull request", goal: "load pull requests" }, { pr: true, params: { project_id: first.projectId } });
    put(key, { target: first, detail: cache.get(key)?.detail, problem, at: Date.now(), loading: false });
  })().finally(() => inflight.delete(key));
  inflight.set(key, work);
  return work;
}

const sameTarget = (a: PrTarget, b: PrTarget) => a.projectId === b.projectId && a.machineId === b.machineId;

/** After a merge or another action: what GitHub says next, drawn at once. */
export function setPrDetail(link: PullRequestLink, detail: PrDetailResult) {
  const key = prLinkKey(link);
  const known = cache.get(key);
  put(key, { target: known?.target ?? null, detail, at: Date.now(), loading: false });
}

/**
 * The pull request behind a card: what was read before at once, then a fresh read when the answer is older than a minute.
 * `fresh` (the sheet) reads again on open whatever its age.
 */
export function usePrLink(link: PullRequestLink, threadId: string, { fresh = false }: { fresh?: boolean } = {}) {
  const key = prLinkKey(link);
  const status = useApp().status;
  const entry = useSyncExternalStore(subscribe, () => cache.get(key));
  // Not gated on the phone's own connection: the pull request is read on the thread's machine, which may be reachable
  // while the computer the phone is at sleeps. A reconnect (`status`) reads again after a failure.
  useEffect(() => {
    const known = cache.get(key);
    if (!fresh && known && (known.loading || (!known.problem && Date.now() - known.at < FRESH_MS))) return;
    void loadPrLink(link, threadId);
    // `link` is identified by `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, threadId, status, fresh]);
  const refresh = useCallback(() => void loadPrLink(link, threadId), [key, threadId]); // eslint-disable-line react-hooks/exhaustive-deps
  return { entry, refresh };
}

type FilesPage = { key: string; files: PrFile[]; more: boolean };
/** The file pages of pull requests shown this launch (keyed by head commit, so a push reads again), newest last. */
const filePages = new Map<string, FilesPage>();
const FILE_PAGES = 20;

/**
 * The first page of changed files, read while the sheet is open. A sheet opened again shows the page it read
 * last time for the same head at once, then reads it again. Null until it answers or when it fails.
 */
export function usePrFiles(target: PrTarget | null | undefined, number: number, head: string | undefined) {
  const status = useApp().status;
  const key = `${target?.machineId ?? ""}:${target?.projectId ?? ""}:${number}:${head ?? ""}`;
  const [files, setFiles] = useState<FilesPage | null>(() => filePages.get(key) ?? null);
  useEffect(() => {
    if (!target || !head) return;
    let live = true;
    void rpc("github.pr.page", { project_id: target.projectId, number, kind: "files", page: 1 }, target.machineId).then(
      (page) => {
        const next = { key, files: page.files, more: page.has_more };
        filePages.delete(key);
        filePages.set(key, next);
        while (filePages.size > FILE_PAGES) filePages.delete(filePages.keys().next().value!);
        if (live) setFiles(next);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [key, status]); // eslint-disable-line react-hooks/exhaustive-deps
  return files?.key === key ? files : (filePages.get(key) ?? null);
}
