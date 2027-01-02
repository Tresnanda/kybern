// The phone app's own updates on the track the person chose. Two things arrive: JavaScript updates over the air, which
// expo-updates downloads from the track's EAS channel, and on Android new app files, which the browser downloads (`appFile.ts`).
//
// The chosen track is kept by expo-updates alone, as the channel name it sends (`setUpdateRequestHeadersOverride`): it takes
// effect at once, survives restarts and a new APK, and decides at the next start which downloads may run. An update from the
// other track never starts again, also when it is newer; where the track has none for this build, the one inside the APK runs
// (`patches/expo-updates`). Everything the phone does here is in `useAppUpdates.ts`.
import type { ListCacheStorage } from "./listCache";
import { aheadOfStable, CHANNELS, NotPublished, newerFile, readAppFiles, trackOf, type AppFiles, type Track } from "./appFile.ts";

/** What of expo-updates is used. */
export interface OverTheAir {
  /** The channel this start followed: the choice kept from before, else the one the APK was built for. */
  channel: string | null;
  follow(channel: string): void;
  check(): Promise<{ isAvailable: boolean; isRollBackToEmbedded: boolean }>;
  fetch(): Promise<{ manifest?: { id?: string } }>;
}

export interface AppUpdates {
  /** Null where there is nothing to choose: a store or development build. */
  track: Track | null;
  files: AppFiles;
  /** The version code "Not now" was said to. */
  notNow: number;
  checking: boolean;
  checked: boolean;
  error?: unknown;
}

/** How long what the files said is good for. */
export const FILES_KEPT_MS = 4 * 3_600_000;

export function appUpdates(deps: {
  air: OverTheAir;
  disk: ListCacheStorage;
  /** The version code of the installed APK; null where files don't apply. */
  installed: number | null;
  get: (url: string) => Promise<string>;
  now: () => number;
}) {
  const { air, installed } = deps;
  const startedOn = trackOf(air.channel);
  let saved: { files?: AppFiles; notNow?: number; readAt?: number };
  try {
    saved = JSON.parse(deps.disk.read() ?? "{}");
  } catch {
    saved = {};
  }
  let readAt = saved.readAt ?? 0;
  let state: AppUpdates = { track: startedOn, files: saved.files ?? {}, notNow: saved.notNow ?? 0, checking: false, checked: false };
  const listeners = new Set<() => void>();
  const set = (change: Partial<AppUpdates>) => {
    state = { ...state, ...change };
    listeners.forEach((listener) => listener());
  };
  const save = () => deps.disk.write(JSON.stringify({ files: state.files, notNow: state.notNow, readAt }));

  /** Which track an update was downloaded for in this run; one that isn't here came with the start. */
  const fetchedFor = new Map<string, Track>();
  const key = (updateId: string | undefined) => updateId ?? "the one in the APK";

  async function readFiles(): Promise<unknown> {
    if (installed === null || !state.track) return undefined;
    const { files, error } = await readAppFiles(state.track, deps.get);
    // Without a connection the next opening asks again; any answer counts for the next hours.
    if (!error || error instanceof NotPublished) readAt = deps.now();
    set({ files: { ...state.files, ...files } });
    save();
    return error;
  }

  let latest = 0;
  async function downloadUpdate(run: number): Promise<unknown> {
    const { track } = state;
    try {
      const found = await air.check();
      // Another track was chosen meanwhile: its own check is on its way.
      if (run !== latest || !(found.isAvailable || found.isRollBackToEmbedded)) return undefined;
      const { manifest } = await air.fetch();
      if (track) fetchedFor.set(key(manifest?.id), track);
    } catch (error) {
      return error;
    }
  }

  async function check() {
    const run = ++latest;
    set({ checking: true, checked: false, error: undefined });
    const [update, file] = await Promise.all([downloadUpdate(run), readFiles()]);
    if (run !== latest) return;
    const error = update ?? file;
    set({ checking: false, checked: !error, error });
  }

  return {
    get: () => state,
    subscribe: (listener: () => void) => (listeners.add(listener), () => void listeners.delete(listener)),
    /** The app came to the front. */
    opened() {
      const age = deps.now() - readAt;
      if (age < 0 || age >= FILES_KEPT_MS) void readFiles();
    },
    /** Someone who got Dev with the APK stays on it when a Stable APK goes over it. Android can start the screens again in
     *  the same run, so it is the track of now that counts. */
    keepTrack() {
      if (state.track === "dev") air.follow(CHANNELS.dev);
    },
    check,
    choose(track: Track) {
      if (track === state.track) return Promise.resolve();
      air.follow(CHANNELS[track]);
      set({ track });
      return check();
    },
    notNow() {
      const file = state.track && installed !== null && newerFile(state.files, state.track, installed);
      if (!file) return;
      set({ notNow: file.versionCode });
      save();
    },
    /** The app file to offer. */
    newer: () => (state.track && installed !== null ? newerFile(state.files, state.track, installed) : null),
    ahead: () => !!state.track && installed !== null && aheadOfStable(state.files, state.track, installed),
    /** Whether the update expo-updates downloaded last is one a restart brings up on this track. */
    startsNext: (updateId: string | undefined) => (fetchedFor.get(key(updateId)) ?? startedOn) === state.track,
  };
}
