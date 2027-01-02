// Kybern Connect for the screens: who is signed in, and the steps to get there. The account and its channels are
// `phoneConnect()`; this adds the scanned link.
import { useSyncExternalStore } from "react";
import { CONNECT_SERVICE } from "../../../../packages/kybern-client/src/connect/address";
import type { SignIn } from "../../../../packages/kybern-client/src/connect/connect";
import { parseConnectLink } from "../../../../packages/kybern-client/src/connect/link";
import type { ConnectAccount } from "../../../../packages/kybern-client/src/connect/service";
import { phoneConnect } from "./runtime";

/** Sign in with GitHub: open `url` in the browser, show `code`, and wait for `done`. */
export async function signInToConnect(): Promise<SignIn> {
  return phoneConnect().signIn(CONNECT_SERVICE);
}

/** What the camera read or the system opened. False when it is no Connect link; rejects when it can't be used. */
export async function openConnectLink(text: string): Promise<boolean> {
  const link = parseConnectLink(text);
  if (!link) return false;
  await phoneConnect().redeem(link);
  return true;
}

const subscribe = (listener: () => void) => phoneConnect().onChange(listener);
export function useConnectAccount(): ConnectAccount | undefined {
  return useSyncExternalStore(subscribe, () => phoneConnect().account);
}
