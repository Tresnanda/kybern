// This phone's end of `appUpdates.ts`: expo-updates, the app's folder, the network.
import * as Updates from "expo-updates";
import { useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";
import { versionCode } from "../../modules/kybern-app-build";
import { NotPublished } from "./appFile";
import { appUpdates } from "./appUpdates";
import { fileStorage } from "./listCacheFile";

const TIMEOUT_MS = 15_000;

async function text(url: string) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: abort.signal, headers: { "Cache-Control": "no-cache" } });
    if (!response.ok) throw new NotPublished(`${url} answered ${response.status}`);
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

const updates = appUpdates({
  air: {
    channel: Updates.isEnabled ? Updates.channel : null,
    follow: (channel) => Updates.setUpdateRequestHeadersOverride({ "expo-channel-name": channel }),
    check: () => Updates.checkForUpdateAsync(),
    fetch: () => Updates.fetchUpdateAsync(),
  },
  disk: fileStorage("kybern-app-updates.json"),
  installed: Platform.OS === "android" ? versionCode : null,
  get: text,
  now: Date.now,
});

export const { check: checkForUpdates, choose: chooseTrack, notNow: skipAppFile } = updates;

/** Once, when the app starts. */
export function startAppUpdates() {
  updates.keepTrack();
  updates.opened();
  const watching = AppState.addEventListener("change", (state) => {
    if (state === "active") updates.opened();
  });
  return () => watching.remove();
}

export function useAppUpdates() {
  const state = useSyncExternalStore(updates.subscribe, updates.get, updates.get);
  return { ...state, newer: updates.newer(), ahead: updates.ahead() };
}

/** An update is downloaded, and a restart brings it up. */
export function useRestartReady() {
  const { isUpdatePending, downloadedUpdate } = Updates.useUpdates();
  useAppUpdates();
  return isUpdatePending && updates.startsNext(downloadedUpdate?.updateId);
}
