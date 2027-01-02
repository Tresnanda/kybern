// Why a machine doesn't answer over Kybern Connect, when it is more than being away: it waits for approval, a day's limit
// is reached, its key changed, or this phone was taken off the account.
import { useSyncExternalStore } from "react";
import type { MachineError } from "../../../../packages/kybern-client/src/machines";
import type { MachineId } from "../../../../packages/kybern-client/src/types";
import { isConnectUrl } from "../../../../packages/kybern-client/src/connect/route";
import { machineConnectProblem, type ProblemModel } from "./problems";
import { machineHub } from "./runtime";

export interface ConnectBlock {
  machineId: MachineId;
  name: string;
  /** What both screens show while this phone waits to be let in. */
  code?: string;
  problem: ProblemModel;
}

/** One object for one failure, so a screen that reads it renders again only when it changes. */
const blocks = new WeakMap<MachineError, ConnectBlock | null>();
function blockOf(machineId: MachineId): ConnectBlock | undefined {
  const set = machineHub().set;
  const connection = set.connection(machineId);
  const error = connection?.status === "offline" ? connection.error : undefined;
  if (!error) return undefined;
  let block = blocks.get(error);
  if (block === undefined) {
    const name = set.displayName(machineId);
    const problem = machineConnectProblem(error, name);
    block = problem ? { machineId, name, problem, ...(error.approvalCode ? { code: error.approvalCode } : {}) } : null;
    blocks.set(error, block);
  }
  return block ?? undefined;
}

const subscribe = (fn: () => void) => machineHub().set.onChange(fn);
export const useConnectBlock = (machineId: MachineId | undefined): ConnectBlock | undefined =>
  useSyncExternalStore(subscribe, () => (machineId ? blockOf(machineId) : undefined));

/** The first machine that doesn't let this phone in, the one it is at before the others. */
export const useAnyConnectBlock = (first: MachineId | null): ConnectBlock | undefined =>
  useSyncExternalStore(subscribe, () => {
    const own = first ? blockOf(first) : undefined;
    if (own) return own;
    for (const { record } of machineHub().set.connections()) {
      const block = blockOf(record.machineId);
      if (block) return block;
    }
    return undefined;
  });

/** Its live route is Kybern Connect: what needs an address of the machine can't work. */
export const useOverConnect = (machineId: MachineId | undefined): boolean =>
  useSyncExternalStore(subscribe, () => {
    const hub = machineHub();
    const id = machineId ?? hub.homeMachineId;
    return !!id && isConnectUrl(hub.set.connection(id)?.route?.url ?? "");
  });
