// What the phone shows before there is a thread to show. Everything else is Home.
import type { ProblemModel } from "../../state/problems";

export interface FirstScreenInput {
  /** The saved machines and the saved account are read. */
  known: boolean;
  /** A computer is saved, or on the account. */
  hasComputer: boolean;
  signedIn: boolean;
  /** This phone was taken off the account. */
  removed: boolean;
  /** Some computer answers. */
  reachable: boolean;
  /** Something is there to read: threads or projects, if only as saved copies. */
  hasCopies: boolean;
  /** Why the computer doesn't let the phone in, when it is more than being away. */
  problem?: ProblemModel;
}
export type FirstScreen = "home" | "blank" | "welcome" | "no_computer" | "waiting" | "problem";

export function firstScreen(s: FirstScreenInput): FirstScreen {
  if (!s.known) return s.hasComputer ? "home" : "blank";
  if (!s.hasComputer) return s.signedIn && !s.removed ? "no_computer" : "welcome";
  if (s.reachable || !s.problem) return "home";
  if (s.problem.kind === "waiting_for_approval") return "waiting";
  // With threads to read, Home says it above them.
  return s.hasCopies ? "home" : "problem";
}
