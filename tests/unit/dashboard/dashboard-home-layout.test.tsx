/**
 * @vitest-environment happy-dom
 */
import fs from "node:fs";
import path from "node:path";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { DashboardBentoSection } from "@/app/[locale]/dashboard/_components/dashboard-bento-sections";
import { DashboardMain } from "@/app/[locale]/dashboard/_components/dashboard-main";
import type { OverviewData } from "@/actions/overview";
import type { UserStatisticsData } from "@/types/statistics";

const routingMocks = vi.hoisted(() => ({
  usePathname: vi.fn(),
}));
vi.mock("@/i18n/routing", () => ({
  usePathname: routingMocks.usePathname,
}));

const overviewMocks = vi.hoisted(() => ({
  getOverviewData: vi.fn(),
}));
vi.mock("@/actions/overview", () => overviewMocks);

const activeSessionsMocks = vi.hoisted(() => ({
  getActiveSessions: vi.fn(),
}));
vi.mock("@/actions/active-sessions", () => activeSessionsMocks);

const statisticsMocks = vi.hoisted(() => ({
  getUserStatistics: vi.fn(),
}));
vi.mock("@/actions/statistics", () => statisticsMocks);

const settings = vi.hoisted(() => ({
  currencyDisplay: "USD",
  allowGlobalUsageView: false,
  enableHighConcurrencyMode: false,
}));
vi.mock("@/repository/system-config", () => ({ getSystemSettings: async () => settings }));

vi.mock("@/app/[locale]/dashboard/_components/bento/live-sessions-panel", () => ({
  LiveSessionsPanel: () => <div data-testid="live-sessions-panel" />,
}));

vi.mock("@/app/[locale]/dashboard/_components/bento/leaderboard-card", () => ({
  LeaderboardCard: () => <div data-testid="leaderboard-card" />,
}));

vi.mock("@/app/[locale]/dashboard/_components/bento/statistics-chart-card", () => ({
  StatisticsChartCard: () => <div data-testid="statistics-chart-card" />,
}));

const customsMessages = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), "messages/en/customs.json"), "utf8")
);
const dashboardMessages = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), "messages/en/dashboard.json"), "utf8")
);

const mockOverviewData: OverviewData = {
  concurrentSessions: 2,
  todayRequests: 12,
  todayCost: 1.23,
  avgResponseTime: 456,
  todayErrorRate: 0.1,
  yesterdaySamePeriodRequests: 10,
  yesterdaySamePeriodCost: 1.01,
  yesterdaySamePeriodAvgResponseTime: 500,
  recentMinuteRequests: 3,
};

const mockStatisticsData: UserStatisticsData = {
  chartData: [],
  users: [],
  timeRange: "today",
  resolution: "hour",
  mode: "users",
};

function renderSimple(node: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  act(() => {
    root.render(node);
  });

  return {
    container,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

async function renderWithProviders(node: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnWindowFocus: false,
      },
    },
  });

  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <NextIntlClientProvider
          locale="en"
          messages={{ customs: customsMessages, dashboard: dashboardMessages }}
          timeZone="UTC"
        >
          {node}
        </NextIntlClientProvider>
      </QueryClientProvider>
    );
  });

  return {
    container,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

function findByClassToken(root: ParentNode, token: string) {
  return Array.from(root.querySelectorAll<HTMLElement>("*")).find((el) =>
    el.classList.contains(token)
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  settings.enableHighConcurrencyMode = false;
  settings.allowGlobalUsageView = false;
  document.body.innerHTML = "";
  overviewMocks.getOverviewData.mockResolvedValue({ ok: true, data: mockOverviewData });
  activeSessionsMocks.getActiveSessions.mockResolvedValue({ ok: true, data: [] });
  statisticsMocks.getUserStatistics.mockResolvedValue({ ok: true, data: mockStatisticsData });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({ user: [], provider: [], model: [] }),
    }))
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("DashboardMain layout classes", () => {
  test("pathname /dashboard has max-w-7xl and px-6", () => {
    routingMocks.usePathname.mockReturnValue("/dashboard");
    const { container, unmount } = renderSimple(
      <DashboardMain>
        <div data-testid="content" />
      </DashboardMain>
    );

    const main = container.querySelector("main");
    expect(main).toBeTruthy();
    expect(main?.className).toContain("px-6");
    expect(main?.className).toContain("max-w-7xl");

    unmount();
  });

  test("pathname /dashboard/logs keeps max-w-7xl", () => {
    routingMocks.usePathname.mockReturnValue("/dashboard/logs");
    const { container, unmount } = renderSimple(
      <DashboardMain>
        <div data-testid="content" />
      </DashboardMain>
    );

    const main = container.querySelector("main");
    expect(main).toBeTruthy();
    expect(main?.className).toContain("max-w-7xl");

    unmount();
  });
});

describe("Dashboard panel readiness", () => {
  test("shows actual metrics and rankings while the chart is pending", async () => {
    const chart = Promise.withResolvers<{ ok: true; data: UserStatisticsData }>();
    statisticsMocks.getUserStatistics.mockReturnValueOnce(chart.promise);
    const { container, unmount } = await renderWithProviders(
      await DashboardBentoSection({ isAdmin: true })
    );
    expect(container.textContent).toContain("Today's Requests");
    expect(container.textContent).toContain("12");
    expect(overviewMocks.getOverviewData).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="leaderboard-card"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="statistics-chart-card"]')).toBeNull();
    await act(async () => chart.resolve({ ok: true, data: mockStatisticsData }));
    expect(statisticsMocks.getUserStatistics).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="statistics-chart-card"]')).toBeTruthy();
    unmount();
  });

  test("shows the chart without reporting zero metrics while the overview is pending", async () => {
    const metrics = Promise.withResolvers<{ ok: true; data: OverviewData }>();
    overviewMocks.getOverviewData.mockReturnValueOnce(metrics.promise);
    const { container, unmount } = await renderWithProviders(
      await DashboardBentoSection({ isAdmin: true })
    );
    expect(container.querySelector('[data-testid="statistics-chart-card"]')).toBeTruthy();
    expect(container.textContent).not.toContain("Today's Requests");
    await act(async () => metrics.resolve({ ok: true, data: mockOverviewData }));
    expect(container.textContent).toContain("Today's Requests");
    unmount();
  });

  test("a shared dashboard shows rankings without requesting admin metrics or sessions", async () => {
    settings.allowGlobalUsageView = true;
    const { container, unmount } = await renderWithProviders(
      await DashboardBentoSection({ isAdmin: false })
    );
    expect(container.querySelector('[data-testid="leaderboard-card"]')).toBeTruthy();
    expect(container.textContent).not.toContain("Today's Requests");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(overviewMocks.getOverviewData).not.toHaveBeenCalled();
    expect(activeSessionsMocks.getActiveSessions).not.toHaveBeenCalled();
    unmount();
  });

  test("a private dashboard does not request or render admin data", async () => {
    const { container, unmount } = await renderWithProviders(
      await DashboardBentoSection({ isAdmin: false })
    );
    expect(container.querySelector('[data-testid="statistics-chart-card"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="leaderboard-card"]')).toBeNull();
    expect(overviewMocks.getOverviewData).not.toHaveBeenCalled();
    expect(activeSessionsMocks.getActiveSessions).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    unmount();
  });
});

describe("DashboardBento admin layout", () => {
  test("renders RPM metric and hides live sessions panel in high concurrency mode", async () => {
    settings.enableHighConcurrencyMode = true;
    const { container, unmount } = await renderWithProviders(
      await DashboardBentoSection({ isAdmin: true })
    );

    const grid = findByClassToken(container, "lg:grid-cols-3");
    expect(grid).toBeTruthy();
    expect(findByClassToken(container, "lg:grid-cols-[1fr_1fr_1fr_280px]")).toBeFalsy();

    expect(container.querySelector('[data-testid="live-sessions-panel"]')).toBeNull();
    expect(activeSessionsMocks.getActiveSessions).not.toHaveBeenCalled();

    const text = container.textContent ?? "";
    expect(text).toContain("RPM");
    expect(text).toContain("3");
    expect(text).not.toContain("Active Sessions");

    unmount();
  });

  test("renders active sessions metric and live sessions panel in normal mode", async () => {
    const { container, unmount } = await renderWithProviders(
      await DashboardBentoSection({ isAdmin: true })
    );

    const grid = findByClassToken(container, "lg:grid-cols-[1fr_1fr_1fr_280px]");
    expect(grid).toBeTruthy();

    expect(container.querySelector('[data-testid="live-sessions-panel"]')).toBeTruthy();
    expect(activeSessionsMocks.getActiveSessions).toHaveBeenCalled();

    const text = container.textContent ?? "";
    expect(text).toContain("Active Sessions");

    unmount();
  });
});
