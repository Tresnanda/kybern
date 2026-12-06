// What the pull request sheet and the in-thread card show, as pure rules (tests/pr-sheet.test.mjs). The reading
// itself is the shared one (`assessPullRequest`, `groupChecks`), so the phone offers exactly what the desktop card
// offers: Merge, with the method the assessment picks, only when the assessment says it can merge now and the signed-in
// account may. The phone adds one thing the desktop card leaves to its pull request page: a draft's "Ready for review".
import {
  assessPullRequest,
  checksOutcome,
  groupChecks,
  PR_STATE_WORDS,
  resolvePrStateKind,
  type AssessInput,
  type CheckGroup,
  type PrStateKind,
} from "../../../../packages/kybern-client/src/pullRequests.ts";
import type { MergeMethod, PrChecksSummary, PrDetailResult, PullRequest } from "../../../../packages/kybern-client/src/types.ts";

export type SheetPrimary =
  | { kind: "merge"; label: string; method: MergeMethod }
  | { kind: "mark_ready"; label: string }
  | null;

/** The floating bar's one primary action, from the shared assessment; null when there is nothing to do here. */
export function sheetPrimary(detail: AssessInput | null | undefined, now?: number): SheetPrimary {
  if (!detail || detail.pull_request.state.toUpperCase() !== "OPEN") return null;
  const { primary } = assessPullRequest(detail, now);
  if (primary.kind === "merge" && detail.viewer?.can_merge !== false)
    return { kind: "merge", label: "Merge", method: primary.method ?? "squash" };
  if (primary.kind === "ready_for_review") return { kind: "mark_ready", label: "Ready for review" };
  return null;
}

const METHOD_WORDS: Record<MergeMethod, string> = { squash: "Squash merge", merge: "Merge", rebase: "Rebase and merge" };
/** The desktop MergeDialog's words. */
export function mergeConfirmCopy(pr: Pick<PullRequest, "number" | "base">, method: MergeMethod) {
  return {
    title: "Merge pull request?",
    message: `${METHOD_WORDS[method]} #${pr.number} at the reviewed head into ${pr.base}. The branch stays available.`,
    confirm: "Merge pull request",
  };
}

/** The method under the Merge label: "Squash", "Merge commit", "Rebase". */
export const METHOD_SHORT: Record<MergeMethod, string> = { squash: "Squash", merge: "Merge commit", rebase: "Rebase" };

/** Checks as the sheet lists them: failing and running ones open, passed and skipped folded under one row. */
export function checkSections(detail: Pick<PrDetailResult, "checks"> | null | undefined, now?: number) {
  const groups = groupChecks(detail?.checks ?? [], now);
  const open: CheckGroup[] = [];
  const folded: CheckGroup[] = [];
  for (const group of groups) (group.bucket === "failed" || group.bucket === "pending" ? open : folded).push(group);
  const passed = folded.filter((g) => g.bucket === "passed").length;
  const skipped = folded.length - passed;
  const foldLabel = [passed ? `${passed} passed` : "", skipped ? `${skipped} skipped` : ""].filter(Boolean).join(" · ");
  return { open, folded, foldLabel };
}

const REVIEW_WORDS: Record<string, string> = {
  APPROVED: "Approved",
  CHANGES_REQUESTED: "Changes requested",
  REVIEW_REQUIRED: "Needs review",
};
/** The card's and sheet's review word; empty when GitHub gave no decision. */
export function reviewWord(decision: string | null | undefined): string {
  return REVIEW_WORDS[(decision ?? "").toUpperCase()] ?? "";
}

/** How the merge reads in the status block: "Ready to merge", "Conflicts with main", "Waiting on 3 checks". */
export function mergeabilityLine(detail: AssessInput | null | undefined, now?: number): string {
  if (!detail || detail.pull_request.state.toUpperCase() !== "OPEN") return "";
  return assessPullRequest(detail, now).title;
}

function checksSpoken(summary: PrChecksSummary | undefined): string {
  const outcome = checksOutcome(summary);
  if (!summary || !outcome) return "";
  const n = (count: number) => `${count} ${count === 1 ? "check" : "checks"}`;
  if (outcome === "failed") return `${n(summary.failed)} failed`;
  if (outcome === "pending") return `${n(summary.pending)} running`;
  if (outcome === "skipped") return `${n(summary.skipped)} skipped`;
  return summary.passed === 1 ? "check passed" : `all ${summary.passed} checks passed`;
}

/** The card's spoken summary: "Pull request 123, Fix login, open, 2 checks failed, needs review". */
export function prSpokenSummary(number: number, title: string, pr: PullRequest | null | undefined, mergeState?: string | null) {
  const kind: PrStateKind | null = pr ? resolvePrStateKind(pr, mergeState ?? pr.merge_state_status) : null;
  const open = pr?.state.toUpperCase() === "OPEN";
  return [
    `Pull request ${number}`,
    title,
    kind ? PR_STATE_WORDS[kind].toLowerCase() : "",
    open ? checksSpoken(pr?.checks_summary) : "",
    open && !pr?.is_draft ? reviewWord(pr?.review_decision).toLowerCase() : "",
  ]
    .filter(Boolean)
    .join(", ");
}

/** `github.com/acme/app`, `git@github.com:acme/app.git` → `acme/app` (lower case); null for anything else. */
export function repoOf(remote: string | null | undefined): string | null {
  const match = /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(remote?.trim() ?? "");
  return match ? match[1]!.toLowerCase() : null;
}
