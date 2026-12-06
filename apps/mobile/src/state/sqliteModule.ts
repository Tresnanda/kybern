// expo-sqlite, loaded with the app's main bundle. An `import()` here was a separate chunk: Expo Go's development
// server bundles those lazily, so the first transcript read waited for Metro over the network. A build without
// the native module (an old development app) only loses the disk caches.
import type * as SQLite from "expo-sqlite";

declare const require: (id: string) => unknown;
let loaded: typeof SQLite | null | undefined;

export function sqliteModule(): typeof SQLite | undefined {
  if (loaded === undefined) {
    try {
      loaded = require("expo-sqlite") as typeof SQLite;
    } catch {
      loaded = null;
    }
  }
  return loaded ?? undefined;
}
