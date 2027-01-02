// Kybern Connect for the screens: who is signed in, and the two ways to get there, GitHub in the browser and a
// computer's code. The account and its channels are `phoneConnect()`; what the computers say is `connectStatus.ts`.
import { useSyncExternalStore } from "react";
import { AppState, Linking } from "react-native";
import { CONNECT_SERVICE } from "../../../../packages/kybern-client/src/connect/address";
import type { SignIn } from "../../../../packages/kybern-client/src/connect/connect";
import { parseConnectLink, type ConnectLink } from "../../../../packages/kybern-client/src/connect/link";
import type { Directory } from "../../../../packages/kybern-client/src/connect/service";
import type { MachineErrorCode } from "../../../../packages/kybern-client/src/machines";
import { connectReturn, type ReturnState } from "./connectReturn";
import { fileStorage } from "./listCacheFile";
import { connectStepProblem, type ConnectStep, type ProblemModel } from "./problems";
import { getState, machineHub, phoneConnect, subscribeApp } from "./runtime";

/** Another service for a build of one's own, as `KYBERN_CONNECT_URL` is for the daemon. */
export const CONNECT_ADDRESS = process.env.EXPO_PUBLIC_KYBERN_CONNECT_URL || CONNECT_SERVICE;
/** How long a link waits for the computer's answer. */
const ANSWER_MS = 8_000;

const store = <V>(initial: V) => {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next: V) {
      value = next;
      listeners.forEach((fn) => fn());
    },
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
  };
};

/** The saved machines and this phone's id are read: before that it would sign in under an id that isn't its own. */
function ready(): Promise<void> {
  if (getState().ready) return phoneConnect().load();
  return new Promise<void>((resolve) => {
    const off = subscribeApp(() => {
      if (!getState().ready) return;
      off();
      resolve();
    });
  }).then(() => phoneConnect().load());
}

export const connectProblemFor = (error: unknown, step: ConnectStep, machine?: string): ProblemModel =>
  connectStepProblem(error, step, { action: step === "account" ? "change your account" : "sign in", ...(machine ? { machine } : {}) });

// ---- GitHub, in the browser ----

export type SignInState =
  | { step: "idle" }
  | { step: "starting" }
  | { step: "browser"; url: string }
  | { step: "failed"; problem: ProblemModel };

const signIn = store<SignInState>({ step: "idle" });
let current: SignIn | undefined;
let run = 0;
export const useSignIn = () => useSyncExternalStore(signIn.subscribe, signIn.get);

export function openSignInPage() {
  const state = signIn.get();
  if (state.step === "browser") void Linking.openURL(state.url).catch(() => {});
}

/** Open the page in the browser, and wait until the person is done there. */
export async function startSignIn(): Promise<void> {
  const step = signIn.get().step;
  if (step === "starting" || step === "browser") return;
  const mine = ++run;
  const over = () => mine !== run;
  signIn.set({ step: "starting" });
  try {
    await ready();
    const started = await phoneConnect().signIn(CONNECT_ADDRESS);
    if (over()) return started.cancel();
    current = started;
    await back.started(started.url);
    if (over()) return;
    signIn.set({ step: "browser", url: started.url });
    openSignInPage();
    await started.done;
    if (!over()) signIn.set({ step: "idle" });
  } catch (error) {
    if (!over()) signIn.set({ step: "failed", problem: connectProblemFor(error, "sign_in") });
  } finally {
    if (!over()) current = undefined;
  }
}

/** Back to where the person was. Nothing changed. */
export function cancelSignIn() {
  run++;
  current?.cancel();
  current = undefined;
  signIn.set({ step: "idle" });
}

const returnedWith = store<ReturnState | undefined>(undefined);
const back = connectReturn({
  connect: () => ready().then(phoneConnect),
  file: fileStorage("kybern-connect-returns.json"),
  show: returnedWith.set,
});
/** Where the browser left this app to finish a sign-in. Only `app/back.tsx` tells the person about it. */
export const handReturnLink = back.open;
export const lookAtReturn = back.look;
/** Undefined when nothing came back: the page was opened by itself. */
export const useReturn = () => useSyncExternalStore(returnedWith.subscribe, returnedWith.get);

// ---- the link in a computer's code ----

/**
 * `scanned`: the person read the code in this app. `opened`: the system brought the link, and any web page can open one,
 * so the phone asks before it joins.
 */
export type LinkSource = "scanned" | "opened";
/** The link for `app/c.tsx`; null when what was opened can't be read. Never a route's param: it holds secrets. */
const handed = store<{ link: ConnectLink | null; source: LinkSource }>({ link: null, source: "opened" });
/** Keep a Connect link for `/c`. False when `text` is none. */
export function handConnectLink(text: string, source: LinkSource): boolean {
  const link = parseConnectLink(text);
  if (link || source === "opened") handed.set({ link, source });
  return !!link;
}
export const useHandedLink = () => useSyncExternalStore(handed.subscribe, handed.get);

/** What the computer says to this phone: right after a start it has not been asked yet. */
function answer(machineId: string): Promise<MachineErrorCode | undefined> {
  const set = machineHub().set;
  const known = () => {
    const connection = set.connection(machineId);
    return connection?.status === "offline" && !connection.error ? undefined : { code: connection?.error?.code };
  };
  return new Promise((resolve) => {
    const done = () => {
      off();
      clearTimeout(timer);
      resolve(known()?.code);
    };
    const off = set.onChange(() => void (known() && done()));
    const timer = setTimeout(done, ANSWER_MS);
    if (known()) done();
  });
}

/** What a link means for this phone. `elsewhere`: the computer is on another account than this phone. */
export async function linkMeaning(link: ConnectLink): Promise<"join" | "here" | "elsewhere"> {
  await ready();
  const connect = phoneConnect();
  const removed = () => connect.problem?.code === "removed";
  const listed = () => connect.serviceAddress === link.service && !!connect.directory?.machines.some((machine) => machine.id === link.machineId);
  // Removed from the account, this phone asks again like a new one.
  if (!connect.account || removed()) return "join";
  if (!listed())
    await connect.refresh().catch((error) => {
      if (!removed()) throw error;
    });
  if (removed()) return "join";
  if (!listed()) return "elsewhere";
  // Its secret lets in a phone that waits for someone to allow it.
  const waits = await answer(link.machineId);
  return waits === "waiting_for_approval" || waits === "approval_refused" ? "join" : "here";
}

/** Join through the link. An account this phone is still on stays: the client refuses a link of another one. */
export async function joinByLink(link: ConnectLink): Promise<void> {
  await ready();
  const connect = phoneConnect();
  // What is left of an account that removed this phone must not keep it from another one.
  if (connect.problem?.code === "removed" && !connect.directory?.machines.some((machine) => machine.id === link.machineId)) await connect.signOut();
  await connect.redeem(link);
  connect.retry();
}

// ---- the account ----

const onConnect = (listener: () => void) => phoneConnect().onChange(listener);
/** The account with its computers and devices, as last read. */
export function useConnectDirectory(): Directory | undefined {
  return useSyncExternalStore(onConnect, () => phoneConnect().directory);
}
/** Undefined until what was saved is read. */
export function useConnectKnown(): boolean {
  return useSyncExternalStore(onConnect, () => phoneConnect().machines() !== undefined);
}
/** This phone was taken off the account. */
export function useConnectRemoved(): boolean {
  return useSyncExternalStore(onConnect, () => phoneConnect().problem?.code === "removed");
}

/** While someone turns Kybern on at their computer: soon at first, then rarer, and not for ever. */
const LOOK_AGAIN_MS = [3_000, 3_000, 4_000, 5_000, 5_000, 8_000, 8_000, 12_000, 12_000, ...Array<number>(18).fill(30_000)];
/**
 * Read the account again until it has a computer. Nothing tells a phone without a computer that one appeared, so it asks,
 * only while the page that waits is on screen and the app in front.
 */
export function watchForComputer(): () => void {
  let round = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    round++;
    clearTimeout(timer);
  };
  const look = (tries: number) => {
    const mine = round;
    const wait = LOOK_AGAIN_MS[tries];
    if (wait === undefined) return;
    timer = setTimeout(() => {
      void phoneConnect().refresh().catch(() => {}).then(() => mine === round && look(tries + 1));
    }, wait);
  };
  const app = AppState.addEventListener("change", (state) => {
    stop();
    if (state !== "active") return;
    void phoneConnect().refresh().catch(() => {});
    look(0);
  });
  look(0);
  return () => {
    app.remove();
    stop();
  };
}
