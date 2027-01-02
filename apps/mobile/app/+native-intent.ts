// An address of Kybern Connect that the system opens in the app: a computer's code read by the phone's own camera
// (`https://connect.usekybern.dev/c#…`), or the browser at the end of a sign-in (`…/c/back?…`). Such a link holds
// secrets: it is kept for the page that uses it, and never becomes a part of the route.
import { CONNECT_ADDRESS, handConnectLink, handReturnLink } from "../src/state/connectAccount";

/** What each page of the service means here: takes the link, and gives the route. `app.json` names the same pages. */
const PAGES: Record<string, (link: string, initial: boolean) => string> = {
  "/c": (link) => {
    handConnectLink(link, "opened");
    return "/c";
  },
  "/c/back": (link, initial) => {
    handReturnLink(link, initial);
    return "/back";
  },
};

export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }): string {
  try {
    if (!path.startsWith(`${CONNECT_ADDRESS}/`)) return path;
    const page = path.slice(CONNECT_ADDRESS.length).split(/[?#]/, 1)[0]!;
    return Object.hasOwn(PAGES, page) ? PAGES[page]!(path, initial) : "/";
  } catch {
    return "/";
  }
}
