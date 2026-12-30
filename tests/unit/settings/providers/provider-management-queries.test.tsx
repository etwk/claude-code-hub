// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import {
  DispatchSimulatorLoader,
  ProviderManagerLoader,
} from "@/app/[locale]/settings/providers/_components/provider-manager-loader";

const mocks = vi.hoisted(() => ({
  getProviders: vi.fn(),
  getProviderStatisticsAsync: vi.fn(),
  getProvidersHealthStatus: vi.fn(),
  getSystemSettings: vi.fn(),
}));
vi.mock("@/lib/api-client/v1/actions/providers", () => mocks);
vi.mock("@/lib/api-client/v1/actions/system-config", () => mocks);
vi.mock("@/app/[locale]/settings/providers/_components/provider-manager", () => ({
  ProviderManager: ({ providers }: { providers: { groupTag: string }[] }) => (
    <div data-testid="manager">{providers[0]?.groupTag}</div>
  ),
}));
vi.mock("@/app/[locale]/settings/providers/_components/dispatch-simulator-dialog", () => ({
  DispatchSimulatorDialog: ({
    providers,
    providersLoading,
  }: {
    providers: { groupTag: string }[];
    providersLoading: boolean;
  }) => (
    <button type="button" disabled={providersLoading}>
      {providers[0]?.groupTag}
    </button>
  ),
}));
vi.mock("@/app/[locale]/settings/providers/_components/add-provider-dialog", () => ({
  AddProviderDialog: () => null,
}));

test("initial provider consumers share one request and both see invalidated results", async () => {
  const initial = Promise.withResolvers<Array<{ id: number; groupTag: string }>>();
  mocks.getProviders.mockReturnValueOnce(initial.promise);
  mocks.getProviders.mockResolvedValue([{ id: 1, groupTag: "renamed" }]);
  mocks.getProviderStatisticsAsync.mockResolvedValue({});
  mocks.getProvidersHealthStatus.mockResolvedValue({});
  mocks.getSystemSettings.mockResolvedValue({ currencyDisplay: "USD" });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <DispatchSimulatorLoader />
          <ProviderManagerLoader />
        </QueryClientProvider>
      );
    });
    expect(container.querySelector("button")?.disabled).toBe(true);
    expect(mocks.getProviders).toHaveBeenCalledTimes(1);
    await act(async () => initial.resolve([{ id: 1, groupTag: "initial" }]));
    await vi.waitFor(() => {
      expect(container.querySelector("button")?.disabled).toBe(false);
      expect(container.querySelector("button")?.textContent).toBe("initial");
      expect(container.querySelector('[data-testid="manager"]')?.textContent).toBe("initial");
    });
    await act(async () => client.invalidateQueries({ queryKey: ["providers"] }));
    await vi.waitFor(() => {
      expect(container.querySelector("button")?.textContent).toBe("renamed");
      expect(container.querySelector('[data-testid="manager"]')?.textContent).toBe("renamed");
    });
    expect(mocks.getProviders).toHaveBeenCalledTimes(2);
    expect(mocks.getProviderStatisticsAsync).toHaveBeenCalledTimes(1);
    expect(mocks.getProvidersHealthStatus).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    client.clear();
  }
});
