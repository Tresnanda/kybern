import { router, Stack, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { parsePairingInvitation } from "../src/state/protocol";
import { addEnvironment, pairEnvironment, problemFor } from "../src/state/runtime";
import type { ProblemModel } from "../src/state/problems";
import type { ErrorValue } from "../src/ui/Problem";
import {
  Button,
  ErrorBanner,
  Field,
  Page,
  T,
  Tap,
} from "../src/ui/primitives";
import { DonePill } from "../src/ui/glass";

/** Pairing has no machine yet and no retry loop: an unreachable address is the address, not a computer that is away. */
function pairingProblem(e: unknown): ProblemModel {
  const problem = problemFor(e, "connect to your computer");
  return problem.kind === "offline"
    ? { ...problem, title: "Can't reach that address", body: "Check the address and that Kybern is running on your computer, then try again.", actions: [] }
    : problem;
}

export default function Connect() {
  const { invitation, autoconnect } = useLocalSearchParams<{ invitation?: string; autoconnect?: string }>();
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [token, setToken] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const [expected, setExpected] = useState<string>();
  const [error, setError] = useState<ErrorValue>("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!invitation) return;
    const parsed = parsePairingInvitation(invitation);
    if (parsed) {
      setAddress(parsed.url);
      setCode(parsed.code);
      setExpected(parsed.environmentId);
      setAdvanced(false);
      // Development builds only: pair without the tap, for test runs on a real device.
      if (__DEV__ && autoconnect === "1") {
        setBusy(true);
        pairEnvironment(parsed.url, parsed.code, "", parsed.environmentId)
          .then(() => router.dismissTo("/"))
          .catch((e) => setError(pairingProblem(e)))
          .finally(() => setBusy(false));
      }
    } else
      setError(
        "This invitation is incomplete. Create a new one in Kybern on your computer.",
      );
  }, [invitation, autoconnect]);
  async function submit() {
    if (!address.trim()) {
      setError("Enter the address shown on your computer.");
      return;
    }
    if (!advanced && !/^\d{6}$/.test(code.trim())) {
      setError("Enter the six-digit pairing code.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      if (advanced)
        await addEnvironment({ url: address, token: token.trim() }, name);
      else await pairEnvironment(address, code, name, expected);
      router.dismissTo("/");
    } catch (e) {
      setError(pairingProblem(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Page>
      <Stack.Screen
        options={{
          headerRight: () => (
            <DonePill label="Close connection setup" onPress={() => router.back()} />
          ),
        }}
      />
      <View style={{ gap: 22, paddingTop: 8 }}>
        <View style={{ gap: 8 }}>
          <T variant="title" accessibilityRole="header">
            Pair a computer
          </T>
          <T tone="secondary">On your computer, choose Add phone in Kybern’s Settings, then Add without GitHub.</T>
        </View>
        <Button
          icon="qrcode.viewfinder"
          onPress={() => router.push("/scan-pairing")}
        >
          Scan QR code
        </Button>
        <Field
          label="Computer address"
          placeholder="100.64.0.2:4173"
          value={address}
          onChangeText={setAddress}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          textContentType="URL"
        />
        {advanced ? (
          <Field
            label="Access token"
            value={token}
            onChangeText={setToken}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="Paste your access token"
          />
        ) : (
          <Field
            label="Pairing code"
            variant="code"
            placeholder="000000"
            value={code}
            onChangeText={(text) => setCode(text.replace(/\D/g, ""))}
            keyboardType="number-pad"
            maxLength={6}
          />
        )}
        <Field
          label="Computer name (optional)"
          placeholder="MacBook Pro"
          value={name}
          onChangeText={setName}
        />
        <ErrorBanner error={error} />
        <Button
          role="prominent"
          onPress={() => void submit()}
          busy={busy}
          disabled={advanced && !token.trim()}
        >
          Connect computer
        </Button>
        <Tap
          label={advanced ? "Use a pairing code" : "Use an access token"}
          onPress={() => {
            setAdvanced(!advanced);
            setError("");
          }}
        >
          <T variant="caption" tone="secondary">
            {advanced ? "Use a pairing code" : "Use an access token instead"}
          </T>
        </Tap>
      </View>
    </Page>
  );
}
