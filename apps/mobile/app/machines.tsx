import type { ErrorBoundaryProps } from "expo-router";
import { MachinesSettings } from "../src/features/settings/Machines";
import { problemFor } from "../src/state/runtime";
import { ErrorBanner } from "../src/ui/primitives";
import { ChromePage, PageChrome } from "../src/ui/glass/PageChrome";

export default function Machines() {
  return (
    <PageChrome title="Machines" variant="large">
      <ChromePage>
        <MachinesSettings />
      </ChromePage>
    </PageChrome>
  );
}

/** A machine in an unexpected state must not blank the page (or close the app): say so, with the header to go back. */
export function ErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  return (
    <PageChrome title="Machines" variant="large">
      <ChromePage>
        <ErrorBanner error={problemFor(error, "show your machines")} onRetry={() => void retry()} />
      </ChromePage>
    </PageChrome>
  );
}
