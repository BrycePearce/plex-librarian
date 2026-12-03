import { createFileRoute, stripSearchParams } from "@tanstack/react-router";
import { normalizeSearchQuery } from "@shared/search";
import type { PlexUser, UsersResponse, UsersRiskFilter } from "@shared/types";
import { ChevronRight, ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { EmptyState } from "../components/EmptyState.tsx";
import { ErrorAlert } from "../components/ErrorAlert.tsx";
import { ExpandableSearch } from "../components/ExpandableSearch.tsx";
import { Pagination } from "../components/Pagination.tsx";
import { SyncDataNotice } from "../components/SyncDataNotice.tsx";
import { CollectionToolbar, DataSurface, PageHeader } from "../components/Workspace.tsx";
import { requireAuth } from "../lib/requireAuth.ts";
import {
  SharingRiskDetailsDialog,
  sharingRiskPresentation,
} from "./-users/SharingRiskDetailsDialog.tsx";
import { useUsersList } from "./-users/useUsersList.ts";

const PAGE_SIZE = 25;
const filters = {
  attention: "Review & Watch",
  all: "All accounts",
  review: "Review",
  watch: "Watch",
  low: "Low",
  insufficient_data: "Limited data",
} satisfies Record<UsersRiskFilter, string>;

export const Route = createFileRoute("/tools/account-sharing")({
  beforeLoad: ({ context }) => requireAuth(context.queryClient),
  validateSearch: (
    raw: Record<string, unknown>,
  ): { risk?: UsersRiskFilter; search?: string; page?: number } => ({
    risk: typeof raw.risk === "string" && Object.hasOwn(filters, raw.risk)
      ? raw.risk as UsersRiskFilter
      : "attention",
    search: normalizeSearchQuery(raw.search),
    page:
      Number.isSafeInteger(Number(raw.page) * PAGE_SIZE) && Number.isInteger(Number(raw.page)) &&
        Number(raw.page) > 0
        ? Number(raw.page)
        : 1,
  }),
  search: { middlewares: [stripSearchParams({ risk: "attention", search: "", page: 1 })] },
  component: AccountSharing,
});

function reason(assessment: PlexUser["sharingRisk"]) {
  const strongest = assessment.signals.reduce<typeof assessment.signals[number] | undefined>(
    (best, signal) =>
      !best || signal.weight > best.weight ||
        (signal.weight === best.weight && signal.type === "concurrent_remote_playback")
        ? signal
        : best,
    undefined,
  );
  if (strongest) return strongest.summary;
  const count = assessment.observationCount;
  if (!count) return "No playback observed in the past 30 days.";
  return assessment.riskLevel === "insufficient_data"
    ? `Only limited playback evidence across ${assessment.activeDays} active day${
      assessment.activeDays === 1 ? "" : "s"
    }.`
    : `No sharing signals across ${count} playback observations.`;
}

function emptyMessage(data: UsersResponse, risk: UsersRiskFilter, search: string) {
  if (data.monitor.status === "disconnected") {
    return [
      "Monitoring cannot reach Plex",
      "New playback observations will resume when the connection returns.",
    ];
  }
  if (search) return ["No matching accounts", "Try another username or assessment filter."];
  if (data.usersSyncedAt === null || data.sharingCoverage === "empty") {
    return ["No accounts to assess yet", "Accounts appear after Plex syncs the server roster."];
  }
  if (risk !== "attention") {
    return ["No accounts match this assessment", "Choose another assessment or view all accounts."];
  }
  if (data.sharingCoverage !== "complete" || data.monitor.status === "starting") {
    return [
      "More playback evidence needed",
      "Some assessments are still developing. View all accounts to see the observations available so far.",
    ];
  }
  return [
    "No accounts need review",
    "No observed playback patterns reached Watch or Review in the past 30 days.",
  ];
}

function AccountSharing() {
  const { risk = "attention", search = "", page = 1 } = Route.useSearch();
  const navigate = Route.useNavigate();
  const update = (next: { risk?: UsersRiskFilter; search?: string; page?: number }) =>
    void navigate({ search: { search, risk, page: 1, ...next }, replace: true });
  const { query, isSyncing, isSyncStatusLoading, syncRefreshing } = useUsersList({
    filter: "all",
    risk,
    search,
    sort: "sharingRisk",
    order: "desc",
    limit: PAGE_SIZE,
    offset: (page - 1) * PAGE_SIZE,
  });
  const { data } = query;
  const busy = isSyncing || syncRefreshing || isSyncStatusLoading || query.isPlaceholderData;
  const dialog = useRef<HTMLDialogElement>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const user = !busy && data?.users.find((row) => row.accountId === selected) || null;
  useEffect(() => {
    if (!user && dialog.current?.open) {
      dialog.current.close();
      setSelected(null);
    }
  }, [user]);
  const pages = Math.ceil((data?.total ?? 0) / PAGE_SIZE);
  useEffect(() => {
    if (data && !busy && !query.isFetching && page > Math.max(1, pages)) {
      void navigate({ search: { risk, search, page: Math.max(1, pages) }, replace: true });
    }
  }, [page, pages, data, busy, query.isFetching, navigate, risk, search]);
  const empty = data && emptyMessage(data, risk, search);
  return (
    <div className="workspace-page workspace-tone-info space-y-6">
      <PageHeader
        eyebrow="Server health tool"
        title="Account Sharing"
        icon={ShieldCheck}
        description="Review accounts by the playback patterns observed over the past 30 days."
      />
      <CollectionToolbar
        eyebrow="Playback observations"
        title="Account assessments"
        meta={!busy && data
          ? `${data.total} ${data.total === 1 ? "account" : "accounts"}`
          : undefined}
        actions={
          <>
            <select
              aria-label="Assessment filter"
              className="select select-bordered select-sm w-auto"
              value={risk}
              onChange={(e) => update({ risk: e.target.value as UsersRiskFilter })}
            >
              {Object.entries(filters).map(([key, label]) => (
                <option key={key} value={key}>{label}</option>
              ))}
            </select>
            <ExpandableSearch
              label="Search accounts"
              placeholder="Search username…"
              search={search}
              pending={query.isFetching}
              onSearchChange={(search) => update({ search })}
            />
          </>
        }
      />
      {isSyncing
        ? <SyncDataNotice>Account assessments will refresh when the sync finishes.</SyncDataNotice>
        : query.isError
        ? <ErrorAlert message={query.error.message} onRetry={() => void query.refetch()} />
        : busy || !data || (!data.users.length && (query.isFetching || page > Math.max(1, pages)))
        ? (
          <p role="status" className="text-sm text-base-content/60">
            Updating account assessments…
          </p>
        )
        : (
          <>
            {data.monitor.status === "polling" && (
              <p className="alert alert-info alert-soft text-sm">
                Monitoring uses periodic session checks. Very short plays may be missed.
              </p>
            )}
            {data.users.length
              ? (
                <>
                  {data.monitor.status === "disconnected" && (
                    <p className="alert alert-warning text-sm">
                      Monitoring cannot reach Plex. These assessments use previously observed
                      playback.
                    </p>
                  )}
                  <DataSurface>
                    <ul className="divide-y divide-base-300">
                      {data.users.map((account) => {
                        const style = sharingRiskPresentation[account.sharingRisk.riskLevel];
                        return (
                          <li key={account.accountId}>
                            <button
                              type="button"
                              aria-haspopup="dialog"
                              className="flex w-full items-center gap-3 px-4 py-4 text-left hover:bg-base-200/60 focus-visible:outline-2 focus-visible:outline-inset focus-visible:outline-primary sm:px-5"
                              onClick={() => {
                                setSelected(account.accountId);
                                dialog.current?.showModal();
                              }}
                            >
                              <span
                                aria-hidden="true"
                                className="grid size-10 shrink-0 place-items-center rounded-full bg-base-200 text-sm font-semibold text-base-content/60"
                              >
                                {account.username.slice(0, 2).toUpperCase()}
                              </span>
                              <span className="min-w-0 flex-1">
                                <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                                  <strong className="break-all text-sm">{account.username}</strong>
                                  <span className={`badge badge-outline badge-sm ${style.badge}`}>
                                    {style.label}
                                  </span>
                                </span>
                                <span className="mt-1 block text-sm text-base-content/65">
                                  {reason(account.sharingRisk)}
                                </span>
                              </span>
                              <ChevronRight className="size-4 shrink-0 text-base-content/45" />
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </DataSurface>
                  <Pagination
                    page={page - 1}
                    totalPages={pages}
                    onPageChange={(p) => update({ page: p + 1 })}
                  />
                </>
              )
              : empty && <EmptyState icon={ShieldCheck} title={empty[0]} description={empty[1]} />}
          </>
        )}
      <SharingRiskDetailsDialog
        dialogRef={dialog}
        user={user}
        monitorStatus={data?.monitor.status ?? "starting"}
        onClose={() => {
          dialog.current?.close();
          setSelected(null);
        }}
      />
    </div>
  );
}
