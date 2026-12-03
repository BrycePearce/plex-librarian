import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api, type UsersParams } from "../../lib/api.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useAnySyncStatus } from "../../lib/useLibrarySync.tsx";

export function useUsersList(params: UsersParams) {
  const { isSyncing, isSyncStatusLoading } = useAnySyncStatus();
  const listReadDuringSync = useRef(isSyncing);
  // Keep the last settled directory snapshot throughout a sync. Per-library completion
  // invalidations otherwise expose progressively recomputed risk and follow-through
  // assessments before the whole run has finished. A first visit during a sync may
  // fetch once so the access directory is still useful; volatile cells are masked below.
  const query = useQuery({
    queryKey: queryKeys.users.list(params),
    queryFn: () => {
      listReadDuringSync.current = isSyncing;
      return api.users.list(params);
    },
    placeholderData: (prev) => prev,
    enabled: (query) => !isSyncing || query.state.data === undefined,
    refetchInterval: isSyncing ? false : 30_000,
  });

  const { refetch } = query;

  // Sync history can report completion one render before the invalidated Users query
  // enters its fetching state. During that handoff `data` is still the deliberately
  // retained mid-sync snapshot (historyComplete=false), which used to flash the yellow
  // incomplete-history warning for a frame. Treat the falling sync edge as refreshing
  // immediately, then keep that guard up until an authoritative Users response settles.
  const syncWasRunning = useRef(isSyncing);
  const syncJustFinished = syncWasRunning.current && !isSyncing;
  const [isSyncRefreshSettling, setIsSyncRefreshSettling] = useState(false);
  useEffect(() => {
    if (isSyncing) {
      syncWasRunning.current = true;
      listReadDuringSync.current = true;
      return;
    }
    if (!syncWasRunning.current) return;

    syncWasRunning.current = false;
    setIsSyncRefreshSettling(true);
    let cancelled = false;
    void refetch({ cancelRefetch: false }).then(() => {
      // A first visit can still have its mid-sync request in flight. Joining it
      // does not make its snapshot current. Wait for a post-sync read as well.
      if (!cancelled && listReadDuringSync.current) return refetch();
    }).finally(() => {
      if (!cancelled) setIsSyncRefreshSettling(false);
    });
    return () => {
      cancelled = true;
    };
  }, [isSyncing, refetch]);

  return {
    query,
    isSyncing,
    isSyncStatusLoading,
    syncRefreshing: syncJustFinished || isSyncRefreshSettling,
  };
}
