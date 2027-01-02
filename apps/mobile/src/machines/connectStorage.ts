// What the phone keeps of Kybern Connect: its keys in the secure store, on this device only, and the account with its
// last directory in an ordinary file.
import type { ConnectStorage } from "../../../../packages/kybern-client/src/connect/connect";
import type { KeyValue } from "./storage";

export const CONNECT_KEYS = "kybern.ink.connect.keys";

export interface TextFile {
  read(): string | null | undefined | Promise<string | null | undefined>;
  write(text: string): void | Promise<void>;
}

export function connectStorage(kv: KeyValue, file: TextFile): ConnectStorage {
  return {
    readKeys: () => kv.get(CONNECT_KEYS),
    writeKeys: async (text) => {
      await kv.set(CONNECT_KEYS, text);
      // A key that did not survive being written must not be announced to the service.
      if ((await kv.get(CONNECT_KEYS)) !== text) throw new Error("The secure store did not keep this phone's keys");
    },
    readAccount: async () => (await file.read()) || null,
    writeAccount: async (text) => {
      await file.write(text ?? "");
    },
  };
}
