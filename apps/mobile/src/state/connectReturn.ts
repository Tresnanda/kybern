// The end of a sign-in with GitHub: the browser opens this app with a link (`/c/back`). Whether it belongs to a sign-in of
// this phone is the shared client's to say (`returned`); here is what the person is told about it. `app/back.tsx` shows it.
import { connectCode, type ConnectErrorCode } from "../../../../packages/kybern-client/src/connect/errors.ts";
import type { ConnectClient } from "../../../../packages/kybern-client/src/connect/connect.ts";
import { parseReturnLink } from "../../../../packages/kybern-client/src/connect/link.ts";

export type ReturnState =
  /** `ours`: this phone started it, so the page can say what is going on. */
  | { at: "looking"; ours: boolean }
  /** Nothing is left to say. `ours` as before, for as long as the page is still there. */
  | { at: "done"; ours: boolean }
  /** This phone's own sign-in, which ended before its link came. */
  | { at: "over" }
  | { at: "not_mine" }
  /** `again`: the same link can still work. */
  | { at: "failed"; error: unknown; again: boolean };

export interface ConnectReturnOptions {
  connect: () => Promise<Pick<ConnectClient, "returned" | "account">>;
  /** Which sign-ins this phone started and which links it answered. No secrets, and no whole link. */
  file: { read(): string | null | undefined | Promise<string | null | undefined>; write(text: string): void | Promise<void> };
  show: (state: ReturnState) => void;
}

interface Seen {
  id: string;
  ours?: true;
  answered?: true;
}
const KEPT = 12;
/** The end of a sign-in's id is the service's signature: enough to know it again, without the phone's name in it. */
const short = (login: string) => login.slice(-32);
const KEEPS_ON: readonly ConnectErrorCode[] = ["offline", "unavailable", "rate_limited"];

export function connectReturn({ connect, file, show }: ConnectReturnOptions) {
  let seen: Promise<Seen[]> | undefined;
  let current: { link: string; atStart: boolean; busy: boolean } | undefined;

  const read = () =>
    (seen ??= (async () => {
      try {
        const saved: unknown = JSON.parse((await file.read()) || "[]");
        return Array.isArray(saved) ? saved.filter((entry): entry is Seen => typeof entry?.id === "string") : [];
      } catch {
        return [];
      }
    })());
  const note = async (id: string, what: Omit<Seen, "id">) => {
    const entries = await read();
    const at = entries.findIndex((entry) => entry.id === id);
    const [entry] = at < 0 ? [{ id }] : entries.splice(at, 1);
    entries.push({ ...entry!, ...what });
    entries.splice(0, entries.length - KEPT);
    await file.write(JSON.stringify(entries));
  };

  async function look(): Promise<void> {
    const mine = current;
    if (!mine || mine.busy) return;
    mine.busy = true;
    // Another link that came meanwhile is the one to talk about.
    const say = (state: ReturnState) => void (mine === current && show(state));
    say({ at: "looking", ours: false });
    const id = short(parseReturnLink(mine.link)?.login ?? "");
    const known = (await read()).find((entry) => entry.id === id);
    const ours = !!known?.ours && !known.answered;
    if (ours) say({ at: "looking", ours });
    let next: ReturnState;
    let settled = true;
    try {
      const client = await connect();
      const answer = await client.returned(mine.link);
      if (answer === "signed_in") next = { at: "done", ours };
      // Android starts an app it ended with the link of the last time. That one had its answer.
      else if (known?.answered && mine.atStart) next = { at: "done", ours };
      else if (known?.ours) next = client.account ? { at: "done", ours } : { at: "over" };
      else next = { at: "not_mine" };
    } catch (error) {
      const code = connectCode(error);
      const again = KEEPS_ON.includes(code);
      // The service never made this code for this phone's sign-in, which goes on.
      const wrong = code === "bad_request";
      next = wrong ? { at: "not_mine" } : { at: "failed", error, again };
      settled = !again && !wrong;
    }
    if (id && settled) await note(id, { answered: true }).catch(() => {});
    mine.busy = false;
    say(next);
  }

  return {
    /** This phone started a sign-in, whose page is `url`. */
    started: (url: string) => note(short(/\/login\/([\w-]+)$/.exec(url)?.[1] ?? ""), { ours: true }).catch(() => {}),
    /** The system opened the app with `link`. `atStart`: it also started the app with it. */
    open(link: string, atStart: boolean): void {
      // The system may hand over the same one twice.
      if (current?.busy && current.link === link) return;
      current = { link, atStart, busy: false };
      show({ at: "looking", ours: false });
    },
    /**
     * Finish the sign-in, or try again after a lost connection. Called once the page is there: done before, it would slide
     * over the threads that the sign-in had already brought.
     */
    look: () => void look(),
  };
}
