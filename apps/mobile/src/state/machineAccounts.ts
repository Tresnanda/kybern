// The agents' accounts of one machine (`providers.accounts.list` there), for pickers that choose an account a chat runs
// on: the model sheet reads the machine the thread or the new chat runs on, never the one Settings shows
// (`accounts.ts`), because instance ids are per machine. Read when a picker opens; an away machine keeps what it last
// answered this launch.
import { useEffect, useSyncExternalStore } from "react";
import type { AccountSummary, MachineId } from "../../../../packages/kybern-client/src/types";
import { machineHub } from "./runtime";
import type { ProviderMachine } from "./providerSource";

const lists = new Map<MachineId, AccountSummary[] | null>();
const loading = new Map<MachineId, Promise<void>>();
const listeners = new Set<() => void>();
let version = 0;
const changed = () => {
  version++;
  listeners.forEach((fn) => fn());
};
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

function load(machineId: MachineId): Promise<void> {
  const running = loading.get(machineId);
  if (running) return running;
  const request = machineHub()
    .clientFor(machineId)
    .call("providers.accounts.list", {})
    .then((result) => {
      lists.set(machineId, result.accounts);
      changed();
    })
    .catch(() => {
      // An away machine keeps what it answered; a daemon too old to list accounts has none.
      if (!lists.has(machineId)) {
        lists.set(machineId, null);
        changed();
      }
    })
    .finally(() => {
      if (loading.get(machineId) === request) loading.delete(machineId);
    });
  loading.set(machineId, request);
  return request;
}

/**
 * The accounts of the machine a provider list comes from (`useProviders`' argument: undefined is the computer the phone
 * is at). Null until it answers, or when it can't list accounts.
 */
export function useMachineAccounts(machine: ProviderMachine | undefined): AccountSummary[] | null {
  let machineId: MachineId | undefined;
  try {
    machineId = machine?.machineId ?? machineHub().primaryMachineId;
  } catch {
    machineId = undefined;
  }
  useSyncExternalStore(subscribe, () => version, () => version);
  useEffect(() => {
    if (machineId) void load(machineId);
  }, [machineId]);
  return machineId ? (lists.get(machineId) ?? null) : null;
}
