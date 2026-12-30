"use client";

import {
  hashKey,
  type QueryClient,
  skipToken,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import type { UsageLogRow, UsageLogsBatchResult } from "@/repository/usage-logs";

type Cursor = NonNullable<UsageLogsBatchResult["nextCursor"]>;
type LiveLogData = { pages: UsageLogsBatchResult[]; liveCount: number };

export type LiveLogOptions = {
  queryKey: readonly unknown[];
  fetchPage: (cursor: Cursor | undefined) => Promise<UsageLogsBatchResult>;
  refetchInterval: number | false;
};

export type LiveLogPagesResult = {
  data: { pages: UsageLogsBatchResult[] } | undefined;
  fetchNextPage: () => Promise<unknown>;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isLoading: boolean;
  isError: boolean;
  error: Error | null;
};

function withLogs(page: UsageLogsBatchResult, logs: UsageLogRow[]): UsageLogsBatchResult {
  if (logs === page.logs) return page;
  const sources = page.sourceSessionIdsByIdentity;
  return {
    ...page,
    logs,
    sourceSessionIdsByIdentity: sources && sourceIdsForLogs(logs, sources),
  };
}

function sourceIdsForLogs(logs: UsageLogRow[], sources: Record<string, string[]>) {
  return Object.fromEntries(
    logs.flatMap(({ sessionId }) =>
      sessionId && Object.hasOwn(sources, sessionId) ? [[sessionId, sources[sessionId]]] : []
    )
  );
}

function withoutDuplicates(logs: UsageLogRow[], seen = new Set<number>()): UsageLogRow[] {
  const unique = logs.filter(({ id }) => {
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return unique.length === logs.length ? logs : unique;
}

function timestamp({ createdAt }: UsageLogRow) {
  return createdAt == null ? Number.NaN : new Date(createdAt).getTime();
}

export function reconcileLiveLogHead(
  previous: LiveLogData | undefined,
  page: UsageLogsBatchResult
): LiveLogData {
  const fresh = withLogs(page, withoutDuplicates(page.logs));
  const liveCount = fresh.logs.length;
  const reset = { pages: [fresh], liveCount };
  const oldHead = previous?.pages[0];
  const boundary = fresh.logs.at(-1);
  if (!previous || !oldHead || !fresh.nextCursor || !boundary) return reset;

  const liveIds = new Set(fresh.logs.map(({ id }) => id));
  if (!oldHead.logs.some(({ id }, index) => index < previous.liveCount && liveIds.has(id))) {
    return reset;
  }

  // Fresh rows are authoritative through their oldest row. Everything older may have
  // shifted out of the head, not been deleted. Locate the exact boundary by identity
  // when possible: row dates have milliseconds, but server cursors have microseconds.
  const boundaryTime = timestamp(boundary);
  let ambiguousBoundary = false;
  for (const [pageIndex, cached] of previous.pages.entries()) {
    let start = cached.logs.findIndex(({ id }) => id === boundary.id);
    if (start >= 0) {
      start++;
    } else {
      start = cached.logs.findIndex((log) => {
        const time = timestamp(log);
        if (time === boundaryTime && !liveIds.has(log.id)) ambiguousBoundary = true;
        return time < boundaryTime;
      });
      if (start < 0) continue;
      // Neither displayed timestamps nor IDs can place rows relative to an unseen
      // microsecond boundary in the same millisecond. Resume from the server cursor.
      if (ambiguousBoundary) return reset;
    }

    const tail = previous.pages.slice(pageIndex + 1);
    if (start === cached.logs.length) {
      if (tail.length === 0) return reset;
      return { pages: [fresh, ...tail], liveCount };
    }
    if (pageIndex > 0) {
      const suffix = start === 0 ? cached : withLogs(cached, cached.logs.slice(start));
      return { pages: [fresh, suffix, ...tail], liveCount };
    }

    // Keep at most one batch of displaced live rows. Truncating this bridge would
    // leave a hole before the explicitly loaded history, so roll over instead.
    if (cached.logs.length - start > liveCount) return reset;
    const displaced = cached.logs.slice(start);
    const sources = cached.sourceSessionIdsByIdentity;
    const freshIdentities = new Set(fresh.logs.map(({ sessionId }) => sessionId));
    const displacedSources =
      sources &&
      sourceIdsForLogs(
        displaced.filter(({ sessionId }) => !freshIdentities.has(sessionId)),
        sources
      );
    return {
      pages: [
        {
          ...fresh,
          logs: [...fresh.logs, ...displaced],
          hasMore: cached.hasMore,
          nextCursor: cached.nextCursor,
          sourceSessionIdsByIdentity: displacedSources
            ? { ...displacedSources, ...fresh.sourceSessionIdsByIdentity }
            : fresh.sourceSessionIdsByIdentity,
        },
        ...tail,
      ],
      liveCount,
    };
  }
  return reset;
}

export function appendLiveLogPage(data: LiveLogData, page: UsageLogsBatchResult): LiveLogData {
  const seen = new Set<number>();
  for (const cached of data.pages) {
    for (const { id } of cached.logs) seen.add(id);
  }
  const next = withLogs(page, withoutDuplicates(page.logs, seen));
  if (next.logs.length > 0) return { ...data, pages: [...data.pages, next] };

  // Even an empty or duplicate-only response can advance (or exhaust) the cursor.
  const last = data.pages.at(-1);
  if (!last) return data;
  return {
    ...data,
    pages: [
      ...data.pages.slice(0, -1),
      { ...last, hasMore: next.hasMore, nextCursor: next.nextCursor },
    ],
  };
}

// The two Query operations have independent request/error state. The shared queue
// serializes their writes and coalesces same-kind requests across mounted tables,
// including a manual invalidation replacing TanStack's in-flight head observer task.
type RequestKind = "head" | "next";
const pending = new WeakMap<
  QueryClient,
  Map<string, Partial<Record<RequestKind, Promise<null>>>>
>();

function runRequest(
  client: QueryClient,
  queryKey: readonly unknown[],
  kind: RequestKind,
  run: () => Promise<null>
): Promise<null> {
  const key = hashKey(queryKey);
  let requests = pending.get(client);
  if (!requests) {
    requests = new Map();
    pending.set(client, requests);
  }
  const inFlight = requests.get(key) ?? {};
  const same = inFlight[kind];
  if (same) return same;
  const other = inFlight[kind === "head" ? "next" : "head"];
  const request = Promise.resolve(other)
    .catch(() => {
      // The originating query reports its error; it does not block the other operation.
    })
    .then(run)
    .finally(() => {
      delete inFlight[kind];
      if (!inFlight.head && !inFlight.next) requests.delete(key);
    });
  inFlight[kind] = request;
  requests.set(key, inFlight);
  return request;
}

export function useLiveLogPages({
  queryKey,
  fetchPage,
  refetchInterval,
}: LiveLogOptions): LiveLogPagesResult {
  const client = useQueryClient();
  // Only the head query responds to manual invalidation. The passive cache holds
  // the pages, separate from both operations' request and error states.
  const pagesKey = ["live-usage-log-pages", queryKey];
  const nextKey = ["live-usage-log-next", queryKey];
  const { data } = useQuery<LiveLogData>({ queryKey: pagesKey, queryFn: skipToken });
  const head = useQuery({
    queryKey,
    queryFn: () => {
      const nextState = client.getQueryState(nextKey);
      return runRequest(client, queryKey, "head", async () => {
        const page = await fetchPage(undefined);
        client.setQueryData<LiveLogData>(pagesKey, (previous) =>
          reconcileLiveLogHead(previous, page)
        );
        if (
          nextState?.status === "error" &&
          nextState.fetchStatus === "idle" &&
          nextState === client.getQueryState(nextKey)
        ) {
          // A later successful refresh can recover the table from an earlier pagination error.
          // Do not clear an error from a pagination request concurrent with this refresh.
          await client.resetQueries({ queryKey: nextKey, exact: true });
        }
        return null;
      });
    },
    staleTime: 30000,
    refetchOnWindowFocus: false,
    refetchInterval: (query) => (query.state.fetchStatus === "idle" ? refetchInterval : false),
  });

  // Returning from history restarts the interval, but its first tick is still a full
  // interval away. Refresh once on resume, sharing any head request already in flight.
  const polling = refetchInterval !== false;
  const wasPolling = useRef(polling);
  const { refetch: refetchHead } = head;
  useEffect(() => {
    if (polling && !wasPolling.current) void refetchHead({ cancelRefetch: false });
    wasPolling.current = polling;
  }, [polling, refetchHead]);

  const {
    refetch: refetchNext,
    isFetching,
    isError: isNextError,
    error: nextError,
  } = useQuery({
    queryKey: nextKey,
    enabled: false,
    queryFn: () =>
      runRequest(client, queryKey, "next", async () => {
        const previous = client.getQueryData<LiveLogData>(pagesKey);
        const cursor = previous?.pages.at(-1)?.nextCursor;
        if (previous && cursor) {
          const page = await fetchPage(cursor);
          client.setQueryData(pagesKey, appendLiveLogPage(previous, page));
        }
        return null;
      }),
  });
  const fetchNextPage = useCallback(() => refetchNext({ cancelRefetch: false }), [refetchNext]);

  return {
    data,
    fetchNextPage,
    hasNextPage: Boolean(data?.pages.at(-1)?.nextCursor),
    isFetchingNextPage: isFetching,
    isLoading: head.isLoading,
    isError: head.isError || isNextError,
    error: head.error ?? nextError,
  };
}
