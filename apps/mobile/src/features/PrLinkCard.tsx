// A pull request the turn created or pushed to (`pull_request_linked`, #297 §6), read-only on the phone: its title, number
// and state, and a tap opens it on GitHub. The title and state come from `github.pr.detail` when the thread's project is that
// repository, read once per pull request for the app session; otherwise the card names the repository.
import { memo, useEffect, useState } from "react";
import { Linking, StyleSheet, View } from "react-native";
import { checksPhrase, PR_STATE_WORDS, resolvePrStateKind } from "../../../../packages/kybern-client/src/pullRequests";
import type { PullRequest, PullRequestLink } from "../state/protocol";
import { getState, rpc, useApp } from "../state/runtime";
import { Icon, T, Tap } from "../ui/primitives";
import { radius, space, useTheme } from "../ui/theme";
import { PrStateGlyph } from "./PullRequests";

const read = new Map<string, PullRequest | null>();

/** `github.com/acme/app`, `git@github.com:acme/app.git` → `acme/app`. */
function repoOf(remote: string | null | undefined): string | null {
  const match = /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(remote?.trim() ?? "");
  return match ? match[1]!.toLowerCase() : null;
}

function usePull(link: PullRequestLink, threadId: string): PullRequest | null {
  const app = useApp();
  const key = `${app.activeId ?? ""}:${link.owner}/${link.repo}#${link.number}`.toLowerCase();
  const [pr, setPr] = useState(() => read.get(key) ?? null);
  useEffect(() => {
    if (app.status !== "open" || read.has(key)) return;
    const state = getState();
    const project = state.projects.find((p) => p.id === state.threads.find((t) => t.id === threadId)?.project_id);
    if (!project || project.kind === "group" || repoOf(project.repo?.remote) !== `${link.owner}/${link.repo}`.toLowerCase()) return;
    let live = true;
    void rpc("github.pr.detail", { project_id: project.id, number: link.number }).then(
      (detail) => {
        read.set(key, detail.pull_request);
        if (live) setPr(detail.pull_request);
      },
      () => read.set(key, null),
    );
    return () => {
      live = false;
    };
  }, [key, app.status, threadId]);
  return pr;
}

export const PrLinkCard = memo(function PrLinkCard({ link, threadId }: { link: PullRequestLink; threadId: string }) {
  const { colors } = useTheme();
  const pr = usePull(link, threadId);
  const kind = pr ? resolvePrStateKind(pr) : "open";
  const state = pr ? PR_STATE_WORDS[kind] : "";
  const checks = pr && pr.state === "OPEN" && pr.checks_summary?.total ? checksPhrase(pr.checks_summary) : "";
  const meta = [`#${link.number}`, state, checks].filter(Boolean).join(" · ");
  const title = pr?.title ?? `${link.owner}/${link.repo}`;
  return (
    <Tap
      label={`${title}, ${meta}. Open on GitHub`}
      onPress={() => void Linking.openURL(link.url)}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        minHeight: 52,
        paddingStart: space.md,
        paddingEnd: space.md,
        paddingVertical: space.sm,
        borderRadius: radius.md,
        borderCurve: "continuous",
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.line,
        backgroundColor: colors.card,
      }}
    >
      <PrStateGlyph kind={kind} size={18} />
      <View style={{ flex: 1, gap: 2 }}>
        <T variant="subhead" style={{ fontWeight: "500" }} numberOfLines={2}>
          {title}
        </T>
        <T variant="footnote" tone="secondary" numberOfLines={1}>
          {meta}
        </T>
      </View>
      <Icon name="arrow.up.right" size={14} color={colors.muted} />
    </Tap>
  );
});
