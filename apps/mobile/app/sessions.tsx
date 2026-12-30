// Resume a session another coding agent saved on the computer.
import { oneGrokBuild } from "../../../packages/kybern-client/src/grokBuild";
import { router } from "expo-router";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { type ProviderKind, type SavedSession } from "../src/state/protocol";
import { homeOf, shortPath } from "../src/state/projectList";
import { errorText, refresh, rpc } from "../src/state/runtime";
import { choiceMenu, choiceTarget, useMachineChoice } from "../src/state/machineChoice";
import { useProviders } from "../src/state/machineProviders";
import { machineClient } from "../src/state/machineRequests";
import { relativeTime } from "../src/state/threadList";
import { MenuButton } from "../src/ui/ActionMenu";
import {
  Button,
  Empty,
  ErrorBanner,
  Field,
  Icon,
  Row,
  T,
  Tap,
} from "../src/ui/primitives";
import { ProviderMark } from "../src/ui/ProviderMark";
import { useTheme } from "../src/ui/theme";
import { Working } from "../src/ui/Working";
import { ChromePage, PageChrome } from "../src/ui/glass/PageChrome";
export default function Sessions() {
  const { colors } = useTheme();
  // The machine whose saved sessions are listed: the computer the phone is at, or another live one while it is away.
  const { choice, pick } = useMachineChoice();
  const target = choiceTarget(choice);
  const machines = choice ? choiceMenu(choice, pick) : [];
  const providers = useProviders(choice && !choice.primary ? { machineId: choice.machineId, reachable: choice.live } : undefined);
  const [provider, setProvider] = useState<ProviderKind>(
    () => providers.find((p) => p.available)?.kind ?? "claude-code",
  );
  const [query, setQuery] = useState("");
  const [sessions, setSessions] = useState<SavedSession[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const agent = providers.find((p) => p.kind === provider);
  const unavailable = agent && !agent.available;
  useEffect(() => {
    if (unavailable) {
      setSessions([]);
      setCursor(null);
      return;
    }
    let alive = true;
    setBusy(true);
    const timer = setTimeout(() => {
      rpc("sessions.list", { provider, query: query || undefined }, target)
        .then((r) => {
          if (!alive) return;
          setSessions(r.sessions);
          setCursor(r.next_cursor);
          setError("");
        })
        .catch((e) => alive && setError(errorText(e, "load your sessions")))
        .finally(() => alive && setBusy(false));
    }, 200);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [provider, query, unavailable, target]);
  async function resume(session: SavedSession) {
    setBusy(true);
    try {
      const t = await rpc("sessions.resume", { provider: session.provider, session_id: session.id }, target);
      await refresh(target);
      router.replace({ pathname: "/thread/[id]", params: { id: t.id } });
    } catch (e) {
      setError(errorText(e, "resume that session"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <PageChrome title="Resume a session">
        <ChromePage>
          <T tone="secondary" style={{ marginBottom: 24 }}>
            Continue work you started in another coding agent.
          </T>
          {/* With more than one machine, the one whose sessions are listed. */}
          {choice && machines.length > 1 ? (
            <MenuButton items={machines} label={`Machine, ${choice.name}. Choose a machine`} radius={0}>
              <Row
                title="Machine"
                icon="laptopcomputer"
                trailing={
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <T variant="caption" tone="secondary" numberOfLines={1}>
                      {choice.name}
                    </T>
                    <Icon name="chevron.up.chevron.down" size={11} color={colors.muted} />
                  </View>
                }
              />
            </MenuButton>
          ) : null}
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              gap: 8,
              marginTop: 8,
              marginBottom: 20,
            }}
          >
            {oneGrokBuild(providers).map((p) => (
              <Tap
                key={p.kind}
                label={p.available ? p.display_name : `${p.display_name}, not set up`}
                selected={provider === p.kind}
                onPress={() => setProvider(p.kind)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  paddingHorizontal: 14,
                  borderRadius: 22,
                  backgroundColor: provider === p.kind ? colors.ink : colors.raised,
                  opacity: p.available || provider === p.kind ? 1 : 0.55,
                }}
              >
                <ProviderMark
                  kind={p.kind}
                  size={17}
                  color={provider === p.kind ? colors.inverse : colors.ink}
                />
                <T
                  variant="caption"
                  tone={provider === p.kind ? "inverse" : "secondary"}
                >
                  {p.display_name}
                </T>
              </Tap>
            ))}
          </View>
          <Field
            label="Find a session"
            value={query}
            onChangeText={setQuery}
            placeholder="Search title or project"
          />
          <ErrorBanner error={error} />
          {busy && (
            <View style={{ marginVertical: 20 }}>
              <Working label="Loading sessions" />
            </View>
          )}
          {sessions.map((s) => (
            <Row
              key={s.id}
              title={s.title || "Untitled session"}
              detail={[
                shortPath(s.cwd, homeOf(machineClient(target)?.info?.data_dir)),
                Number.isFinite(Date.parse(s.updated_at)) ? relativeTime(s.updated_at) : "",
              ]
                .filter(Boolean)
                .join(" · ")}
              detailLines={1}
              icon="clock.arrow.circlepath"
              onPress={busy ? undefined : () => void resume(s)}
            />
          ))}
          {unavailable ? (
            <Empty
              icon="exclamationmark.circle"
              title={`${agent.display_name} isn't set up`}
              detail={agent.unavailable_reason ?? `Install ${agent.display_name} on your computer to resume its sessions.`}
            />
          ) : !busy && !sessions.length ? (
            <Empty
              icon="clock"
              title={query ? `No results for “${query}”` : "No saved sessions"}
              detail={
                query
                  ? "Try another title or project."
                  : `Sessions ${agent?.display_name ?? "this agent"} saves on your computer show up here.`
              }
            />
          ) : null}
          {cursor && !unavailable && (
            <Button
              busy={busy}
              onPress={() => {
                setBusy(true);
                rpc("sessions.list", { provider, query: query || undefined, cursor }, target)
                  .then((r) => {
                    setSessions((s) => [...s, ...r.sessions]);
                    setCursor(r.next_cursor);
                  })
                  .catch((e) => setError(errorText(e, "load more sessions")))
                  .finally(() => setBusy(false));
              }}
            >
              Load more sessions
            </Button>
          )}
        </ChromePage>
    </PageChrome>
  );
}
