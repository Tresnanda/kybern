// Which accounts the model sheet's rail lists for one agent (pure, tested in `tests/model-sheet-accounts.test.mjs`).
//
// The rail shows the accounts of the machine the chat runs on, read from that machine (`providers.accounts.list`
// there): never another machine's, since instance ids are per machine. One tile per real account: logins that are
// signed out are left out, and two logins of one identity (`<kind>:<email>`, the desktop's rule in
// `apps/gpuix/src/accounts/unified.ts`) are one tile. The current login always stays, so the sheet can show it.
import type { AccountSummary, ProviderStatus } from "../../../../packages/kybern-client/src/types";
import { accountLabel } from "../state/accountLabel.ts";

export type RailAccount = {
  instance: string;
  /** The account's name as a person reads it: its own name, else its email. */
  name: string;
  /** The badge letter: the first letter of `name`. */
  initial: string;
  color?: string;
};

/** The daemon's name for an agent's own shell login; it says nothing about whose it is. */
const GENERIC = new Set(["cli account", "terminal login", "default", ""]);

/** `<kind>:<email>`, lowercase: the same account on every machine. */
const keyOf = (account: AccountSummary): string | null => {
  const email = account.identity?.email?.trim().toLowerCase();
  return account.key || (email ? `${account.provider.kind}:${email}` : null);
};

/** Signed in, or borrowing another machine's sign-in (`presenceState` in the desktop's unified accounts). */
const usable = (account: AccountSummary): boolean => {
  const broker = account.broker?.state;
  if (broker) return broker === "borrowing" || broker === "lending";
  if (account.status === "signed_in") return true;
  if (account.status === "signed_out" || account.status === "needs_sign_in") return false;
  return !!account.identity;
};

/** "BeMe Claude", or the email when the name is only the CLI's ("CLI account"). */
export function railAccountName(account: AccountSummary, ran = false): string {
  const name = account.name?.trim() ?? "";
  if (!GENERIC.has(name.toLowerCase())) return name;
  return account.identity?.email?.trim() || accountLabel(account.provider.instance, ran);
}

/** The first letter or digit of a name, uppercase; never an id's. */
export const initialOf = (name: string): string => (name.match(/[\p{L}\p{N}]/u)?.[0] ?? "").toUpperCase();

/**
 * The accounts one agent's rail tiles stand for. `accounts` is null until the chat's machine answers (or when it is too
 * old to list accounts): then the agent is one tile on its current or default login.
 */
export function railAccounts(
  provider: Pick<ProviderStatus, "kind" | "instances">,
  accounts: readonly AccountSummary[] | null,
  options: { current?: string | null; ran?: boolean } = {},
): RailAccount[] {
  const { current, ran = false } = options;
  const instances = provider.instances.length ? provider.instances : ["default"];
  const fallback = current && instances.includes(current) ? current : instances.includes("default") ? "default" : instances[0]!;
  const own = (accounts ?? []).filter((a) => a.provider.kind === provider.kind && instances.includes(a.provider.instance));
  const shown = own.filter((a) => usable(a) || a.provider.instance === current);
  if (!shown.length) {
    const account = own.find((a) => a.provider.instance === fallback);
    const name = account ? railAccountName(account, ran) : accountLabel(fallback, ran);
    return [{ instance: fallback, name, initial: initialOf(name), ...(account?.color ? { color: account.color } : {}) }];
  }
  // One tile per identity: the current login wins, then the machine's default, then the order the machine lists them.
  const rank = (a: AccountSummary) => (a.provider.instance === current ? 0 : a.is_default ? 1 : 2);
  const byKey = new Map<string, AccountSummary>();
  for (const account of shown) {
    const key = keyOf(account) ?? `instance:${account.provider.instance}`;
    const held = byKey.get(key);
    if (!held || rank(account) < rank(held)) byKey.set(key, account);
  }
  const kept = new Set(byKey.values());
  return shown
    .filter((a) => kept.has(a))
    .sort((a, b) => Number(b.is_default) - Number(a.is_default))
    .map((account) => {
      const name = railAccountName(account, ran);
      return {
        instance: account.provider.instance,
        name,
        initial: initialOf(name),
        ...(account.color ? { color: account.color } : {}),
      };
    });
}
