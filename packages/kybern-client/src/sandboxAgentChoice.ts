// Which agent, account and model a thread gets when it runs in a sandbox, for every surface that offers the choice (the
// desktop's model picker, its chip and the phone's sheet). In a sandbox only the agents of `sandbox.sign_ins.list` run, each
// with one sign-in for every sandbox, so the home computer's accounts and installs don't count. Pure: both apps test it.
import { findModel } from "./models.ts";
import { sandboxServiceName } from "./sandboxes.ts";
import { oneGrokBuild } from "./grokBuild.ts";
import { PROVIDER_DISPLAY_NAME, type PermissionMode, type ProjectId, type ProviderKind, type ProviderModel, type ProviderStatus, type SandboxServiceInfo, type SandboxSettings, type SandboxSignIn, type SandboxSignInFrom, type Thread } from "./types.ts";

/** The account a sandbox thread is sent with: there is no other there. */
export const SANDBOX_INSTANCE = "default";

const ALL_MODES: PermissionMode[] = ["supervised", "accept-edits", "auto", "full-access"];

/**
 * What stops `agent` from running in a sandbox now: this version can't, or nobody signed in to it, neither in Kybern nor at
 * the service. What only the daemon can decide stops nothing: a service that can't say what it has (`service_has` absent), and
 * one that has a sign-in which the GitHub switch keeps out, since a project can have its own switch.
 */
export function agentBlocker(agent: ProviderKind | undefined, signIns: readonly SandboxSignIn[], service?: string): "unsupported" | "signed_out" | null {
  if (!agent || !signIns.length) return null;
  const entry = signIns.find((item) => item.agent === agent);
  if (!entry) return "unsupported";
  if (entry.status === "signed_in") return null;
  const there = entry.services?.find((item) => item.service === service);
  return there && (there.through !== "nobody" || (there.service_has !== false && entry.prefer !== "kybern")) ? null : "signed_out";
}

/** The agents that can run in a sandbox, in the daemon's order. */
export const sandboxAgentKinds = (signIns: readonly SandboxSignIn[]): ProviderKind[] => signIns.map((entry) => entry.agent);

/** The agents of the list that wait for a sign-in at `service`: choosing one asks for it when the message is sent. */
export const sandboxSignInsMissing = (signIns: readonly SandboxSignIn[], service?: string): ProviderKind[] =>
  signIns.filter((entry) => agentBlocker(entry.agent, signIns, service) === "signed_out").map((entry) => entry.agent);

/**
 * An agent's models in a sandbox: the last list a sandbox reported, else the home computer's for its default account, else
 * none (the picker then offers only "Agent default"). The sandbox's `default_model` marks its default.
 */
export function sandboxCatalog(signIn: Pick<SandboxSignIn, "models" | "default_model"> | undefined, home: Pick<ProviderStatus, "models"> | undefined): ProviderModel[] {
  const own = signIn?.models;
  if (!own) return home?.models ?? [];
  const mark = signIn.default_model;
  return mark ? own.map((model) => ({ ...model, is_default: model.id === mark })) : own;
}

/**
 * The agents a sandbox thread can choose, as provider statuses: one per agent of the list, each available and with its
 * sandbox models, whatever the home computer has installed. What the home computer knows of an agent (its name, modes, efforts)
 * stays where it has it.
 */
export function sandboxProviders(signIns: readonly SandboxSignIn[], home: readonly ProviderStatus[], name: (kind: ProviderKind) => string = (kind) => PROVIDER_DISPLAY_NAME[kind] ?? kind): ProviderStatus[] {
  return signIns.map((signIn) => {
    const own = home.find((status) => status.kind === signIn.agent);
    const modes = own?.supported_permission_modes?.length ? own.supported_permission_modes : signIn.agent === "antigravity" ? [] : ALL_MODES;
    return {
      kind: signIn.agent,
      display_name: own?.display_name || name(signIn.agent),
      supports_fork: own?.supports_fork ?? false,
      supports_model_switch: own?.supports_model_switch ?? true,
      ...(own?.supports_effort_switch !== undefined ? { supports_effort_switch: own.supports_effort_switch } : {}),
      ...(own?.supported_efforts ? { supported_efforts: own.supported_efforts } : {}),
      available: true,
      supported_permission_modes: modes,
      models: sandboxCatalog(signIn, own),
      instances: [SANDBOX_INSTANCE],
    };
  });
}

/**
 * The agent a thread that starts in a sandbox gets: the one chosen for sandboxes while it can run there, else the computer's
 * own while it can, else the first that is signed in at `service`, else the first. `null` while the list isn't known.
 */
export function sandboxAgent({ chosen, computer, signIns, service }: {
  /** The agent last chosen for a sandbox. */
  chosen?: ProviderKind | null | undefined;
  /** The agent the computer would use. */
  computer?: ProviderKind | null | undefined;
  signIns: readonly SandboxSignIn[];
  service?: string | undefined;
}): ProviderKind | null {
  const can = (kind: ProviderKind | null | undefined): kind is ProviderKind => !!kind && signIns.some((entry) => entry.agent === kind);
  if (can(chosen)) return chosen;
  if (can(computer)) return computer;
  return (signIns.find((entry) => !agentBlocker(entry.agent, signIns, service)) ?? signIns[0])?.agent ?? null;
}

/**
 * What a sandbox remembers when an agent is chosen for the computer: the same agent, while it can run in a sandbox, so the
 * agent on screen stays when the target changes. `undefined` keeps the sandbox's own choice.
 */
export const sandboxAgentAfterComputerPick = (kind: ProviderKind, signIns: readonly SandboxSignIn[]): ProviderKind | undefined =>
  signIns.some((entry) => entry.agent === kind) ? kind : undefined;

export interface ModelChoice { model?: string | undefined; effort?: string | undefined }

/**
 * The model and effort a sandbox thread gets for one agent. One chosen in the sandbox's own list stands. One carried over from
 * the computer stands only while that list has it; otherwise the agent's default there. An effort the model lacks is dropped.
 */
export function sandboxModelChoice({ sandbox, computer, catalog }: {
  sandbox?: ModelChoice | undefined;
  computer?: ModelChoice | undefined;
  catalog: readonly ProviderModel[];
}): ModelChoice {
  if (sandbox) return sandbox;
  if (!computer?.model) return {};
  const model = findModel(catalog, computer.model);
  if (!model) return {};
  const efforts = model.efforts ?? [];
  return { model: computer.model, ...(computer.effort && (!efforts.length || efforts.includes(computer.effort)) ? { effort: computer.effort } : {}) };
}

// ---- one of two sign-ins, for one new sandbox ----

/** One row of an agent that has two sign-ins, or the sign-in chosen for a thread. */
export interface SandboxSignInRow {
  from: SandboxSignInFrom;
  selected: boolean;
  /** The service whose sign-in it is. Absent: Kybern's. */
  service?: string;
  /** "instabox" or "Kybern". */
  name: string;
}
export type SandboxSignInRows = Partial<Record<ProviderKind, SandboxSignInRow[]>>;

const rowOf = (from: SandboxSignInFrom, service: string, selected: boolean): SandboxSignInRow =>
  from === "service" ? { from, selected, service, name: sandboxServiceName(service) } : { from, selected, name: "Kybern" };

/**
 * The agents a new sandbox at `service` can sign in either way, with the row it would use now: the one chosen for this
 * thread, else what the settings say. An agent with one sign-in isn't in it, nor one the service only might have.
 */
export function sandboxSignInRows({ signIns, service, settings, projectId, chosen }: {
  signIns: readonly SandboxSignIn[];
  service: Pick<SandboxServiceInfo, "id" | "sign_ins_bring_others">;
  /** Of the machine that starts the sandbox. */
  settings: Pick<SandboxSettings, "github" | "github_projects"> | null | undefined;
  projectId: ProjectId | null | undefined;
  chosen?: Partial<Record<ProviderKind, SandboxSignInFrom>> | undefined;
}): SandboxSignInRows {
  const github = (projectId ? settings?.github_projects?.[projectId] : undefined) ?? settings?.github;
  if (service.sign_ins_bring_others && github === false) return {};
  const both = signIns.filter((entry) => entry.status === "signed_in" && entry.services?.some((there) => there.service === service.id && there.service_has === true));
  return Object.fromEntries(both.map((entry) => {
    const from = chosen?.[entry.agent] ?? (entry.prefer === "kybern" ? "kybern" : "service");
    return [entry.agent, [rowOf("service", service.id, from === "service"), rowOf("kybern", service.id, from === "kybern")]];
  }));
}

/** The sign-in that was chosen for a thread's sandbox, which it keeps; none when nobody chose. */
export function threadSignInRows(thread: Pick<Thread, "provider" | "sandbox"> | null | undefined): SandboxSignInRows {
  const { sign_in: from, service } = thread?.sandbox ?? {};
  return from && service ? { [thread!.provider.kind]: [rowOf(from, service, true)] } : {};
}

/** The sign-ins with the models each agent has through the row it uses. A list that only the other one reported is not its. */
export function signInsWithModels(signIns: readonly SandboxSignIn[], rows: SandboxSignInRows): SandboxSignIn[] {
  return signIns.map((entry) => {
    const row = rows[entry.agent]?.find((item) => item.selected);
    if (!row || !entry.models_by?.length) return entry;
    const { models: _last, default_model: _default, ...rest } = entry;
    const own = modelsWith(entry, row);
    return own ? { ...rest, models: own.models, ...(own.default_model ? { default_model: own.default_model } : {}) } : rest;
  });
}
const modelsWith = (entry: SandboxSignIn, row: Pick<SandboxSignInRow, "service">) => entry.models_by?.find((list) => (list.service ?? undefined) === row.service);

/** Whether `model` can stay chosen with another of the agent's sign-ins: only a list that lacks it says no. */
export function modelStays(entry: SandboxSignIn | undefined, row: SandboxSignInRow | undefined, model: string | undefined): boolean {
  const list = entry && row ? modelsWith(entry, row)?.models : undefined;
  return !model || !list || !!findModel(list, model);
}

/** The agent CLIs a thread's terminal offers to open: this computer's installs, which a sandbox doesn't have. */
export const terminalAgentClis = <T extends Pick<ProviderStatus, "kind" | "available" | "binary_path">>(providers: readonly T[], sandbox: boolean): T[] =>
  sandbox ? [] : oneGrokBuild(providers.filter((status) => status.available && !!status.binary_path));
