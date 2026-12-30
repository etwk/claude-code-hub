"use client";

import { queryOptions, useQuery } from "@tanstack/react-query";
import {
  getProviderStatisticsAsync,
  getProviders,
  getProvidersHealthStatus,
  type ProviderHealthStatus,
} from "@/lib/api-client/v1/actions/providers";
import { getSystemSettings } from "@/lib/api-client/v1/actions/system-config";
import type { CurrencyCode } from "@/lib/utils/currency";
import type { ProviderStatisticsMap } from "@/types/provider";
import type { User } from "@/types/user";
import { AddProviderDialog } from "./add-provider-dialog";
import { DispatchSimulatorDialog } from "./dispatch-simulator-dialog";
import { ProviderManager } from "./provider-manager";

// Both consumers observe the same request and invalidation after edits.
const providerListQuery = queryOptions({
  queryKey: ["providers"],
  queryFn: getProviders,
  refetchOnWindowFocus: false,
  staleTime: 30_000,
});

export function DispatchSimulatorLoader() {
  const { data: providers = [], isLoading } = useQuery(providerListQuery);
  return <DispatchSimulatorDialog providers={providers} providersLoading={isLoading} />;
}

interface ProviderManagerLoaderProps {
  currentUser?: User;
  enableMultiProviderTypes?: boolean;
}

function ProviderManagerLoaderContent({
  currentUser,
  enableMultiProviderTypes = true,
}: ProviderManagerLoaderProps) {
  const {
    data: providers = [],
    isLoading: isProvidersLoading,
    isFetching: isProvidersFetching,
  } = useQuery(providerListQuery);

  const {
    data: healthStatus = {} as ProviderHealthStatus,
    isLoading: isHealthLoading,
    isFetching: isHealthFetching,
  } = useQuery<ProviderHealthStatus>({
    queryKey: ["providers-health"],
    queryFn: getProvidersHealthStatus,
    refetchOnWindowFocus: false,
    staleTime: 30_000,
  });

  // Statistics loaded independently with longer cache
  const { data: statistics = {} as ProviderStatisticsMap, isLoading: isStatisticsLoading } =
    useQuery<ProviderStatisticsMap>({
      queryKey: ["providers-statistics"],
      queryFn: getProviderStatisticsAsync,
      refetchOnWindowFocus: false,
      staleTime: 30_000,
      refetchInterval: 60_000,
    });

  const {
    data: systemSettings,
    isLoading: isSettingsLoading,
    isFetching: isSettingsFetching,
  } = useQuery<{ currencyDisplay: CurrencyCode }>({
    queryKey: ["system-settings"],
    queryFn: getSystemSettings,
    refetchOnWindowFocus: false,
    staleTime: 30_000,
  });

  const loading = isProvidersLoading || isHealthLoading || isSettingsLoading;
  const refreshing = !loading && (isProvidersFetching || isHealthFetching || isSettingsFetching);
  const currencyCode = systemSettings?.currencyDisplay ?? "USD";

  return (
    <ProviderManager
      providers={providers}
      currentUser={currentUser}
      healthStatus={healthStatus}
      statistics={statistics}
      statisticsLoading={isStatisticsLoading}
      currencyCode={currencyCode}
      enableMultiProviderTypes={enableMultiProviderTypes}
      loading={loading}
      refreshing={refreshing}
      addDialogSlot={<AddProviderDialog enableMultiProviderTypes={enableMultiProviderTypes} />}
    />
  );
}

export function ProviderManagerLoader(props: ProviderManagerLoaderProps) {
  return <ProviderManagerLoaderContent {...props} />;
}
