// Which version of the Android app a phone can get: each update track has a `kybern.json` beside its APK on GitHub, written by
// `scripts/app-file.mjs`. Pure; `appUpdates.ts` reads the files and keeps what they said.

export type Track = "stable" | "dev";

/** The EAS channel behind a track. Every install from before there were tracks follows `preview`, so Stable keeps that name. */
export const CHANNELS = { stable: "preview", dev: "dev" } as const satisfies Record<Track, string>;
/** Null for a build that follows neither: a store build, a development build, Expo Go. */
export const trackOf = (channel: string | null): Track | null => (channel === CHANNELS.dev ? "dev" : channel === CHANNELS.stable ? "stable" : null);

export const RELEASES = "https://github.com/Tresnanda/kybern/releases/download/";
export const FILES = { stable: `${RELEASES}mobile-android/kybern.json`, dev: `${RELEASES}mobile-android-dev/kybern.json` } as const;

export interface AppFile {
  version: string;
  versionCode: number;
  url: string;
}
/** What each track offered when it was last read. */
export type AppFiles = Partial<Record<Track, AppFile>>;

/** Two plain path segments below `RELEASES`: nothing that leads out of it again. */
const isReleased = (url: string) => url.startsWith(RELEASES) && /^\w[\w.-]*\/\w[\w.-]*$/.test(url.slice(RELEASES.length));

/** The answer wasn't a file this app can use: nothing published yet, or not ours. Another connection won't change that. */
export class NotPublished extends Error {}

export function parseAppFile(text: string): AppFile | null {
  try {
    const { version, version_code: versionCode, url } = JSON.parse(text) as Record<string, unknown>;
    return typeof version === "string" && typeof versionCode === "number" && Number.isSafeInteger(versionCode) && typeof url === "string" && isReleased(url) ? { version, versionCode, url } : null;
  } catch {
    return null;
  }
}

/** Dev also gets what Stable has. */
const followed = (track: Track): Track[] => (track === "dev" ? ["dev", "stable"] : ["stable"]);

/** The newest file `track` offers that Android would install over `installed`. */
export function newerFile(files: AppFiles, track: Track, installed: number): AppFile | null {
  return followed(track).reduce<AppFile | null>((best, name) => {
    const file = files[name];
    return file && file.versionCode > (best?.versionCode ?? installed) ? file : best;
  }, null);
}

/** The phone left Dev with a build Stable has yet to pass. */
export const aheadOfStable = (files: AppFiles, track: Track, installed: number) => track === "stable" && !!files.stable && files.stable.versionCode < installed;

/** Reads what `track` follows: the files that answered, and why one didn't. `get` resolves to the text at an address. */
export async function readAppFiles(track: Track, get: (url: string) => Promise<string>): Promise<{ files: AppFiles; error?: unknown }> {
  const files: AppFiles = {};
  let error: unknown;
  await Promise.all(
    followed(track).map(async (name) => {
      try {
        const file = parseAppFile(await get(FILES[name]));
        if (!file) throw new NotPublished(`${FILES[name]} names no version of Kybern`);
        files[name] = file;
      } catch (caught) {
        error ??= caught;
      }
    }),
  );
  return { files, error };
}
