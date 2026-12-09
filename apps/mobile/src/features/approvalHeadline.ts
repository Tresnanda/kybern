// The headline of an approval card, worded as the question it asks ("Run a command?", "Edit 3 files?"). The card is
// `Approvals.tsx`.
import type { ToolActivityKind } from "../../../../packages/kybern-client/src/toolActivity";

const files = (verb: string, count: number) => (count > 1 ? `${verb} ${count} files?` : `${verb} a file?`);

/** What the agent asks to do, as a question. `files` is how many files the call names (0 when it names none). */
export function approvalQuestion(input: { kind: ToolActivityKind; files: number; connector?: { name: string; app?: string | null } | null }): string {
  const { kind, connector } = input;
  if (connector) return `Let ${connector.name} use ${connector.app ?? "an app on your computer"}?`;
  switch (kind) {
    case "command":
      return "Run a command?";
    case "edit":
      return files("Edit", input.files);
    case "write":
      return files("Create", input.files);
    case "read":
      return files("Read", input.files);
    case "search":
    case "list":
      return "Search your files?";
    case "fetch":
      return "Open a web page?";
    case "delegate":
      return "Start another agent?";
    default:
      return "Allow this action?";
  }
}
