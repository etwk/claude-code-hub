import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageLogRow, UsageLogsBatchResult } from "@/repository/usage-logs";
import {
  appendLiveLogPage,
  type LiveLogOptions,
  type LiveLogPagesResult,
  reconcileLiveLogHead,
  useLiveLogPages,
} from "./use-live-log-pages";

const queryKey = ["usage-logs-batch", { userId: 1 }] as const;
const interval = 1000;
type Cursor = NonNullable<UsageLogsBatchResult["nextCursor"]> | undefined;
type MountedTable = {
  render: (options: LiveLogOptions) => Promise<void>;
  read: () => LiveLogPagesResult;
};

// REST clients supply ISO strings at runtime; cursors retain database microsecond precision.
function batch(ids: number[], hasMore = true, statusCode = 200): UsageLogsBatchResult {
  const logs = ids.map(
    (id) =>
      ({ id, createdAt: new Date(id * 1000).toISOString(), statusCode }) as unknown as UsageLogRow
  );
  const last = logs.at(-1);
  return {
    logs,
    hasMore,
    nextCursor: hasMore && last ? { id: last.id, createdAt: `${last.createdAt}` } : null,
  };
}

function ids(data: LiveLogPagesResult["data"]) {
  return data?.pages.flatMap(({ logs }) => logs.map(({ id }) => id));
}

describe("live log page reconciliation", () => {
  it("removes deleted rows within the refreshed range and preserves only an older, contiguous suffix", () => {
    const initial = reconcileLiveLogHead(undefined, batch([10, 9, 8]));
    const cached = appendLiveLogPage(
      appendLiveLogPage(initial, batch([7, 6, 5])),
      batch([4, 3, 2])
    );
    const fresh = reconcileLiveLogHead(cached, batch([10, 7, 5], true, 503));
    expect(ids(fresh)).toEqual([10, 7, 5, 4, 3, 2]);
    expect(fresh.pages[0].logs.map(({ statusCode }) => statusCode)).toEqual([503, 503, 503]);
    expect(fresh.pages[1]).toBe(cached.pages[2]);
  });

  it("retains displaced rows below an exact same-timestamp cursor without assuming ID order across microseconds", () => {
    const old = batch([8, 3, 6]);
    const fresh = batch([9, 8, 3], true, 503);
    for (const log of [...old.logs, ...fresh.logs]) log.createdAt = new Date(5000);
    old.nextCursor = { id: 6, createdAt: "1970-01-01T00:00:05.000001Z" };
    fresh.nextCursor = { id: 3, createdAt: "1970-01-01T00:00:05.000002Z" };
    const cached = appendLiveLogPage(reconcileLiveLogHead(undefined, old), batch([2, 1]));
    expect(ids(reconcileLiveLogHead(cached, fresh))).toEqual([9, 8, 3, 6, 2, 1]);
  });

  it("resets when an unmatched boundary at the same millisecond cannot be placed exactly", () => {
    const old = batch([9, 8, 7]);
    const fresh = batch([10, 9, 6]);
    old.logs[2].createdAt = fresh.logs[2].createdAt;
    const cached = appendLiveLogPage(reconcileLiveLogHead(undefined, old), batch([5, 4, 3]));
    const next = reconcileLiveLogHead(cached, fresh);
    expect(ids(next)).toEqual([10, 9, 6]);
    expect(next.pages[0].nextCursor).toBe(fresh.nextCursor);
  });

  it("can place a boundary not previously loaded when the dates distinguish it", () => {
    const old = reconcileLiveLogHead(undefined, batch([10, 8, 6]));
    const cached = appendLiveLogPage(old, batch([5, 4, 3]));
    const next = reconcileLiveLogHead(cached, batch([11, 10, 7]));
    expect(ids(next)).toEqual([11, 10, 7, 6, 5, 4, 3]);
    expect(next.pages[1]).toBe(cached.pages[1]);
  });

  it("drops previously loaded rows when the new head reports there are no older results", () => {
    const old = reconcileLiveLogHead(undefined, batch([10, 9, 8]));
    const cached = appendLiveLogPage(old, batch([7, 6, 5]));
    expect(ids(reconcileLiveLogHead(cached, batch([10, 7], false)))).toEqual([10, 7]);
    expect(ids(reconcileLiveLogHead(cached, batch([], false)))).toEqual([]);
  });

  it("keeps exact history cursors and removes duplicates within a response and across pages", () => {
    const first = batch([10, 10, 9]);
    const second = batch([9, 8, 8, 7]);
    second.nextCursor = { createdAt: "2026-03-20T10:20:30.123456Z", id: 7 };
    const cached = appendLiveLogPage(reconcileLiveLogHead(undefined, first), second);
    expect(ids(cached)).toEqual([10, 9, 8, 7]);
    expect(cached.pages[1].nextCursor).toBe(second.nextCursor);
    const exhausted = appendLiveLogPage(cached, batch([7], false));
    expect(ids(exhausted)).toEqual([10, 9, 8, 7]);
    expect(exhausted.pages.at(-1)?.nextCursor).toBeNull();
  });

  it("preserves source mappings for retained rows and removes mappings for removed rows", () => {
    const old = batch([10, 9, 8]);
    old.logs[0].sessionId = "deleted";
    old.logs[1].sessionId = "overlap";
    old.logs[2].sessionId = "displaced";
    old.sourceSessionIdsByIdentity = {
      deleted: ["gone"],
      overlap: ["old"],
      displaced: ["retained"],
    };
    const fresh = batch([12, 11, 9]);
    fresh.logs[2].sessionId = "overlap";
    fresh.sourceSessionIdsByIdentity = { overlap: ["new"] };
    const next = reconcileLiveLogHead(reconcileLiveLogHead(undefined, old), fresh);
    expect(next.pages[0].sourceSessionIdsByIdentity).toEqual({
      overlap: ["new"],
      displaced: ["retained"],
    });
  });
});

describe("useLiveLogPages with a real QueryClient", () => {
  let client: QueryClient;
  let roots: Root[];

  beforeEach(() => {
    vi.useFakeTimers();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    roots = [];
  });

  afterEach(() => {
    act(() => roots.forEach((root) => root.unmount()));
    client.clear();
    vi.useRealTimers();
  });

  async function mount(options: LiveLogOptions): Promise<MountedTable> {
    const root = createRoot(document.createElement("div"));
    roots.push(root);
    let latest!: LiveLogPagesResult;

    function Probe(props: LiveLogOptions) {
      latest = useLiveLogPages(props);
      return null;
    }

    async function render(props: LiveLogOptions) {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <Probe {...props} />
          </QueryClientProvider>
        );
      });
      await tick();
    }

    await render(options);
    return { render, read: () => latest };
  }

  async function tick(milliseconds = 0) {
    await act(async () => {
      // Flush the observer notification scheduled by a refetch interval callback.
      await vi.advanceTimersByTimeAsync(milliseconds + 1);
    });
  }

  async function refresh() {
    await act(async () => client.invalidateQueries({ queryKey: [queryKey[0]] }));
    await tick();
  }

  async function loadNext({ read }: MountedTable) {
    await act(async () => {
      await read().fetchNextPage();
    });
    await tick();
  }

  it("polls and invalidates only the head while retaining multiple loaded pages and the original tail cursor", async () => {
    const initial = batch([10, 9, 8]);
    const middle = batch([7, 6, 5]);
    const tail = batch([4, 3, 2]);
    tail.nextCursor = { id: 2, createdAt: "2026-01-02T00:00:00.123456Z" };
    const fetchPage = vi
      .fn<LiveLogOptions["fetchPage"]>()
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(middle)
      .mockResolvedValueOnce(tail)
      .mockResolvedValueOnce(batch([11, 10, 9], true, 503))
      .mockResolvedValueOnce(batch([12, 11, 10], true, 502))
      .mockResolvedValueOnce(batch([1], false));
    const table = await mount({ queryKey, fetchPage, refetchInterval: interval });
    await loadNext(table);
    await loadNext(table);

    await tick(interval);
    expect(ids(table.read().data)).toEqual([11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
    expect(table.read().data?.pages[0].logs[1].statusCode).toBe(503);
    await refresh();
    expect(ids(table.read().data)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
    await loadNext(table);
    expect(fetchPage.mock.calls).toEqual([
      [undefined],
      [initial.nextCursor],
      [middle.nextCursor],
      [undefined],
      [undefined],
      [tail.nextCursor],
    ]);
    expect(ids(table.read().data)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
    expect(table.read().hasNextPage).toBe(false);
  });

  it("refreshes the head immediately after browsing history and resumes the normal interval", async () => {
    const first = batch([10, 9, 8]);
    const history = batch([7, 6, 5]);
    const fetchPage = vi
      .fn<LiveLogOptions["fetchPage"]>()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(history)
      .mockResolvedValueOnce(batch([11, 10, 9]))
      .mockResolvedValueOnce(batch([12, 11, 10]));
    const options = { queryKey, fetchPage, refetchInterval: interval };
    const table = await mount(options);
    await table.render({ ...options, refetchInterval: false });
    await loadNext(table);
    await tick(3 * interval);
    expect(fetchPage.mock.calls).toEqual([[undefined], [first.nextCursor]]);

    await table.render(options);
    expect(ids(table.read().data)).toEqual([11, 10, 9, 8, 7, 6, 5]);
    expect(table.read().data?.pages.at(-1)?.nextCursor).toEqual(history.nextCursor);
    await table.render(options);
    await tick(interval / 2);
    expect(fetchPage.mock.calls).toEqual([[undefined], [first.nextCursor], [undefined]]);
    await tick(interval / 2);
    expect(ids(table.read().data)).toEqual([12, 11, 10, 9, 8, 7, 6, 5]);
  });

  it("shares a pending resume refresh across rapid history transitions", async () => {
    const live = Promise.withResolvers<UsageLogsBatchResult>();
    const fetchPage = vi
      .fn<LiveLogOptions["fetchPage"]>()
      .mockResolvedValueOnce(batch([10, 9, 8]))
      .mockReturnValueOnce(live.promise);
    const options = { queryKey, fetchPage, refetchInterval: interval };
    const table = await mount(options);
    for (let i = 0; i < 2; i++) {
      await table.render({ ...options, refetchInterval: false });
      await table.render(options);
    }
    expect(fetchPage.mock.calls).toEqual([[undefined], [undefined]]);
    live.resolve(batch([11, 10, 9]));
    await tick();
    expect(ids(table.read().data)).toEqual([11, 10, 9, 8]);
  });

  it("resets on total turnover and paginates from the new exclusive cursor", async () => {
    const fresh = batch([20, 19, 18]);
    const fetchPage = vi
      .fn<LiveLogOptions["fetchPage"]>()
      .mockResolvedValueOnce(batch([10, 9, 8]))
      .mockResolvedValueOnce(batch([7, 6, 5]))
      .mockResolvedValueOnce(fresh)
      .mockResolvedValueOnce(batch([17, 16, 15]));
    const table = await mount({ queryKey, fetchPage, refetchInterval: false });
    await loadNext(table);
    await refresh();
    expect(ids(table.read().data)).toEqual([20, 19, 18]);
    await loadNext(table);
    expect(fetchPage).toHaveBeenLastCalledWith(fresh.nextCursor);
    expect(ids(table.read().data)).toEqual([20, 19, 18, 17, 16, 15]);
  });

  it("bounds poll-only growth to one extra head batch without imposing a cap on explicit history", async () => {
    let top = 21;
    const fetchPage = vi.fn(async (cursor: Cursor) => {
      const first = cursor ? cursor.id - 1 : top;
      return batch([first, first - 1, first - 2]);
    });
    const table = await mount({ queryKey, fetchPage, refetchInterval: interval });
    for (let count = 0; count < 5; count++) await loadNext(table);
    const loaded = Array.from({ length: 18 }, (_, index) => 21 - index);
    for (let shift = 1; shift <= 3; shift++) {
      top++;
      await tick(interval);
      expect(ids(table.read().data)).toEqual([
        ...Array.from({ length: shift }, (_, index) => top - index),
        ...loaded,
      ]);
    }
    top++;
    await tick(interval);
    expect(ids(table.read().data)).toEqual([25, 24, 23]);
    await loadNext(table);
    expect(ids(table.read().data)).toEqual([25, 24, 23, 22, 21, 20]);
  });

  it("queues pagination during a refresh and reads its cursor after turnover", async () => {
    const head = Promise.withResolvers<UsageLogsBatchResult>();
    const fresh = batch([20, 19, 18]);
    const fetchPage = vi
      .fn<LiveLogOptions["fetchPage"]>()
      .mockResolvedValueOnce(batch([10, 9, 8]))
      .mockReturnValueOnce(head.promise)
      .mockResolvedValueOnce(batch([17, 16, 15]));
    const table = await mount({ queryKey, fetchPage, refetchInterval: interval });
    await tick(interval);
    const pagination = table.read().fetchNextPage();
    await tick();
    expect(fetchPage.mock.calls).toEqual([[undefined], [undefined]]);
    expect(table.read().isFetchingNextPage).toBe(true);
    await act(async () => {
      head.resolve(fresh);
      await pagination;
    });
    await tick();
    expect(fetchPage).toHaveBeenLastCalledWith(fresh.nextCursor);
    expect(ids(table.read().data)).toEqual([20, 19, 18, 17, 16, 15]);
  });

  it("does not cancel pagination for manual invalidation and does not erase its concurrent failure", async () => {
    const next = Promise.withResolvers<UsageLogsBatchResult>();
    const first = batch([10, 9, 8]);
    const updated = batch([11, 10, 9]);
    const fetchPage = vi
      .fn<LiveLogOptions["fetchPage"]>()
      .mockResolvedValueOnce(first)
      .mockReturnValueOnce(next.promise)
      .mockResolvedValue(updated);
    const table = await mount({ queryKey, fetchPage, refetchInterval: false });
    const paginating = table.read().fetchNextPage();
    const refreshing = client.invalidateQueries({ queryKey });
    await tick();
    expect(fetchPage.mock.calls).toEqual([[undefined], [first.nextCursor]]);
    const error = new Error("pagination failed");
    await act(async () => {
      next.reject(error);
      await Promise.all([paginating, refreshing]);
    });
    await tick();
    expect(fetchPage).toHaveBeenLastCalledWith(undefined);
    expect(ids(table.read().data)).toEqual([11, 10, 9, 8]);
    expect(table.read()).toMatchObject({ isError: true, isFetchingNextPage: false, error });
    await refresh();
    expect(table.read()).toMatchObject({ isError: false, error: null });
  });

  it("commits an in-flight history page before a manual refresh and keeps it on overlap", async () => {
    const first = batch([10, 9, 8]);
    const next = Promise.withResolvers<UsageLogsBatchResult>();
    const fetchPage = vi
      .fn<LiveLogOptions["fetchPage"]>()
      .mockResolvedValueOnce(first)
      .mockReturnValueOnce(next.promise)
      .mockResolvedValueOnce(batch([11, 10, 9]));
    const table = await mount({ queryKey, fetchPage, refetchInterval: false });
    const paginating = table.read().fetchNextPage();
    const refreshing = client.invalidateQueries({ queryKey });
    await tick();
    expect(fetchPage.mock.calls).toEqual([[undefined], [first.nextCursor]]);
    await act(async () => {
      next.resolve(batch([7, 6, 5]));
      await Promise.all([paginating, refreshing]);
    });
    await tick();
    expect(fetchPage.mock.calls).toEqual([[undefined], [first.nextCursor], [undefined]]);
    expect(ids(table.read().data)).toEqual([11, 10, 9, 8, 7, 6, 5]);
  });

  it("keeps successful queued pagination after a head error and retries the head on invalidation", async () => {
    const initial = batch([10, 9, 8]);
    const head = Promise.withResolvers<UsageLogsBatchResult>();
    const fetchPage = vi
      .fn<LiveLogOptions["fetchPage"]>()
      .mockResolvedValueOnce(initial)
      .mockReturnValueOnce(head.promise)
      .mockResolvedValueOnce(batch([7, 6, 5]))
      .mockResolvedValueOnce(initial);
    const table = await mount({ queryKey, fetchPage, refetchInterval: interval });
    await tick(interval);
    const paginating = table.read().fetchNextPage();
    const error = new Error("refresh failed");
    await act(async () => {
      head.reject(error);
      await paginating;
    });
    await tick();
    expect(fetchPage.mock.calls).toEqual([[undefined], [undefined], [initial.nextCursor]]);
    expect(ids(table.read().data)).toEqual([10, 9, 8, 7, 6, 5]);
    expect(table.read()).toMatchObject({ isError: true, error });
    await refresh();
    expect(table.read()).toMatchObject({ isError: false, error: null });
  });

  it("shares history and pending requests across observers while polling only when enabled", async () => {
    const initial = batch([10, 9, 8]);
    const next = Promise.withResolvers<UsageLogsBatchResult>();
    const live = Promise.withResolvers<UsageLogsBatchResult>();
    const fetchPage = vi
      .fn<LiveLogOptions["fetchPage"]>()
      .mockResolvedValueOnce(initial)
      .mockReturnValueOnce(next.promise)
      .mockReturnValueOnce(live.promise);
    const normal = await mount({ queryKey, fetchPage, refetchInterval: false });
    const fullscreen = await mount({
      queryKey: [queryKey[0], { userId: 1 }],
      fetchPage,
      refetchInterval: interval,
    });
    const a = normal.read().fetchNextPage();
    const b = fullscreen.read().fetchNextPage();
    await tick();
    expect(fetchPage.mock.calls).toEqual([[undefined], [initial.nextCursor]]);
    expect(normal.read().isFetchingNextPage && fullscreen.read().isFetchingNextPage).toBe(true);
    await act(async () => {
      next.resolve(batch([7, 6, 5]));
      await Promise.all([a, b]);
    });
    await tick(interval);
    const refreshWhilePolling = client.invalidateQueries({ queryKey });
    await tick(interval * 2);
    expect(fetchPage.mock.calls).toEqual([[undefined], [initial.nextCursor], [undefined]]);
    await act(async () => {
      live.resolve(batch([11, 10, 9]));
      await refreshWhilePolling;
    });
    await tick();
    const expected = [11, 10, 9, 8, 7, 6, 5];
    expect(ids(fullscreen.read().data)).toEqual(expected);
    expect(ids(normal.read().data)).toEqual(expected);
    await fullscreen.render({ queryKey, fetchPage, refetchInterval: false });
    await tick(interval * 3);
    expect(fetchPage).toHaveBeenCalledTimes(3);
  });

  it("does not leak in-flight results across filter keys and reuses the correct history when switching back", async () => {
    const first = batch([10, 9, 8]);
    const next = Promise.withResolvers<UsageLogsBatchResult>();
    const otherKey = [queryKey[0], { userId: 2 }];
    const fetchPage = vi
      .fn<LiveLogOptions["fetchPage"]>()
      .mockResolvedValueOnce(first)
      .mockReturnValueOnce(next.promise);
    const other = vi.fn<LiveLogOptions["fetchPage"]>().mockResolvedValue(batch([30, 29], false));
    const options = { queryKey, fetchPage, refetchInterval: false } as const;
    const table = await mount(options);
    const loading = table.read().fetchNextPage();
    await tick();
    await table.render({ ...options, queryKey: otherKey, fetchPage: other });
    expect(ids(table.read().data)).toEqual([30, 29]);
    expect(table.read().isFetchingNextPage).toBe(false);
    await act(async () => {
      next.resolve(batch([7, 6, 5]));
      await loading;
    });
    await tick();
    expect(ids(table.read().data)).toEqual([30, 29]);
    await table.render(options);
    expect(ids(table.read().data)).toEqual([10, 9, 8, 7, 6, 5]);
    expect(fetchPage.mock.calls).toEqual([[undefined], [first.nextCursor]]);
  });
});
