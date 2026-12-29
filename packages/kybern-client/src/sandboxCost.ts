// What sandboxes cost, and the monthly limit: the words and sums both apps share. Every amount is an estimate in millionths of
// a currency, one for each currency and never converted; `docs/design/sandboxes.md` says how the daemon counts.
import { sandboxPrice } from "./sandboxes.ts";
import {
  SANDBOX_LIMIT_TOOL,
  type ApprovalDecision,
  type ApprovalRequest,
  type ProjectId,
  type SandboxBoxCost,
  type SandboxesCostResult,
  type SandboxLimitCardInput,
  type SandboxLimitStatus,
  type SandboxMoney,
  type SandboxMonthlyLimit,
  type SandboxSpend,
} from "./types.ts";

const MICROS = 1_000_000;
const CENT = MICROS / 100;

// ---- amounts ----

/** "$4.20"; "less than $0.01" for a little that would read as nothing. `round` leaves out ".00", for an amount somebody chose. */
export function sandboxMoney({ micros, currency = "USD" }: { micros: number; currency?: string }, round = false): string {
  const digits = round && micros % MICROS === 0 ? 0 : 2;
  const format = (value: number) => {
    try {
      return new Intl.NumberFormat("en-US", { style: "currency", currency, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
    } catch {
      return `${value.toFixed(digits)} ${currency}`;
    }
  };
  return micros > 0 && micros < CENT / 2 ? `less than ${format(CENT / MICROS)}` : format(micros / MICROS);
}

/** "$4.20", "$4.20 and €1.10"; `null` when nothing ran or no price is known. */
function amounts(spend: Pick<SandboxSpend, "amounts">): string | null {
  return spend.amounts.length ? spend.amounts.map((money) => sandboxMoney(money)).join(" and ") : null;
}

/** For a row under a headline that says these are estimates: "$4.20", or "at least $4.20" when a part is missing. */
export function sandboxSpendFigure(spend: SandboxSpend): string {
  const text = amounts(spend);
  if (!text) return spend.running_seconds > 0 ? "Price unknown" : sandboxMoney({ micros: 0 });
  return spend.at_least && !text.startsWith("less") ? `at least ${text}` : text;
}

/** On its own: "about $4.20", "at least $4.20". `null` when there is nothing to say yet. */
export function sandboxSpendText(spend: SandboxSpend): string | null {
  const text = amounts(spend);
  if (!text) return null;
  return text.startsWith("less") ? text : `${spend.at_least ? "at least" : "about"} ${text}`;
}

/** The first word of a line or a title. */
export const sandboxSentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** What an estimate leaves out, said once where the month is shown. */
export const SANDBOX_COST_NOTE = "Services may also bill for storage and traffic.";

/** What a person typed into an amount: "25", "$12.50", "12,50", "1,000". `null` for anything that isn't an amount above zero. */
export function parseSandboxMoney(text: string): number | null {
  const plain = text.trim().replace(/^[^\d.,-]+/, "").replace(/\s/g, "");
  const value = /^\d{1,3}(,\d{3})+(\.\d{0,2})?$/.test(plain) ? plain.replaceAll(",", "") : plain.replace(",", ".");
  if (!/^(\d+(\.\d{0,2})?|\.\d{1,2})$/.test(value)) return null;
  const micros = Math.round(Number(value) * 100) * CENT;
  return micros > 0 && Number.isSafeInteger(micros) ? micros : null;
}

/** An amount as a person types it: "25", "12.50". */
export const sandboxMoneyInput = (micros: number): string => (micros % MICROS === 0 ? String(micros / MICROS) : (micros / MICROS).toFixed(2));

/** "$" for the front of a field; the code when a currency has no short sign. */
export function sandboxCurrencySign(currency = "USD"): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(0).replace(/[\d.,\s]/g, "") || currency;
  } catch {
    return currency;
  }
}

// ---- where it went ----

const NOTHING: SandboxSpend = { amounts: [], at_least: false, running_seconds: 0 };

/** Several estimates as one, each currency by itself. */
export function addSandboxSpend(spends: readonly SandboxSpend[]): SandboxSpend {
  const byCurrency = new Map<string, number>();
  for (const spend of spends) for (const { currency, micros } of spend.amounts) byCurrency.set(currency, (byCurrency.get(currency) ?? 0) + micros);
  const sums: SandboxMoney[] = [...byCurrency].map(([currency, micros]) => ({ currency, micros }));
  return spends.reduce<SandboxSpend>((sum, spend) => ({ ...sum, at_least: sum.at_least || spend.at_least, running_seconds: sum.running_seconds + spend.running_seconds }), { ...NOTHING, amounts: sums });
}

export interface SandboxCostLine {
  key: string;
  label: string;
  cost: SandboxSpend;
}
export interface SandboxCostProject extends SandboxCostLine {
  /** Its sandboxes, the most expensive first, then the rest as one line. */
  sandboxes: SandboxCostLine[];
}

/** So many sandboxes of a project are named. */
const NAMED = 3;

/**
 * What one service cost by project, and each project by sandbox. `name` says what a person calls a sandbox (its own name or
 * its thread's title); one that nobody can name any more counts among the others.
 */
export function sandboxCostByProject(cost: Pick<SandboxesCostResult, "projects" | "sandboxes">, service: string, name: (box: SandboxBoxCost) => string | null | undefined): SandboxCostProject[] {
  const mine = new Map<ProjectId, SandboxBoxCost[]>();
  for (const box of cost.sandboxes) if (box.service === service) mine.set(box.project_id, [...(mine.get(box.project_id) ?? []), box]);
  // The daemon's order of projects counts every service; within one, the amounts here decide.
  const most = (spend: SandboxSpend) => Math.max(0, ...spend.amounts.map((money) => money.micros));
  return [...mine]
    .map(([project, boxes]) => ({
      key: project,
      label: cost.projects.find((item) => item.project_id === project)?.project_name ?? "Removed project",
      cost: addSandboxSpend(boxes.map((box) => box.cost)),
      sandboxes: namedBoxes(boxes, name),
    }))
    .sort((a, b) => most(b.cost) - most(a.cost));
}

function namedBoxes(boxes: readonly SandboxBoxCost[], name: (box: SandboxBoxCost) => string | null | undefined): SandboxCostLine[] {
  const shown: SandboxCostLine[] = [];
  const rest: SandboxBoxCost[] = [];
  const ahead = boxes.filter((box) => box.prepared);
  for (const box of boxes) {
    if (box.prepared) continue;
    const label = name(box)?.trim();
    if (label && shown.length < NAMED) shown.push({ key: box.box_id, label, cost: box.cost });
    else rest.push(box);
  }
  if (ahead.length) shown.push({ key: "ahead", label: "Set up ahead for new threads", cost: addSandboxSpend(ahead.map((box) => box.cost)) });
  if (rest.length) shown.push({ key: "rest", label: shown.length ? `${rest.length} ${rest.length === 1 ? "other" : "others"}` : `${rest.length} ${rest.length === 1 ? "sandbox" : "sandboxes"}`, cost: addSandboxSpend(rest.map((box) => box.cost)) });
  return shown;
}

// ---- the monthly limit ----

/** What happens at the limit, beside the setting. */
export const sandboxLimitNote = (status?: Pick<SandboxLimitStatus, "reached"> | null): string =>
  status?.reached ? "Reached. New sandboxes ask first, running ones go on." : "At the limit, new sandboxes ask first. Running ones go on.";

/** A limit to offer in place of this one: a round amount that leaves room above what the month already costs. */
export function higherSandboxLimit(status: Pick<SandboxLimitStatus, "limit" | "spent_micros" | "held_micros">): number {
  const wanted = Math.max(status.limit.micros, status.spent_micros + status.held_micros) * 1.2;
  const step = (wanted <= 50 * MICROS ? 5 : wanted <= 200 * MICROS ? 10 : wanted <= 1000 * MICROS ? 50 : 100) * MICROS;
  return Math.ceil(wanted / step) * step;
}

/** The card that asks before a sandbox is made at the limit. */
export function sandboxLimitCardInput(approval: Pick<ApprovalRequest, "tool_name" | "input">): SandboxLimitCardInput | null {
  if (approval.tool_name !== SANDBOX_LIMIT_TOOL) return null;
  const input = approval.input as unknown as SandboxLimitCardInput | null;
  return input && typeof input === "object" && typeof input.service_name === "string" && typeof input.status?.limit?.micros === "number" ? input : null;
}

export const sandboxLimitTitle = (input: Pick<SandboxLimitCardInput, "service_name">): string => `Start another ${input.service_name} sandbox?`;

/** Where the month stands, then what this one adds. */
export function sandboxLimitMeta(input: SandboxLimitCardInput): string {
  const { limit, spent_micros, at_least } = input.status;
  const currency = limit.currency ?? "USD";
  const spent = sandboxSpendText({ amounts: [{ micros: spent_micros, currency }], at_least, running_seconds: 0 });
  const chosen = sandboxMoney({ micros: limit.micros, currency }, true);
  // Sandboxes that just started count for their first hour, so the limit can be reached before the money is spent.
  const stands = spent_micros >= limit.micros ? `Sandboxes have cost ${spent} this month. Your limit is ${chosen}.` : `Sandboxes have cost ${spent} this month, and the ones running now can reach your ${chosen} limit.`;
  const price = input.price_micros_per_hour ? sandboxPrice(input) : null;
  return price ? `${stands} This one costs about ${price}.` : stands;
}

/** The lasting answer says how far it goes. Any other amount is in Settings → Sandboxes. */
export const sandboxLimitAnswers = (input: Pick<SandboxLimitCardInput, "status">) => ({
  once: "Allow this one",
  raise: `Raise limit to ${sandboxMoney({ micros: higherSandboxLimit(input.status), currency: input.status.limit.currency }, true)}`,
  deny: "Don’t allow",
});
export const allowSandboxOnce: ApprovalDecision = { decision: "submit", response: { allow_once: true } };
export const raiseSandboxLimit = (micros: number): ApprovalDecision => ({ decision: "submit", response: { limit_micros: micros } });

/** The month begins where the person is, which isn't always where the computer thinks it is. */
export const personTimeZone = (): string | undefined => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
};

/** What to save as `sandboxes.monthly_limit`; no amount turns it off. */
export const sandboxMonthlyLimit = (micros: number, before?: SandboxMonthlyLimit | null, zone = personTimeZone()): SandboxMonthlyLimit | null =>
  micros > 0 ? { micros, currency: before?.currency ?? "USD", ...(zone ? { time_zone: zone } : {}) } : null;
