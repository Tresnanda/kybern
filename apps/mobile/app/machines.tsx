import { Stack, type ErrorBoundaryProps } from "expo-router";
import { MachinesSettings } from "../src/features/settings/Machines";
import { problemFor } from "../src/state/runtime";
import { ErrorBanner, Page } from "../src/ui/primitives";

export default function Machines() {
  return (
    <Page>
      <Stack.Screen options={{ title: "Machines" }} />
      <MachinesSettings />
    </Page>
  );
}

/** A machine in an unexpected state must not blank the page (or close the app): say so, with the header to go back. */
export function ErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  return (
    <Page>
      <Stack.Screen options={{ title: "Machines" }} />
      <ErrorBanner error={problemFor(error, "show your machines")} onRetry={() => void retry()} />
    </Page>
  );
}
