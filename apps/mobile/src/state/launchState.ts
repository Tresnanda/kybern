// What a "Delegated …" row says about the agent its call started. Pure: `launchResults.ts` fetches, the rows draw.
import { delegationState, launchState, type ChildPhase } from "../../../../packages/kybern-client/src/delegations.ts";
import { parseDelegateResult, type DelegateResult } from "../../../../packages/kybern-client/src/orchestrationTools.ts";
import type { JsonValue, RemoteChild, Thread } from "../../../../packages/kybern-client/src/types.ts";

export interface LaunchCall {
  complete: boolean;
  isError: boolean;
  output?: JsonValue | null;
}
export interface Launch {
  result: DelegateResult | null;
  child: Thread | undefined;
  state: { phase: ChildPhase; word: string };
}

/**
 * The child comes from `children` (the threads this one started; the main list leaves them out): by thread id, or by task
 * for a child on another machine whose call returned before that machine named it. `fetched` is the result of a call
 * whose output arrived omitted. Without a child or a record, the status the call returned is the best there is.
 */
export function launchOf(
  call: LaunchCall,
  children: readonly Thread[],
  records: ReadonlyMap<string, RemoteChild>,
  fetched?: JsonValue | null,
): Launch {
  const result = parseDelegateResult(call.output) ?? parseDelegateResult(fetched);
  const child = result
    ? children.find((thread) => (result.threadId ? thread.id === result.threadId : thread.delegation?.task_id === result.taskId))
    : undefined;
  const record = result ? records.get(result.taskId) : undefined;
  const state = result?.status && !child && !record ? delegationState(result.status) : launchState(child, call, record);
  return { result, child, state };
}
