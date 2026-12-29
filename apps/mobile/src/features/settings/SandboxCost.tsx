// What sandboxes cost this month, under the agents' own cost and never added to it: another bill, at the services. The limit is
// set on the computer, where sandboxes are set up. Shown once something ran.
import { useEffect, useState } from "react";
import { personTimeZone, SANDBOX_COST_NOTE, sandboxSentence, sandboxSpendFigure, sandboxSpendText } from "../../../../../packages/kybern-client/src/sandboxCost";
import type { SandboxesCostResult } from "../../state/protocol";
import { settingsRpc, useSettingsChoice, useSettingsLive } from "../../state/machineChoice";
import { ListRow } from "../../ui/List";
import { T } from "../../ui/primitives";
import { ServiceTile } from "../../ui/ServiceTile";
import { Section } from "./common";

export function SandboxCost() {
  const online = useSettingsLive();
  const machine = useSettingsChoice()?.machineId;
  const [cost, setCost] = useState<SandboxesCostResult>();
  useEffect(() => {
    if (!online) return;
    let live = true;
    // A computer without sandboxes has nothing to say here, and neither has one that can't answer.
    settingsRpc("sandboxes.cost", { time_zone: personTimeZone() }).then(
      (value) => live && setCost(value),
      () => live && setCost(undefined),
    );
    return () => {
      live = false;
    };
  }, [online, machine]);
  if (!online || !cost?.services.length) return null;
  const total = sandboxSpendText(cost.total);
  return (
    <Section title="Sandboxes" footer={SANDBOX_COST_NOTE}>
      <ListRow
        title="This month"
        trailing={
          <T variant="heading" tone={total ? undefined : "secondary"} style={{ fontVariant: ["tabular-nums"] }}>
            {total ? sandboxSentence(total) : "Price unknown"}
          </T>
        }
      />
      {cost.services.map((service) => (
        <ListRow
          key={service.service}
          title={service.service_name}
          leading={<ServiceTile service={service.service} size={20} />}
          trailing={
            <T variant="caption" style={{ fontVariant: ["tabular-nums"] }}>
              {sandboxSpendFigure(service.cost)}
            </T>
          }
        />
      ))}
    </Section>
  );
}
