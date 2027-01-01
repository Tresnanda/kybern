// Where an agent in a sandbox gets its sign-in from, in words: the one the person has at the sandbox service itself, or the
// one Kybern keeps for sandboxes. The rules are the daemon's (`docs/design/sandboxes.md`, Sign-ins); this only says them.
import { keyVariableName } from "./sandboxes.ts";
import type { SandboxGithub, SandboxServiceInfo, SandboxServiceSignIn, SandboxSignIn } from "./types.ts";

type Named = Pick<SandboxServiceInfo, "id" | "name" | "sign_ins_bring_others">;

/** "Boat", "Boat and instabox", "a, b or c". */
export const listed = (names: readonly string[], word: "and" | "or"): string =>
  names.length < 2 ? names[0] ?? "" : `${names.slice(0, -1).join(", ")} ${word} ${names.at(-1)}`;
const namesOf = (entries: readonly SandboxServiceSignIn[], services: readonly Named[]): string[] =>
  entries.map((entry) => services.find((service) => service.id === entry.service)?.name ?? entry.service);
const through = (signIn: SandboxSignIn, how: SandboxServiceSignIn["through"]) => (signIn.services ?? []).filter((entry) => entry.through === how);
/** The service has one, or can't say, so the next new sandbox finds out. */
const mayHave = (entry: SandboxServiceSignIn) => entry.service_has !== false;

const ENDS_SOON_DAYS = 30;

/** Kybern's own sign-in; `null` when there is none. `inside` a sentence it is the person's: "your API key". */
function kyberns(signIn: SandboxSignIn, accountName: string | undefined, now: number, inside = false): string | null {
  if (signIn.status !== "signed_in") return null;
  const your = inside ? "your " : "";
  const source = signIn.source;
  if (source?.kind === "api_key") return `${your}${(signIn.key_variables?.length ?? 0) > 1 ? `${keyVariableName(source.variable)} ` : ""}API key`;
  if (source?.kind === "account") return accountName ?? `${your}ChatGPT account`;
  if (signIn.agent === "antigravity") return (source?.kind === "browser" && source.account) || `${your}Google account`;
  const ends = signIn.expires_at ? Date.parse(signIn.expires_at) : NaN;
  const soon = ends - now < ENDS_SOON_DAYS * 86_400_000 ? ` until ${new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric" }).format(ends)}` : "";
  return `${your}Claude subscription${soon}`;
}

/** What an agent's row says under its name; `null` when the button beside it says it all. */
export function signInLine(signIn: SandboxSignIn, services: readonly Named[] = [], accountName?: string, now = Date.now()): string | null {
  const ended = signIn.status === "expired";
  const there = through(signIn, "service");
  if (!there.length) return ended ? "The sign-in has ended" : kyberns(signIn, accountName, now);
  const at = `Signed in at ${listed(namesOf(there, services), "and")}`;
  const rest = (signIn.services ?? []).filter((entry) => entry.through !== "service");
  if (!rest.length) return at;
  const own = kyberns(signIn, accountName, now, true);
  if (own) return `${at}, otherwise ${own}`;
  if (ended) return `${at}. Kybern’s sign-in has ended`;
  const without = rest.filter((entry) => !mayHave(entry));
  return without.length ? `${at}, not at ${listed(namesOf(without, services), "or")}` : at;
}

/** Nothing works somewhere without the person: no sign-in at all, or none for a service that is known to have none. */
export function needsSignIn(signIn: SandboxSignIn): boolean {
  if (signIn.status === "signed_in") return false;
  return !through(signIn, "service").length || through(signIn, "nobody").some((entry) => !mayHave(entry));
}

/** The GitHub login is kept out of sandboxes, and this service's sign-ins would bring one, so none of them is used. */
export const signInsHeldBack = (service: Pick<SandboxServiceInfo, "sign_ins_bring_others">, github: Pick<SandboxGithub, "setting"> | null): boolean =>
  !!service.sign_ins_bring_others && github?.setting === false;

/** Over the two answers of `preferLabels`. */
export const PREFER_TITLE = "Use the sign-in from";
/**
 * The two answers to whose sign-in an agent uses; `null` where the choice changes nothing: no service has one, or Kybern has
 * none to use instead.
 */
export function preferLabels(signIn: SandboxSignIn, services: readonly Named[], github: Pick<SandboxGithub, "setting"> | null): Record<"automatic" | "kybern", string> | null {
  if (signIn.status !== "signed_in" && signIn.prefer !== "kybern") return null;
  const usable = (signIn.services ?? []).filter((entry) => mayHave(entry) && !services.some((service) => service.id === entry.service && signInsHeldBack(service, github)));
  if (!usable.length) return null;
  return { automatic: `${listed(namesOf(usable, services), "or")}, then Kybern`, kybern: "Kybern only" };
}

/** What else comes into a sandbox with the sign-ins of a service that gives all or nothing; `null` where there is none to say it of. */
export function bringsOthersNote(services: readonly SandboxServiceInfo[], signIns: readonly SandboxSignIn[], github: Pick<SandboxGithub, "setting"> | null): string | null {
  const own = services.find((service) => service.connected && service.sign_ins_bring_others);
  if (!own) return null;
  const entries = signIns.filter((signIn) => signIn.prefer !== "kybern").flatMap((signIn) => (signIn.services ?? []).filter((entry) => entry.service === own.id));
  if (signInsHeldBack(own, github))
    return entries.some((entry) => entry.service_has) ? `${own.name}’s sign-ins also bring your GitHub login there, so they aren’t used while GitHub is off.` : null;
  return entries.some(mayHave) ? `With ${own.name}’s sign-ins, sandboxes also get the variables and GitHub login of your ${own.name} account.` : null;
}

/** The connected services that may have a sign-in Kybern can't see. */
export function mayBeSignedInAt(services: readonly Named[], signIns: readonly SandboxSignIn[]): string[] {
  return services
    .filter((service) => signIns.some((signIn) => signIn.prefer !== "kybern" && signIn.services?.some((entry) => entry.service === service.id && entry.service_has == null)))
    .map((service) => service.name);
}
