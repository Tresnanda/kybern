// The computer the phone is at, when it is on the phone's Kybern Connect account: the machine set dials it, because the
// way to it changes between a direct address and Connect. `runtime.ts` keeps working through one client that looks like
// the one it opens itself; closing it drops what was registered on it and leaves the connection to the set.
import { KybernClient, type ConnectionStatus, type DaemonPage, type DaemonRequest, type EventHandler, type PageOptions, type ReplayState, type SnapshotHandler, type Subscription } from "../../../../packages/kybern-client/src/client";
import type { MachineSet } from "../../../../packages/kybern-client/src/machines";
import type { EventsSubscribeParams, MachineId, MethodName, ParamsOf, ResultOf } from "../../../../packages/kybern-client/src/types";

type StatusHandler = (status: ConnectionStatus, detail?: string) => void;

export class SetPrimary extends KybernClient {
  private readonly set: MachineSet;
  private readonly machineId: MachineId;
  private readonly machine: KybernClient;
  private readonly handlers = new Set<StatusHandler>();
  private readonly registered = new Set<() => void>();
  private shown: { status: ConnectionStatus; detail?: string } = { status: "idle" };
  private opened = false;
  private ended = false;

  constructor(set: MachineSet, machineId: MachineId) {
    super({ url: "", token: "", environmentId: machineId });
    this.set = set;
    this.machineId = machineId;
    this.machine = set.handleFor(machineId);
  }

  override get status(): ConnectionStatus {
    return this.shown.status;
  }
  override get info() {
    return this.machine.info;
  }
  /** Only a person can help: no machine gives this phone a token any more. */
  override get failure() {
    return this.set.connection(this.machineId)?.status === "unpaired" ? ("auth" as const) : undefined;
  }

  override connect(): void {
    if (this.ended || this.shown.status !== "idle") return;
    this.keep(this.machine.onStatus((status) => this.read(status === "open")));
    this.keep(this.set.onChange((event) => {
      if (event.type === "status" && (!event.machineId || event.machineId === this.machineId)) this.read(false);
    }));
    this.read(this.machine.status === "open");
  }
  override close(): void {
    if (this.ended) return;
    this.ended = true;
    for (const off of this.registered) off();
    this.registered.clear();
    this.show("closed");
    this.handlers.clear();
  }

  override onStatus(handler: StatusHandler) {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }
  override onNotification(method: string, handler: (params: unknown) => void) {
    return this.keep(this.machine.onNotification(method, handler));
  }
  override subscribeEvents(
    params: EventsSubscribeParams,
    handler: EventHandler,
    onSubscribed?: (headSeq: number, replay: ReplayState) => void,
    onReady?: (headSeq: number, resumed: boolean) => void,
    onSnapshot?: SnapshotHandler,
  ): Subscription {
    const subscription = this.machine.subscribeEvents(params, handler, onSubscribed, onReady, onSnapshot);
    const unsubscribe = this.keep(() => subscription.unsubscribe());
    return {
      unsubscribe,
      get lastSeq() {
        return subscription.lastSeq;
      },
    };
  }

  override call<M extends MethodName>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>> {
    return this.machine.call(method, params);
  }
  override callRaw(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    return this.machine.callRaw(method, params, timeoutMs);
  }
  override fetch(path: string, init?: RequestInit): Promise<Response> {
    return this.machine.fetch(path, init);
  }
  override request(path: string): DaemonRequest {
    return this.machine.request(path);
  }
  override openPage(path: string, options?: PageOptions): Promise<DaemonPage> {
    return this.machine.openPage(path, options);
  }
  override clearSkillsCache(): void {
    this.machine.clearSkillsCache();
  }
  override checkConnection(options?: { resume?: boolean }): Promise<void> {
    return this.machine.checkConnection(options);
  }

  private keep(off: () => void): () => void {
    const once = () => {
      if (this.registered.delete(once)) off();
    };
    this.registered.add(once);
    return once;
  }

  /** `fresh`: a connection just opened, possibly in place of another: what lives on one connection starts again. */
  private read(fresh: boolean) {
    if (this.ended) return;
    if (this.machine.status === "open") {
      this.opened = true;
      if (fresh || this.shown.status !== "open") this.show("open");
      return;
    }
    const connection = this.set.connection(this.machineId);
    if (connection?.status === "unpaired") this.show("failed", connection.error?.message);
    // The set never gives up, so nothing here reads as closed.
    else this.show(this.opened ? "reconnecting" : "connecting", connection?.error?.message);
  }
  private show(status: ConnectionStatus, detail?: string) {
    if (status !== "open" && this.shown.status === status && this.shown.detail === detail) return;
    this.shown = detail === undefined ? { status } : { status, detail };
    for (const handler of [...this.handlers]) handler(status, detail);
  }
}
