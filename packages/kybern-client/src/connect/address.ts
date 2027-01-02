// Where the service is. The website's `connect.json` names it, so it can move without an app update; asked at most once a
// day, and the last answer stands while the file can't be read.
import type { Clock } from "../machines.ts";
import { ConnectError } from "./errors.ts";
import { serviceBase } from "./link.ts";

export const SERVICE_FILE = "https://kybern.treshnanda.tech/connect.json";
const DAY_MS = 24 * 60 * 60_000;

export interface SavedService {
  service: string;
  /** When the file was last asked, in ms. */
  at: number;
}

export async function findService(options: {
  saved: SavedService | undefined;
  save(value: SavedService): void | Promise<void>;
  clock: Pick<Clock, "now">;
  fetch?: typeof fetch;
  /** The address built into the app, once there is one. */
  builtIn?: string;
}): Promise<string> {
  const { saved, clock } = options;
  const now = clock.now();
  if (saved && now - saved.at < DAY_MS && now >= saved.at) return saved.service;
  let service: string | undefined;
  try {
    const response = await (options.fetch ?? fetch)(SERVICE_FILE, { headers: { accept: "application/json" }, redirect: "error" });
    service = response.ok ? serviceBase(((await response.json()) as { service?: unknown } | null)?.service) : undefined;
  } catch {
    // Offline, or the website is down: what was known goes on.
  }
  const found = service ?? saved?.service ?? serviceBase(options.builtIn);
  if (!found) throw new ConnectError("offline", "The address of Kybern Connect could not be read");
  await options.save({ service: found, at: now });
  return found;
}
