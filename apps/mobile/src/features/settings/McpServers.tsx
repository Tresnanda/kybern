// Settings → Tools: the MCP servers a computer's gateway runs, status only (D15). Each is set up, switched and signed in
// to on that computer; the phone shows what runs and where to sign in. Nothing shows on a daemon without the gateway or
// with it off, so the page stays as it was.
import { Fragment, useEffect, useState } from "react";
import type { McpServersListResult, Thread } from "../../state/protocol";
import { MCP_GATEWAY_FEATURE, mcpPeerRow, mcpSectionTitle, mcpServerRow } from "../../state/mcpServers";
import { settingsClient, settingsRpc, useSettingsChoice, useSettingsLive } from "../../state/machineChoice";
import { problemModel } from "../../state/problems";
import { rpc, threadSupports, useThreadLive } from "../../state/runtime";
import { ListRow } from "../../ui/List";
import { ProblemRow } from "../../ui/Problem";
import { Section } from "./common";

/** The gateway's servers on the machine Settings shows, or on `thread`'s machine when the page was opened from a thread. */
export function McpServersSection({ thread }: { thread?: Thread }) {
  const choice = useSettingsChoice();
  const settingsLive = useSettingsLive();
  const threadLive = useThreadLive(thread?.id);
  const online = thread ? threadLive : settingsLive;
  const [list, setList] = useState<McpServersListResult | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!online) return;
    const supported = thread ? threadSupports(thread.id, MCP_GATEWAY_FEATURE) : !!settingsClient()?.info?.features?.includes(MCP_GATEWAY_FEATURE);
    if (!supported) {
      setList(null);
      return;
    }
    let live = true;
    // One check of each server's address and sign-in when the page opens; the daemon spaces checks itself.
    const request = thread ? rpc("mcp.servers.list", { probe: true, thread_id: thread.id }) : settingsRpc("mcp.servers.list", { probe: true });
    request.then(
      (value) => live && setList(value),
      // A list that can't load leaves the page as it was: the gateway is managed on the computer.
      () => live && setList(null),
    );
    return () => {
      live = false;
    };
  }, [thread?.id, online, choice?.machineId, reload]);
  const peers = [...(list?.peers ?? [])].sort((a, b) => a.server.name.localeCompare(b.server.name) || a.machine_name.localeCompare(b.machine_name));
  if (!list?.enabled || (!list.servers.length && !peers.length)) return null;
  const machine = list.machine_name;
  return (
    <>
    {list.servers.length ? <Section title={mcpSectionTitle(machine)}>
      {list.servers.map((entry) => {
        const row = mcpServerRow(entry, machine || "that computer");
        return (
          <Fragment key={row.key}>
            <ListRow title={row.title} subtitle={row.subtitle} leading="server.rack" value={row.value} quiet={row.quiet} />
            {row.showsProblem && entry.problem ? (
              <ProblemRow
                problem={problemModel(Object.assign(new Error(entry.problem.detail ?? entry.problem.title ?? entry.name), { data: { problem: entry.problem } }), {
                  action: `use ${entry.name}`,
                  ...(machine ? { machine } : {}),
                })}
                onRetry={() => setReload((n) => n + 1)}
              />
            ) : null}
          </Fragment>
        );
      })}
    </Section> : null}
    {peers.length ? (
      <Section title="From your other machines">
        {peers.map((peer) => {
          const row = mcpPeerRow(peer);
          return <ListRow key={row.key} title={row.title} subtitle={row.subtitle} leading="server.rack" value={row.value} quiet={row.quiet} />;
        })}
      </Section>
    ) : null}
    </>
  );
}
