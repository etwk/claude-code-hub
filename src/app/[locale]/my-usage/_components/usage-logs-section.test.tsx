import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ComponentProps, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { VirtualizedLogsTable } from "@/app/[locale]/dashboard/logs/_components/virtualized-logs-table";
import { UsageLogsSection } from "./usage-logs-section";

const mocks = vi.hoisted(() => ({
  getMyAvailableModels: vi.fn(),
  getMyAvailableEndpoints: vi.fn(),
  getMyUsageLogsBatchFull: vi.fn(),
  getMyUsageMetadata: vi.fn(),
}));

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useTimeZone: () => "UTC",
}));

vi.mock("@/lib/api-client/v1/actions/my-usage", () => mocks);
vi.mock("@/app/[locale]/dashboard/logs/_components/virtualized-logs-table", { spy: true });

const refreshMs = 30_000;

function findByText<T extends HTMLElement>(scope: ParentNode, selector: string, text: string) {
  const element = Array.from(scope.querySelectorAll<T>(selector)).find(
    (item) => item.textContent?.trim() === text
  );
  if (!element) throw new Error(`Missing ${selector} with text ${text}`);
  return element;
}

async function selectOption(trigger: HTMLButtonElement, text: string) {
  const pressEnter = (element: HTMLElement) => {
    element.focus();
    element.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
    );
  };
  await act(async () => pressEnter(trigger));
  const option = findByText<HTMLElement>(document, '[role="option"]', text);
  await act(async () => pressEnter(option));
}

describe("my-usage usage logs section", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-15T12:00:00Z"));
    mocks.getMyAvailableModels.mockResolvedValue({ ok: true, data: ["scoped-model"] });
    mocks.getMyAvailableEndpoints.mockResolvedValue({ ok: true, data: ["/v1/messages"] });
    mocks.getMyUsageLogsBatchFull.mockResolvedValue({
      ok: true,
      data: { logs: [], nextCursor: null, hasMore: false },
    });
    mocks.getMyUsageMetadata.mockResolvedValue({
      ok: true,
      data: { currencyCode: "EUR", billingModelSource: "redirected" },
    });
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    vi.useRealTimers();
  });

  async function render(props: ComponentProps<typeof UsageLogsSection> = {}) {
    await act(async () => {
      root.render(
        <StrictMode>
          <QueryClientProvider client={client}>
            <UsageLogsSection {...props} />
          </QueryClientProvider>
        </StrictMode>
      );
    });
  }

  async function tick(milliseconds = 0) {
    // Include the asynchronous query observer notifications.
    await act(async () => vi.advanceTimersByTimeAsync(milliseconds + 1));
  }

  function panelTrigger() {
    return container.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!;
  }

  async function togglePanel() {
    await act(async () => panelTrigger().click());
  }

  function filter(label: string) {
    const field = findByText(container, "label", label).parentElement!;
    return field.querySelector<HTMLButtonElement>('[role="combobox"]')!;
  }

  async function clickButton(text: string) {
    await act(async () => findByText<HTMLButtonElement>(container, "button", text).click());
  }

  test("waits for the first open and keeps independent loading states across close/reopen", async () => {
    const models = Promise.withResolvers<{ ok: true; data: string[] }>();
    const endpoints = Promise.withResolvers<{ ok: true; data: string[] }>();
    mocks.getMyAvailableModels.mockReturnValue(models.promise);
    mocks.getMyAvailableEndpoints.mockReturnValue(endpoints.promise);

    await render({ autoRefreshSeconds: 30 });
    await tick(refreshMs);
    expect(panelTrigger().getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector('[role="combobox"]')).toBeNull();
    expect(mocks.getMyAvailableModels).not.toHaveBeenCalled();
    expect(mocks.getMyAvailableEndpoints).not.toHaveBeenCalled();
    expect(mocks.getMyUsageMetadata).not.toHaveBeenCalled();
    expect(mocks.getMyUsageLogsBatchFull).not.toHaveBeenCalled();

    await togglePanel();
    expect(panelTrigger().getAttribute("aria-expanded")).toBe("true");
    expect(mocks.getMyAvailableModels).toHaveBeenCalledTimes(1);
    expect(mocks.getMyAvailableEndpoints).toHaveBeenCalledTimes(1);
    expect(mocks.getMyUsageMetadata).toHaveBeenCalledTimes(1);
    expect(filter("filters.model").disabled).toBe(true);
    expect(filter("logs.filters.endpoint").disabled).toBe(true);

    await act(async () => models.resolve({ ok: true, data: ["scoped-model"] }));
    expect(filter("filters.model").disabled).toBe(false);
    expect(filter("logs.filters.endpoint").disabled).toBe(true);

    await togglePanel();
    expect(container.querySelector('[role="combobox"]')).toBeNull();
    await togglePanel();
    expect(filter("filters.model").disabled).toBe(false);
    expect(filter("logs.filters.endpoint").disabled).toBe(true);
    await act(async () => endpoints.resolve({ ok: true, data: ["/v1/messages"] }));
    expect(filter("logs.filters.endpoint").disabled).toBe(false);
    expect(mocks.getMyAvailableModels).toHaveBeenCalledTimes(1);
    expect(mocks.getMyAvailableEndpoints).toHaveBeenCalledTimes(1);
    expect(mocks.getMyUsageMetadata).toHaveBeenCalledTimes(1);
  });

  test("applies scoped options and a date preset, polls only while open, and retains draft and applied filters", async () => {
    const initialUrl = window.location.href;
    await render({ autoRefreshSeconds: 30, serverTimeZone: "America/New_York" });
    await togglePanel();
    await tick();
    expect(mocks.getMyUsageLogsBatchFull).toHaveBeenCalledTimes(1);

    await selectOption(filter("filters.model"), "scoped-model");
    await selectOption(filter("logs.filters.endpoint"), "/v1/messages");
    await clickButton("today");
    expect(mocks.getMyUsageLogsBatchFull).toHaveBeenCalledTimes(1);
    await clickButton("filters.apply");
    await tick();

    const appliedFilters = expect.objectContaining({
      model: "scoped-model",
      endpoint: "/v1/messages",
      startTime: Date.parse("2026-01-15T05:00:00Z"),
      endTime: Date.parse("2026-01-16T05:00:00Z"),
    });
    expect(mocks.getMyUsageLogsBatchFull).toHaveBeenCalledTimes(2);
    expect(mocks.getMyUsageLogsBatchFull).toHaveBeenLastCalledWith(appliedFilters);
    expect(container.textContent).toContain("logs.table.noData");

    await selectOption(filter("filters.model"), "filters.allModels");
    await tick(refreshMs);
    expect(mocks.getMyUsageLogsBatchFull).toHaveBeenCalledTimes(3);
    expect(mocks.getMyUsageLogsBatchFull).toHaveBeenLastCalledWith(appliedFilters);

    await togglePanel();
    await tick(refreshMs);
    expect(mocks.getMyUsageLogsBatchFull).toHaveBeenCalledTimes(3);
    await togglePanel();
    expect(filter("filters.model").textContent).toBe("filters.allModels");
    expect(filter("logs.filters.endpoint").textContent).toBe("/v1/messages");
    expect(findByText(container, "button", "today").getAttribute("aria-pressed")).toBe("true");
    await tick();
    expect(mocks.getMyUsageLogsBatchFull).toHaveBeenCalledTimes(4);
    expect(mocks.getMyUsageLogsBatchFull).toHaveBeenLastCalledWith(appliedFilters);
    await tick(refreshMs);
    expect(mocks.getMyUsageLogsBatchFull).toHaveBeenCalledTimes(5);
    expect(mocks.getMyUsageLogsBatchFull).toHaveBeenLastCalledWith(appliedFilters);
    expect(mocks.getMyAvailableModels).toHaveBeenCalledTimes(1);
    expect(mocks.getMyAvailableEndpoints).toHaveBeenCalledTimes(1);
    expect(window.location.href).toBe(initialUrl);
  });

  test("loads immediately when default-open and keeps filters usable with empty or failed options", async () => {
    mocks.getMyAvailableModels.mockResolvedValue({ ok: true, data: [] });
    mocks.getMyAvailableEndpoints.mockResolvedValue({ ok: false, error: "Unavailable" });
    await render({ defaultOpen: true });
    await tick(refreshMs);

    expect(panelTrigger().getAttribute("aria-expanded")).toBe("true");
    expect(filter("filters.model").disabled).toBe(false);
    expect(filter("filters.model").textContent).toBe("filters.allModels");
    expect(filter("logs.filters.endpoint").disabled).toBe(false);
    expect(filter("logs.filters.endpoint").textContent).toBe("logs.filters.allEndpoints");
    await selectOption(filter("filters.status"), "429");
    await clickButton("filters.apply");
    expect(mocks.getMyUsageLogsBatchFull).toHaveBeenCalledTimes(2);
    expect(mocks.getMyUsageLogsBatchFull).toHaveBeenLastCalledWith(
      expect.objectContaining({ statusCode: 429 })
    );
    expect(mocks.getMyAvailableModels).toHaveBeenCalledTimes(1);
    expect(mocks.getMyAvailableEndpoints).toHaveBeenCalledTimes(1);
    expect(mocks.getMyUsageMetadata).toHaveBeenCalledTimes(1);
  });

  test("preserves scoped table restrictions", async () => {
    await render({ defaultOpen: true });
    expect(vi.mocked(VirtualizedLogsTable).mock.lastCall?.[0]).toMatchObject({
      hiddenColumns: ["user", "key", "provider"],
      disableDetailDialog: true,
      ipLookupMode: "my-usage",
      queryKeyPrefix: "my-usage-logs-batch",
    });
  });
});
