// Kybern Connect for the screens: who is signed in, and the steps to get there. The account and its channels are
// `phoneConnect()`; this adds the service's address and the scanned link.
import { useSyncExternalStore } from "react";
import { findService, type SavedService } from "../../../../packages/kybern-client/src/connect/address";
import type { SignIn } from "../../../../packages/kybern-client/src/connect/connect";
import { parseConnectLink } from "../../../../packages/kybern-client/src/connect/link";
import type { ConnectAccount } from "../../../../packages/kybern-client/src/connect/service";
import { fileStorage } from "./listCacheFile";
import { phoneConnect } from "./runtime";

const addressFile = fileStorage("kybern-connect-service.json");

async function serviceAddress(): Promise<string> {
  let saved: SavedService | undefined;
  try {
    saved = JSON.parse((await addressFile.read()) || "null") ?? undefined;
  } catch {
    saved = undefined;
  }
  return findService({ saved, save: (value) => void addressFile.write(JSON.stringify(value)), clock: Date });
}

/** Sign in with GitHub: open `url` in the browser, show `code`, and wait for `done`. */
export async function signInToConnect(): Promise<SignIn> {
  return phoneConnect().signIn(await serviceAddress());
}

/** What the camera read or the system opened. False when it is no Connect link; rejects when it can't be used. */
export async function openConnectLink(text: string): Promise<boolean> {
  const link = parseConnectLink(text);
  if (!link) return false;
  await phoneConnect().redeem(link);
  return true;
}

/** The service can move; a signed-in phone follows. Asked at most once a day. */
export async function followService(): Promise<void> {
  if (phoneConnect().account) await phoneConnect().moveTo(await serviceAddress());
}

const subscribe = (listener: () => void) => phoneConnect().onChange(listener);
export function useConnectAccount(): ConnectAccount | undefined {
  return useSyncExternalStore(subscribe, () => phoneConnect().account);
}
