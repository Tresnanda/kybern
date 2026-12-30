// The two cards a project's first sandbox asks with, answered like any other request: which env files may be copied to the
// service (their names, never what is in them), and the setup steps the agent worked out. The same words and answers as the
// desktop (`apps/gpuix/src/requests/Sandbox.tsx`).
import { useState } from "react";
import { View } from "react-native";
import type { ApprovalDecision, ApprovalRequest, SandboxEnvCardInput, SandboxSetupCardInput } from "../state/protocol";
import { envCardAnswer, setupCardAnswer } from "../state/sandbox";
import { defaultEnvFiles } from "../../../../packages/kybern-client/src/sandboxes";
import { errorText } from "../state/runtime";
import { CheckRow } from "../ui/CheckRow";
import { haptics } from "../ui/haptics";
import { Button, ErrorBanner, T } from "../ui/primitives";
import { ServiceTile } from "../ui/ServiceTile";
import { radius, space, useTheme } from "../ui/theme";
import { RequestCardShell, RequestHeader, respondApproval } from "./RequestCards";

export function useAnswer(approval: ApprovalRequest) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const answer = async (decision: ApprovalDecision) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await respondApproval(approval, decision);
      haptics.success();
    } catch (e) {
      setError(errorText(e, "send your answer"));
      setBusy(false);
    }
  };
  return { busy, error, answer };
}

const HALF = { flexGrow: 1, minWidth: "47%" } as const;

/** No and yes, side by side and of one size, as on every approval. */
export function Choice({ no, yes, busy, disabled, error, answer }: { no: string; yes: { label: string; decision: ApprovalDecision }; disabled?: boolean } & ReturnType<typeof useAnswer>) {
  return (
    <>
      <ErrorBanner error={error} />
      {/* Large text puts them under each other, the yes on top, instead of cutting them. */}
      <View style={{ flexDirection: "row", flexWrap: "wrap-reverse", gap: 10 }}>
        <View style={HALF}>
          <Button disabled={busy} onPress={() => void answer({ decision: "deny" })}>
            {no}
          </Button>
        </View>
        <View style={HALF}>
          <Button role="prominent" busy={busy} disabled={disabled} onPress={() => void answer(yes.decision)}>
            {yes.label}
          </Button>
        </View>
      </View>
    </>
  );
}

/** Three answers are one stack of equal buttons: yes for now, yes from now on, and no last. */
export function LastingChoice({ once, yes = { decision: "allow_once" }, lasting, always, busy, error, answer }: { once: string; yes?: ApprovalDecision; lasting: string; always: ApprovalDecision } & ReturnType<typeof useAnswer>) {
  const [sent, setSent] = useState("");
  const button = (label: string, decision: ApprovalDecision, role?: "prominent") => (
    <Button
      role={role}
      busy={busy && sent === label}
      disabled={busy}
      onPress={() => {
        setSent(label);
        void answer(decision);
      }}
    >
      {label}
    </Button>
  );
  return (
    <>
      <ErrorBanner error={error} />
      <View style={{ gap: space.sm }}>
        {button(once, yes, "prominent")}
        {button(lasting, always)}
        {button("Don’t allow", { decision: "deny" })}
      </View>
    </>
  );
}

export function SandboxEnvCard({ approval, input }: { approval: ApprovalRequest; input: SandboxEnvCardInput }) {
  const reply = useAnswer(approval);
  // Only the files a project normally runs with start ticked; the ticks alone say what is copied.
  const [files, setFiles] = useState<readonly string[]>(() => defaultEnvFiles(input));
  const title = `Copy env files to ${input.service_name}?`;
  return (
    <RequestCardShell label={title}>
      <RequestHeader
        mark={<ServiceTile service={input.service} size={22} />}
        title={title}
        meta="Agents in the sandbox can read them."
      />
      <View>
        {input.env_files.map(({ path }) => (
          <CheckRow
            key={path}
            title={path}
            checked={files.includes(path)}
            disabled={reply.busy}
            onToggle={() => setFiles((now) => (now.includes(path) ? now.filter((file) => file !== path) : [...now, path]))}
          />
        ))}
      </View>
      {files.length ? (
        <Choice no="Don’t copy" yes={{ label: "Copy", decision: envCardAnswer(input, files) }} {...reply} />
      ) : (
        <>
          <ErrorBanner error={reply.error} />
          <Button role="prominent" busy={reply.busy} onPress={() => void reply.answer({ decision: "deny" })}>
            Don’t copy
          </Button>
        </>
      )}
    </RequestCardShell>
  );
}

export function SandboxSetupCard({ approval, input }: { approval: ApprovalRequest; input: SandboxSetupCardInput }) {
  const { colors } = useTheme();
  const reply = useAnswer(approval);
  const title = `Set up every sandbox for ${input.project_name} like this?`;
  return (
    <RequestCardShell label={title}>
      <RequestHeader icon="hammer" title={title} />
      <View style={{ borderRadius: radius.md, backgroundColor: colors.raised, padding: space.md, gap: space.md }}>
        {input.steps.map((step, i) => (
          <View key={i} style={{ flexDirection: "row", gap: space.sm }}>
            <T variant="footnote" tone="muted" style={{ fontVariant: ["tabular-nums"] }}>
              {String(i + 1)}
            </T>
            <View style={{ flex: 1, gap: 2 }}>
              <T variant="footnote" style={{ fontWeight: "500" }}>
                {step.name}
              </T>
              <T variant="code" tone="secondary" selectable>
                {step.run}
              </T>
            </View>
          </View>
        ))}
      </View>
      <Choice no="Skip setup" yes={{ label: "Use these steps", decision: setupCardAnswer(input) }} {...reply} />
    </RequestCardShell>
  );
}
