import type { ReactNode } from "react";
import { WorkbenchProvider } from "../src/components/state/WorkbenchProvider";
import { buildLegacyFactorySample } from "../src/components/state/sampleMigration";
import type { WorkbenchData } from "../src/components/state/types";

export function createSampleWorkbenchData(): WorkbenchData {
  return buildLegacyFactorySample();
}

export function SampleWorkbenchProvider({
  children,
  hydrated = false,
}: {
  children: ReactNode;
  hydrated?: boolean;
}) {
  return (
    <WorkbenchProvider initialData={createSampleWorkbenchData()} initialHydrated={hydrated}>
      {children}
    </WorkbenchProvider>
  );
}
