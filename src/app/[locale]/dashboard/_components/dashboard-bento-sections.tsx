import { getOverviewData } from "@/actions/overview";
import { getUserStatistics } from "@/actions/statistics";
import { getSystemSettings } from "@/repository/system-config";
import { DEFAULT_TIME_RANGE } from "@/types/statistics";
import { DashboardBento } from "./bento/dashboard-bento";

interface DashboardBentoSectionProps {
  isAdmin: boolean;
}

export async function DashboardBentoSection({ isAdmin }: DashboardBentoSectionProps) {
  // Start all reads together. Only the settings gate the layout; each panel
  // consumes its own server result and can retry a failed read on the client.
  const settings = getSystemSettings();
  const statistics = getUserStatistics(DEFAULT_TIME_RANGE).then((result) =>
    result.ok ? result.data : undefined
  );
  const overview = isAdmin
    ? getOverviewData().then((result) => (result.ok ? result.data : undefined))
    : undefined;
  const systemSettings = await settings;

  return (
    <DashboardBento
      isAdmin={isAdmin}
      currencyCode={systemSettings.currencyDisplay}
      allowGlobalUsageView={systemSettings.allowGlobalUsageView}
      enableHighConcurrencyMode={systemSettings.enableHighConcurrencyMode}
      initialStatistics={statistics}
      initialOverview={overview}
    />
  );
}
