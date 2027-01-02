// Each computer's `connect.status`, followed while it answers: who waits to be let in, who signed in, and the switch for
// new devices. The rules are in `connectStatusModel.ts`.
import { useSyncExternalStore } from "react";
import { CONNECT_CHANGED_NOTIFICATION, CONNECT_FEATURE, type ConnectKind, type ConnectStatus, type MachineId } from "../../../../packages/kybern-client/src/types";
import { connectNews, type ConnectNews, type JoinedEntry, type WaitingDevice } from "./connectStatusModel";
import { machineHub, phoneConnect } from "./runtime";

const LIVE = new Set(["online", "relaying", "needs-update"]);
const statuses = new Map<MachineId, ConnectStatus>();
/** Computers whose status was asked for since they came within reach. */
const read = new Set<MachineId>();
const followed = new Map<MachineId, () => void>();
const listeners = new Set<() => void>();
let news: ConnectNews = connectNews(statuses);
let started = false;

function publish() {
  news = connectNews(statuses, phoneConnect().deviceId);
  listeners.forEach((fn) => fn());
}

function ask(id: MachineId) {
  machineHub()
    .clientFor(id)
    .call("connect.status", {})
    .then(
      (status) => {
        statuses.set(id, status);
        publish();
      },
      () => read.delete(id),
    );
}

function follow() {
  const hub = machineHub();
  const connections = new Map(hub.set.connections().map((connection) => [connection.record.machineId, connection]));
  let changed = false;
  for (const [id, off] of followed)
    if (!connections.has(id)) {
      off();
      followed.delete(id);
      read.delete(id);
      changed = statuses.delete(id) || changed;
    }
  for (const [id, connection] of connections) {
    if (!LIVE.has(connection.status) || !connection.features.has(CONNECT_FEATURE)) {
      read.delete(id);
      // Nobody can be let in through a computer that doesn't answer. Back from the background it is only being dialed.
      if (!connection.connecting) changed = statuses.delete(id) || changed;
      continue;
    }
    if (read.has(id)) continue;
    read.add(id);
    const client = hub.clientFor(id);
    if (!followed.has(id)) {
      const offChanged = client.onNotification(CONNECT_CHANGED_NOTIFICATION, (status) => {
        statuses.set(id, status as ConnectStatus);
        publish();
      });
      // A connection that dropped and came back tells nobody what was said meanwhile.
      const offStatus = client.onStatus((status) => void (status === "open" && read.has(id) && ask(id)));
      followed.set(id, () => {
        offChanged();
        offStatus();
      });
    }
    ask(id);
  }
  if (changed) publish();
}

function subscribe(listener: () => void) {
  if (!started) {
    started = true;
    machineHub().set.onChange((event) => {
      if (event.type === "status" || event.type === "records") follow();
    });
    phoneConnect().onChange((change) => change.kind === "account" && publish());
    queueMicrotask(follow);
  }
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
export const useConnectNews = (): ConnectNews => useSyncExternalStore(subscribe, () => news);

/** One answer of any of them is enough; a computer that is gone by now must not turn it into a failure. */
async function atAll(machines: readonly MachineId[], work: (id: MachineId) => Promise<unknown>): Promise<void> {
  const results = await Promise.allSettled(machines.map(work));
  const failed = results.find((result) => result.status === "rejected");
  if (failed && !results.some((result) => result.status === "fulfilled")) throw (failed as PromiseRejectedResult).reason;
}

export const decideDevice = (device: WaitingDevice, allow: boolean) =>
  atAll(device.machines, async (id) => {
    const client = machineHub().clientFor(id);
    await client.call("connect.decide", { device_id: device.device_id, allow, code: device.code });
    // Whoever allowed it knows that it signed in.
    if (allow) await client.call("connect.set", { seen: [device.device_id] }).catch(() => {});
  });
export const markSeen = (entry: JoinedEntry) => atAll(entry.machines, (id) => machineHub().clientFor(id).call("connect.set", { seen: [entry.id] }));
/** Every computer has to take it: one that doesn't would let a new device in. */
export async function setRequireApproval(on: boolean): Promise<void> {
  await Promise.all(news.machines.map((id) => machineHub().clientFor(id).call("connect.set", { require_approval: on })));
}

/** Take a computer or device off the account: with this phone's own sign-in, or through a computer that is signed in. */
export async function removeFromAccount(kind: ConnectKind, id: string): Promise<void> {
  const connect = phoneConnect();
  if (connect.account) return connect.remove(kind, id);
  const through = news.machines.find((machine) => machine !== id);
  if (!through) throw new Error("No computer on the account answers");
  await machineHub().clientFor(through).call("connect.remove", { kind, id });
}
