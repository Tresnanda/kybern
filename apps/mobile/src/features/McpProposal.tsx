// An agent's `kybern_mcp_propose` proposal on the phone, built like the schedule card: a tile, "Add Sentry" with the catalog's
// one line, the agent's reason, then exactly what would be added (the address or the command line) and Dismiss / Approve. The
// same answer as the desktop (`packages/kybern-client/src/mcpProposals.ts`). A service that takes a pasted token (GitHub) is
// approved on the computer, where the token is typed (D15: the phone never edits the gateway). A server that reads a
// `${NAME}` in a header or env value has no field here: approved on the phone, it is added with the reference and the agent
// asks for the value with `kybern_request_secret`, a card the phone answers.
//
//   [▤] Add Sentry
//       Investigate errors and releases
//   Read the crash behind issue 12.
//   ┌ https://mcp.sentry.dev/mcp ┐
//   Asks you to sign in to Sentry after adding
//   Dismiss                                   (Approve)
import * as Haptics from "expo-haptics";
import { useState } from "react";
import { View } from "react-native";
import { mcpProposalNeedsToken, mcpProposalNotes, mcpProposalSubtitle, mcpProposalTitle } from "../../../../packages/kybern-client/src/mcpProposals.ts";
import type { ApprovalDecision, ApprovalRequest, McpProposalInput } from "../state/protocol";
import { errorText, respondApproval } from "../state/runtime";
import { Button, ErrorBanner, Icon, T } from "../ui/primitives";
import { radius, space, useTheme } from "../ui/theme";
import { RequestCardShell } from "./RequestCards";

const TILE = 34;

export function McpProposalCard({ approval, input }: { approval: ApprovalRequest; input: McpProposalInput }) {
  const { colors } = useTheme();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const title = mcpProposalTitle(input);
  const token = mcpProposalNeedsToken(input);
  const notes = token ? [`Approve it on the computer, where you paste the ${title} token`] : mcpProposalNotes(input);

  async function respond(decision: ApprovalDecision) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await respondApproval(approval, decision);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch (e) {
      setError(errorText(e, "send your answer"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <RequestCardShell label={`Add ${title} to the MCP gateway?`}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
        <View style={{ width: TILE, height: TILE, borderRadius: radius.sm, backgroundColor: colors.accentSoft, alignItems: "center", justifyContent: "center" }}>
          <Icon name="server.rack" size={18} color={colors.accent} />
        </View>
        <View style={{ flex: 1, gap: 1 }}>
          <T variant="rowTitle" numberOfLines={2} style={{ fontWeight: "600" }}>
            {`Add ${title}`}
          </T>
          <T variant="subhead" tone="secondary" numberOfLines={1}>
            {mcpProposalSubtitle(input)}
          </T>
        </View>
      </View>

      <View style={{ gap: space.md }}>
        {input.reason ? (
          <T variant="subhead" selectable>
            {input.reason}
          </T>
        ) : null}
        <View style={{ borderRadius: radius.md - 2, backgroundColor: colors.raised, paddingHorizontal: space.md, paddingVertical: 9 }}>
          <T variant="code" selectable numberOfLines={6}>
            {input.target}
          </T>
        </View>
        {notes.length ? (
          <View style={{ gap: 2 }}>
            {notes.map((note) => (
              <T key={note} variant="footnote" tone="muted">
                {note}
              </T>
            ))}
          </View>
        ) : null}
      </View>

      {error ? <ErrorBanner error={error} /> : null}
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Button role="plain" size="medium" disabled={busy} onPress={() => void respond({ decision: "deny" })}>
          Dismiss
        </Button>
        <View style={{ flex: 1 }} />
        <Button role="prominent" size="medium" busy={busy} disabled={token} onPress={() => void respond({ decision: "allow_once" })}>
          Approve
        </Button>
      </View>
    </RequestCardShell>
  );
}
