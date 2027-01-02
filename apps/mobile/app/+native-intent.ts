// A computer's code read by the phone's own camera opens the app with `https://connect.usekybern.dev/c#…`. What is behind
// `#` is secret: it is kept here for the page, and never becomes a part of the route.
import { CONNECT_PAGE, handConnectLink } from "../src/state/connectAccount";

export function redirectSystemPath({ path }: { path: string; initial: boolean }): string {
  try {
    if (!path.startsWith(CONNECT_PAGE)) return path;
    handConnectLink(path, "opened");
    return "/c";
  } catch {
    return "/";
  }
}
