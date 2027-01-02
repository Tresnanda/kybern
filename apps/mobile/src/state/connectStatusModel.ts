// What the computers say about Kybern Connect, as one: each speaks for itself, and the same device can wait at several.
import type { ConnectJoined, ConnectStatus, ConnectWaiting, MachineId, Problem } from "../../../../packages/kybern-client/src/types";

/** A device that waits, and the computers it waits at. */
export interface WaitingDevice extends ConnectWaiting {
  machines: MachineId[];
}
export interface JoinedEntry extends ConnectJoined {
  machines: MachineId[];
}
export interface ConnectNews {
  waiting: WaitingDevice[];
  joined: JoinedEntry[];
  /** New devices wait until someone allows them. Undefined while no computer on the account answers. */
  requireApproval?: boolean;
  /** The computers that are signed in and answer. */
  machines: MachineId[];
  /** What keeps a computer from being reachable this way. */
  problem?: { machineId: MachineId; problem: Problem };
}

const SIGNED_IN = new Set<ConnectStatus["state"]>(["connecting", "online", "stopped"]);

/** `me`: this phone's id on the account; it is no news to itself. */
export function connectNews(statuses: ReadonlyMap<MachineId, ConnectStatus>, me?: string): ConnectNews {
  const waiting = new Map<string, WaitingDevice>();
  const joined = new Map<string, JoinedEntry>();
  const machines: MachineId[] = [];
  let problem: ConnectNews["problem"];
  for (const [machineId, status] of statuses) {
    if (SIGNED_IN.has(status.state)) machines.push(machineId);
    if (status.problem) problem ??= { machineId, problem: status.problem };
    for (const device of status.waiting ?? []) {
      if (device.device_id === me) continue;
      // Computers outside one network each ask for themselves, with a code of their own.
      const key = `${device.device_id} ${device.code}`;
      const known = waiting.get(key);
      if (known) known.machines.push(machineId);
      else waiting.set(key, { ...device, machines: [machineId] });
    }
    for (const entry of status.joined ?? []) {
      if (entry.id === me) continue;
      const known = joined.get(entry.id);
      if (known) known.machines.push(machineId);
      else joined.set(entry.id, { ...entry, machines: [machineId] });
    }
  }
  // One card at a time for a device: first whether it may in.
  for (const device of waiting.values()) joined.delete(device.device_id);
  return {
    waiting: [...waiting.values()].sort((a, b) => a.asked_at.localeCompare(b.asked_at)),
    joined: [...joined.values()].sort((a, b) => a.at.localeCompare(b.at)),
    machines,
    // Off on one of them means that one lets a new device in.
    ...(machines.length ? { requireApproval: machines.every((id) => statuses.get(id)!.require_approval) } : {}),
    ...(problem ? { problem } : {}),
  };
}
