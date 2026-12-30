"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Activity, Clock, DollarSign, TrendingUp } from "lucide-react";
import dynamic from "next/dynamic";
import { useTranslations } from "next-intl";
import { Suspense, use, useMemo, useState } from "react";
import { CardGridSkeleton } from "@/components/loading/page-skeletons";
import { getActiveSessions } from "@/lib/api-client/v1/actions/active-sessions";
import type { OverviewData } from "@/lib/api-client/v1/actions/overview";
import { getOverviewData } from "@/lib/api-client/v1/actions/overview";
import { getUserStatistics } from "@/lib/api-client/v1/actions/statistics";
import type { CurrencyCode } from "@/lib/utils";
import { cn } from "@/lib/utils";
import { formatCurrency } from "@/lib/utils/currency";
import type {
  LeaderboardEntry,
  ModelLeaderboardEntry,
  ProviderLeaderboardEntry,
} from "@/repository/leaderboard";
import type { ActiveSessionInfo } from "@/types/session";
import type { TimeRange, UserStatisticsData } from "@/types/statistics";
import { DEFAULT_TIME_RANGE } from "@/types/statistics";
import { DashboardStatisticsSkeleton } from "../dashboard-skeletons";
import { BentoGrid } from "./bento-grid";
import { LeaderboardCard } from "./leaderboard-card";
import { LiveSessionsPanel } from "./live-sessions-panel";
import { BentoMetricCard } from "./metric-card";

const StatisticsChartCard = dynamic(
  () => import("./statistics-chart-card").then((mod) => ({ default: mod.StatisticsChartCard })),
  { ssr: false, loading: DashboardStatisticsSkeleton }
);

const REFRESH_INTERVAL = 5000;

interface DashboardBentoProps {
  isAdmin: boolean;
  currencyCode: CurrencyCode;
  allowGlobalUsageView: boolean;
  enableHighConcurrencyMode: boolean;
  initialStatistics: Promise<UserStatisticsData | undefined>;
  initialOverview?: Promise<OverviewData | undefined>;
}

interface LeaderboardData {
  id: string | number;
  name: string;
  totalRequests: number;
  totalTokens: number;
  totalCost: number;
}

async function fetchOverviewData(): Promise<OverviewData> {
  const result = await getOverviewData();
  if (!result.ok) throw new Error(result.error || "Failed to fetch overview");
  return result.data;
}

async function fetchActiveSessions(): Promise<ActiveSessionInfo[]> {
  const result = await getActiveSessions();
  if (!result.ok) throw new Error(result.error || "Failed to fetch sessions");
  return result.data;
}

async function fetchStatistics(timeRange: TimeRange): Promise<UserStatisticsData> {
  const result = await getUserStatistics(timeRange);
  if (!result.ok) throw new Error(result.error || "Failed to fetch statistics");
  return result.data;
}

async function fetchLeaderboard(scope: "user" | "provider" | "model"): Promise<LeaderboardData[]> {
  const res = await fetch(`/api/leaderboard?period=daily&scope=${scope}`, {
    credentials: "include",
  });
  if (!res.ok) throw new Error("Failed to fetch leaderboard");
  const data = await res.json();

  if (scope === "user") {
    return (data as LeaderboardEntry[]).map((item) => ({
      id: `user-${item.userId}`,
      name: item.userName ?? "",
      totalRequests: item.totalRequests ?? 0,
      totalTokens: item.totalTokens ?? 0,
      totalCost: item.totalCost ?? 0,
    }));
  }
  if (scope === "provider") {
    return (data as ProviderLeaderboardEntry[]).map((item) => ({
      id: `provider-${item.providerId}`,
      name: item.providerName ?? "",
      totalRequests: item.totalRequests ?? 0,
      totalTokens: item.totalTokens ?? 0,
      totalCost: item.totalCost ?? 0,
    }));
  }
  return (data as ModelLeaderboardEntry[]).map((item) => ({
    id: `model-${item.model}`,
    name: item.model ?? "",
    totalRequests: item.totalRequests ?? 0,
    totalTokens: item.totalTokens ?? 0,
    totalCost: item.totalCost ?? 0,
  }));
}

function formatResponseTime(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Calculate percentage change between current and previous values
 */
function calcPercentageChange(current: number, previous: number): number {
  if (previous === 0) {
    return current > 0 ? 100 : 0;
  }
  return Math.round(((current - previous) / previous) * 100);
}

export function DashboardBento({
  isAdmin,
  currencyCode,
  allowGlobalUsageView,
  enableHighConcurrencyMode,
  initialStatistics,
  initialOverview,
}: DashboardBentoProps) {
  return (
    <div className="space-y-6">
      {isAdmin && (
        <Suspense fallback={<MetricsSkeleton />}>
          <DashboardMetrics
            initialOverview={initialOverview}
            currencyCode={currencyCode}
            enableHighConcurrencyMode={enableHighConcurrencyMode}
          />
        </Suspense>
      )}
      <Suspense fallback={<DashboardStatisticsSkeleton />}>
        <DashboardStatistics initialStatistics={initialStatistics} currencyCode={currencyCode} />
      </Suspense>
      {(isAdmin || allowGlobalUsageView) && (
        <DashboardRankings
          isAdmin={isAdmin}
          currencyCode={currencyCode}
          enableHighConcurrencyMode={enableHighConcurrencyMode}
        />
      )}
    </div>
  );
}

function DashboardStatistics({
  initialStatistics,
  currencyCode,
}: Pick<DashboardBentoProps, "initialStatistics" | "currencyCode">) {
  const [timeRange, setTimeRange] = useState<TimeRange>(DEFAULT_TIME_RANGE);
  const initialData = timeRange === DEFAULT_TIME_RANGE ? use(initialStatistics) : undefined;
  const { data: statistics, isPending } = useQuery<UserStatisticsData>({
    queryKey: ["statistics", timeRange],
    queryFn: () => fetchStatistics(timeRange),
    initialData,
    staleTime: 30_000,
    placeholderData: keepPreviousData,
    retry: 3,
  });

  if (isPending) return <DashboardStatisticsSkeleton />;
  return statistics ? (
    <StatisticsChartCard
      data={statistics}
      onTimeRangeChange={setTimeRange}
      currencyCode={currencyCode}
    />
  ) : null;
}

function DashboardRankings({
  isAdmin,
  currencyCode,
  enableHighConcurrencyMode,
}: Pick<DashboardBentoProps, "isAdmin" | "currencyCode" | "enableHighConcurrencyMode">) {
  const tl = useTranslations("dashboard.leaderboard");

  const { data: sessions = [], isLoading: sessionsLoading } = useQuery<ActiveSessionInfo[]>({
    queryKey: ["active-sessions"],
    queryFn: fetchActiveSessions,
    refetchInterval: REFRESH_INTERVAL,
    enabled: isAdmin && !enableHighConcurrencyMode,
  });

  // Leaderboards
  const { data: userLeaderboard = [], isLoading: userLeaderboardLoading } = useQuery<
    LeaderboardData[]
  >({
    queryKey: ["leaderboard", "user"],
    queryFn: () => fetchLeaderboard("user"),
    staleTime: 60_000,
  });

  const { data: providerLeaderboard = [], isLoading: providerLeaderboardLoading } = useQuery<
    LeaderboardData[]
  >({
    queryKey: ["leaderboard", "provider"],
    queryFn: () => fetchLeaderboard("provider"),
    staleTime: 60_000,
  });

  const { data: modelLeaderboard = [], isLoading: modelLeaderboardLoading } = useQuery<
    LeaderboardData[]
  >({
    queryKey: ["leaderboard", "model"],
    queryFn: () => fetchLeaderboard("model"),
    staleTime: 60_000,
  });

  const sessionsWithActivity = useMemo(
    () =>
      sessions.map((session) => ({
        ...session,
        lastActivityAt: session.startTime,
      })),
    [sessions]
  );

  return (
    <div
      data-testid={isAdmin ? "dashboard-home-layout" : undefined}
      className={cn(
        "grid gap-6",
        isAdmin && !enableHighConcurrencyMode
          ? "grid-cols-1 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_1fr_280px]"
          : "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3"
      )}
    >
      <LeaderboardCard
        title={tl("userRankings")}
        entries={userLeaderboard}
        currencyCode={currencyCode}
        isLoading={userLeaderboardLoading}
        emptyText={tl("noData")}
        viewAllHref="/dashboard/leaderboard"
        maxItems={3}
        accentColor="primary"
      />
      <LeaderboardCard
        title={tl("providerRankings")}
        entries={providerLeaderboard}
        currencyCode={currencyCode}
        isLoading={providerLeaderboardLoading}
        emptyText={tl("noData")}
        viewAllHref="/dashboard/leaderboard"
        maxItems={3}
        accentColor="purple"
      />
      <LeaderboardCard
        title={tl("modelRankings")}
        entries={modelLeaderboard}
        currencyCode={currencyCode}
        isLoading={modelLeaderboardLoading}
        emptyText={tl("noData")}
        viewAllHref="/dashboard/leaderboard"
        maxItems={3}
        accentColor="blue"
      />
      {isAdmin && !enableHighConcurrencyMode && (
        <LiveSessionsPanel sessions={sessionsWithActivity} isLoading={sessionsLoading} />
      )}
    </div>
  );
}

function MetricsSkeleton() {
  return (
    <CardGridSkeleton className="grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 md:gap-6 auto-rows-[minmax(140px,auto)]" />
  );
}

function DashboardMetrics({
  currencyCode,
  enableHighConcurrencyMode,
  initialOverview,
}: Pick<DashboardBentoProps, "currencyCode" | "enableHighConcurrencyMode" | "initialOverview">) {
  const t = useTranslations("customs");
  const initialData = initialOverview && use(initialOverview);
  const { data: metrics, isPending } = useQuery<OverviewData>({
    queryKey: ["overview-data"],
    queryFn: fetchOverviewData,
    refetchInterval: 15_000,
    staleTime: 10_000,
    initialData,
  });

  if (isPending) return <MetricsSkeleton />;
  if (!metrics) return null;

  const requestsChange = calcPercentageChange(
    metrics.todayRequests,
    metrics.yesterdaySamePeriodRequests
  );
  const costChange = calcPercentageChange(metrics.todayCost, metrics.yesterdaySamePeriodCost);
  const responseTimeChange = calcPercentageChange(
    metrics.avgResponseTime,
    metrics.yesterdaySamePeriodAvgResponseTime
  );

  return (
    <BentoGrid>
      <BentoMetricCard
        title={enableHighConcurrencyMode ? t("metrics.rpm") : t("metrics.concurrent")}
        value={
          enableHighConcurrencyMode ? metrics.recentMinuteRequests : metrics.concurrentSessions
        }
        icon={Activity}
        accentColor="emerald"
        className="min-h-[120px]"
        comparisons={
          enableHighConcurrencyMode
            ? undefined
            : [
                {
                  value: metrics.recentMinuteRequests,
                  label: t("metrics.rpm"),
                  isPercentage: false,
                },
              ]
        }
      />
      <BentoMetricCard
        title={t("metrics.todayRequests")}
        value={metrics.todayRequests}
        icon={TrendingUp}
        accentColor="blue"
        className="min-h-[120px]"
        comparisons={[{ value: requestsChange, label: t("metrics.vsYesterday") }]}
      />
      <BentoMetricCard
        title={t("metrics.todayCost")}
        value={formatCurrency(metrics.todayCost, currencyCode)}
        icon={DollarSign}
        accentColor="amber"
        className="min-h-[120px]"
        comparisons={[{ value: costChange, label: t("metrics.vsYesterday") }]}
      />
      <BentoMetricCard
        title={t("metrics.avgResponse")}
        value={metrics.avgResponseTime}
        icon={Clock}
        formatter={formatResponseTime}
        accentColor="purple"
        className="min-h-[120px]"
        comparisons={[{ value: -responseTimeChange, label: t("metrics.vsYesterday") }]}
      />
    </BentoGrid>
  );
}
