// State modules register their runtime hooks when first imported. A screen may
// import one after the computer connected, so it adopts the live client then:
// the machine the phone is at (the paired computer, or the member serving as home while it is away).
import type { KybernClient } from "./protocol";
import { currentAttachment } from "./runtime";

export function attachLate(
  attach: (client: KybernClient, isCurrent: () => boolean) => void,
  ready: () => void,
) {
  const current = currentAttachment();
  if (!current) return;
  attach(current.client, current.isCurrent);
  if (current.open) ready();
}
