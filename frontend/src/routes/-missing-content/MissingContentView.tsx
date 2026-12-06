import { useEffect, useId, useRef, useState } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  EyeOff,
  FileQuestion,
  FolderOpen,
  ListFilter,
  LoaderCircle,
  ScanLine,
  Server,
  X,
} from "lucide-react";
import { PosterThumb } from "../../components/PosterThumb.tsx";
import { findingPresentation } from "./findingPresentation.ts";
import { hasMovieMatchConflict } from "../../../../shared/missingContent.ts";
import "../../components/dataSurfaces.css";
import type { Issue, IssueFilters } from "../../../../shared/missingIncidents.ts";
import type { IssueSource } from "./issueSource.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { SyncDataNotice } from "../../components/SyncDataNotice.tsx";
import { PageHeader } from "../../components/Workspace.tsx";

import { issuePresentation } from "./issuePresentation.ts";
import { MovieMatchResolution } from "./MovieMatchResolution.tsx";
import { FindingDetails, movieManagerHref, MoviePrimaryAction } from "./FindingDetails.tsx";
import { QueueImportReview } from "./QueueImportReview.tsx";
import { QueueDecision, QueuePrimaryAction } from "./QueueDecision.tsx";
import "../missing-content.css";
import "./incidents.css";

const defaults: IssueFilters = { type: "", instance: "", library: "", dismissed: false, offset: 0 };
type Feedback = { text: string; pending?: boolean; error?: boolean };
export function MissingContentView(
  { source, syncing = false }: {
    source: IssueSource;
    syncing?: boolean;
  },
) {
  const [filters, setFilters] = useState(defaults);
  const [handedOff, setHandedOff] = useState("");
  const [review, setReview] = useState("");
  const [feedback, setFeedback] = useState<Record<string, Feedback>>({});
  const locks = useRef(new Set<string>());
  const client = useQueryClient();
  const query = useQuery({
    placeholderData: keepPreviousData,
    queryKey: [...queryKeys.missingContent.all, "incidents", filters],
    queryFn: async ({ signal }) => ({
      ...await source.list(filters, signal),
      offset: filters.offset,
    }),
  });
  const data = query.data;
  const lastOffset = Math.floor(Math.max(0, (data?.total ?? 0) - 1) / 50) * 50;
  const pageUnavailable = !!data && data.offset > lastOffset;
  useEffect(() => {
    if (pageUnavailable && !query.isPlaceholderData) {
      setFilters((current) => current === filters ? { ...current, offset: lastOffset } : current);
    }
  }, [filters, lastOffset, pageUnavailable, query.isPlaceholderData]);
  const change = (delta: Partial<IssueFilters>) => {
    setReview("");
    setFeedback((previous) =>
      Object.fromEntries(
        Object.entries(previous).filter(([key, f]) => f.pending || key.startsWith("coverage-")),
      )
    );
    setFilters((f) => ({ ...f, offset: 0, ...delta }));
  };
  const run = async (id: string, pending: string, work: () => Promise<string>, scope = id) => {
    if (locks.current.has(id) || locks.current.has(scope)) return;
    locks.current.add(id);
    locks.current.add(scope);
    const update = (f: Feedback) => setFeedback((previous) => ({ ...previous, [id]: f }));
    update({ text: pending, pending: true });
    try {
      const text = await work();
      await client.invalidateQueries({ queryKey: queryKeys.missingContent.all });
      update({ text });
      if (id.startsWith("coverage-")) {
        await new Promise((resolve) => setTimeout(resolve, 1100));
        setFeedback((previous) => {
          const next = { ...previous };
          delete next[id];
          return next;
        });
        return;
      }
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) {
          document.getElementById("feedback-" + id)?.focus();
        }
      });
    } catch {
      update({ text: "Request failed. Try the action again.", error: true });
    } finally {
      locks.current.delete(id);
      locks.current.delete(scope);
    }
  };
  const scope = (instance: number, library?: string) =>
    JSON.stringify(["check", instance, library || ""]);
  const check = (id: string, name: string, instance: number, library?: string, issueId?: string) =>
    run(
      id,
      "Checking…",
      async () => name + " · " + await source.check(data!.server!, instance, library, issueId),
      scope(instance, library),
    );
  const status = (id: string) =>
    feedback[id] && (
      <p
        key={id}
        id={"feedback-" + id}
        tabIndex={-1}
        className="incident-feedback"
        role={feedback[id].error ? "alert" : "status"}
      >
        {feedback[id].text}
      </p>
    );
  const library = (key: string) =>
    data?.libraries.find((l) => l.key === key)?.title || "Unassigned";
  const filtered = Boolean(
    filters.type || filters.library || filters.instance || filters.dismissed,
  );
  const incomplete = data?.coverage.filter((c) => !c.complete) || [];
  const notices = data?.coverage.filter((c) => {
    const state = feedback["coverage-" + scope(c.instanceId, c.libraryKey)];
    return (!syncing && !c.complete) || (state && !state.error);
  }) || [];
  const selected = data?.rows.find((row) => row.id === review);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = dialogRef.current;
    if (selected && !dialog?.open) dialog?.showModal();
    if (!selected && dialog?.open) {
      dialog.close();
      document.getElementById("feedback-" + review)?.focus();
    }
  }, [selected, review]);
  const instance = (id: number) => data?.instances.find((i) => i.id === id)?.name || "Manager";
  const matchFinding =
    selected?.type === "metadata" && selected.movie.evidence.matches.length === 1 &&
      hasMovieMatchConflict(selected.movie.evidence)
      ? selected
      : undefined;
  const importIssue = selected?.type === "queue" && selected.availability === "missing" &&
      !selected.stale && !selected.dismissed &&
      !selected.checkOnly && !selected.searchEpisode && !selected.showLookup &&
      issuePresentation(selected, library(selected.libraryKey)).action !== "Check again"
    ? selected
    : undefined;
  const managerUrl = selected && "movie" in selected && selected.movie.evidence.possiblePlexMovie
    ? movieManagerHref(selected.movie)
    : matchFinding
    ? movieManagerHref(matchFinding.movie)
    : importIssue
    ? importIssue.managerUrl
    : selected?.type === "queue" && !selected.stale
    ? selected.seriesUrl
    : undefined;
  const busy = selected ? !!feedback[selected.id]?.pending : false;
  const dismissButton = selected && (
    <button
      type="button"
      className="missing-hide-finding"
      disabled={busy}
      onClick={() =>
        run(selected.id, "Saving…", async () => {
          await source.dismiss(selected);
          return selected.title + (selected.dismissed
            ? " issue restored."
            : " issue dismissed. Select Include dismissed to restore it.");
        })}
    >
      <EyeOff />
      {selected.dismissed ? "Restore issue" : "Dismiss issue"}
    </button>
  );
  const checkButton = selected && (
    <button
      type="button"
      className="btn btn-sm btn-primary"
      disabled={busy ||
        locks.current.has(scope(selected.instanceId, selected.libraryKey))}
      onClick={() =>
        check(
          selected.id,
          selected.title,
          selected.instanceId,
          selected.libraryKey || undefined,
          selected.id,
        )}
    >
      Check again
    </button>
  );
  return (
    <div className="workspace-page workspace-tone-coral missing-page">
      <PageHeader
        eyebrow="Library health"
        title="Missing Content"
        icon={FileQuestion}
        description="Find blocked imports and content missing from Plex."
      />
      {query.isPending && (
        <div className="missing-loading" role="status">
          <span className="loading loading-spinner loading-sm" />Loading your audit…
        </div>
      )}
      {query.error && (
        <p className="missing-error" role="alert">
          Couldn’t load saved issues.{" "}
          <button type="button" onClick={() => query.refetch()}>Try again</button>
        </p>
      )}
      {data && (
        <>
          {(!data.server || !data.instances.length) && (
            <section className="missing-setup">
              <div className="missing-setup-heading">
                <div>
                  <h2>{data.server ? "Connect a media manager" : "Connect Plex to get started"}</h2>
                  <p>Connect your services to check downloads and library imports.</p>
                </div>
                <a
                  className="missing-service-link"
                  href={data.server ? "/settings/sonarr-radarr" : "/setup"}
                >
                  {data.server ? "Connect a manager" : "Connect Plex"}
                </a>
              </div>
            </section>
          )}
          {syncing && <SyncDataNotice>Refreshing download and library checks.</SyncDataNotice>}
          {notices.length > 0 && (
            <section className="missing-check-notice" aria-label="Incomplete checks">
              {notices.map((c) => {
                const lib = c.kind === "catalog" ? c.libraryKey : undefined;
                const key = scope(c.instanceId, lib), id = "coverage-" + key;
                const name = c.label + " / " + (lib ? library(lib) : "Download queue");
                const state = feedback[id];
                const success = c.complete && state && !state.pending && !state.error;
                const buttonLabel = lib ? "Sync library" : "Retry queue check";
                const progressLabel = success ? "Check complete" : state?.pending ? "Checking" : "";
                return (
                  <div key={id} className="missing-incomplete-check">
                    <AlertTriangle aria-hidden="true" />
                    <div>
                      <strong>
                        {lib
                          ? library(lib) + " library check incomplete"
                          : c.label + " queue check incomplete"}
                      </strong>
                      <p>{lib ? c.label + " · " : ""}{c.reason}</p>
                    </div>
                    <button
                      type="button"
                      className="missing-check-action"
                      disabled={locks.current.has(key)}
                      aria-label={progressLabel || buttonLabel}
                      onClick={() => check(id, name, c.instanceId, lib)}
                    >
                      <span className={progressLabel ? "invisible" : undefined}>{buttonLabel}</span>
                      {progressLabel && (
                        <span aria-hidden="true" className="missing-check-icon">
                          {success
                            ? <Check className="missing-check-success" />
                            : <LoaderCircle className="missing-check-spinner" />}
                        </span>
                      )}
                    </button>
                    <span role="status" className="sr-only">{progressLabel}</span>
                    {state && !state.pending && !success && status(id)}
                  </div>
                );
              })}
            </section>
          )}
          {!!data.limitations?.length && (
            <section className="missing-check-notice" aria-label="Connection settings">
              <div className="missing-incomplete-check">
                <AlertTriangle aria-hidden="true" />
                <div>{data.limitations.map((note) => <p key={note}>{note}</p>)}</div>
                <a className="missing-check-action" href="/settings/sonarr-radarr">
                  Review settings
                </a>
              </div>
            </section>
          )}
          <section className="missing-results" aria-label="Saved issues">
            <div className="missing-filter-bar">
              <label className="missing-select">
                <ListFilter />
                <select
                  aria-label="Issue type"
                  value={filters.type}
                  onChange={(event) => change({ type: event.target.value })}
                >
                  <option value="">Verified missing content</option>
                  {issueTypes.map(([value, label]) => (
                    <option key={value} value={value}>{label}</option>
                  ))}
                </select>
                <ChevronDown />
              </label>
              <label className="missing-select">
                <FolderOpen />
                <span className="sr-only">Library</span>
                <select
                  aria-label="Library"
                  value={filters.library}
                  onChange={(event) => change({ library: event.target.value })}
                >
                  <option value="">All libraries</option>
                  <option value="unassigned">Unassigned</option>
                  {data.libraries.map((library) => (
                    <option key={library.key} value={library.key}>{library.title}</option>
                  ))}
                </select>
                <ChevronDown />
              </label>
              <label className="missing-select">
                <Server />
                <span className="sr-only">manager</span>
                <select
                  aria-label="Manager"
                  value={filters.instance}
                  onChange={(event) => change({ instance: event.target.value })}
                >
                  <option value="">All managers</option>
                  {data.instances.map((instance) => (
                    <option key={instance.id} value={instance.id}>{instance.name}</option>
                  ))}
                </select>
                <ChevronDown />
              </label>
              <label className="missing-hidden">
                <input
                  type="checkbox"
                  checked={filters.dismissed}
                  onChange={(event) => change({ dismissed: event.target.checked })}
                />
                <EyeOff />
                <span>Include dismissed</span>
              </label>
              {filtered && (
                <button
                  type="button"
                  className="missing-clear"
                  onClick={() => change({ type: "", library: "", instance: "", dismissed: false })}
                >
                  Reset
                </button>
              )}
            </div>

            <div className="missing-results-tools">
              <div className="missing-results-status" role="status">
                <strong>{data.total.toLocaleString()}</strong> {filtered ? "matching " : ""}
                {data.total === 1 ? "issue" : "issues"}{" "}
                {query.isPlaceholderData && " · Updating results…"}
              </div>
              <details className="missing-legend">
                <summary>
                  <CircleHelp size={14} /> Issue legend
                </summary>
                <dl>
                  {issueTypes.map(([value, label, description]) => (
                    <div key={value}>
                      <dt>
                        <span className={`missing-kind-dot is-${value}`} />
                        {label}
                      </dt>
                      <dd>{description}</dd>
                    </div>
                  ))}
                </dl>
              </details>
            </div>
            {Object.keys(feedback).filter((id) =>
              !id.startsWith("coverage-") && !data.rows.some((r) => r.id === id)
            ).map(status)}
            <div className="missing-list" aria-busy={query.isPlaceholderData}>
              {!!data.rows.length && (
                <div className="missing-list-heading">
                  <span>Title</span>
                  <span>Finding</span>
                  <span>Checked</span>
                  <span />
                </div>
              )}
              {data.rows.map((row) => (
                <FindingRow
                  key={row.id}
                  row={row}
                  instance={instance(row.instanceId)}
                  library={library(row.libraryKey)}
                  onOpen={() => setReview(row.id)}
                />
              ))}
              {!data.rows.length && !pageUnavailable && (
                <div className="missing-empty">
                  <span>{incomplete.length ? <ScanLine /> : <Check />}</span>
                  <h2>
                    {filtered
                      ? "No matching issues"
                      : incomplete.length
                      ? "No saved issues"
                      : "No verified missing content"}
                  </h2>
                  {(filtered || incomplete.length > 0) && (
                    <p>
                      {filtered
                        ? "Try another filter or include dismissed issues."
                        : "Results may change when the remaining checks finish."}
                    </p>
                  )}
                  {filtered && (
                    <button type="button" onClick={() => change(defaults)}>Reset filters</button>
                  )}
                </div>
              )}
            </div>
            <footer className="missing-pagination">
              <span>
                {pageUnavailable
                  ? "Updating results…"
                  : data.total
                  ? `${data.offset + 1}–${
                    Math.min(data.offset + data.rows.length, data.total)
                  } of ${data.total.toLocaleString()}`
                  : "0 results"}
              </span>
              <nav aria-label="Results pages">
                <button
                  type="button"
                  aria-label="Previous page"
                  disabled={!filters.offset || query.isPlaceholderData}
                  onClick={() => change({ offset: Math.max(0, filters.offset - 50) })}
                >
                  <ChevronLeft />
                </button>
                <button
                  type="button"
                  aria-label="Next page"
                  disabled={filters.offset + 50 >= data.total || query.isPlaceholderData}
                  onClick={() => change({ offset: filters.offset + 50 })}
                >
                  <ChevronRight />
                </button>
              </nav>
            </footer>
          </section>
          <dialog
            className="modal missing-dialog"
            ref={dialogRef}
            aria-labelledby={titleId}
            onClose={() => {
              setReview("");
              setHandedOff("");
            }}
          >
            <div className="modal-box polished-modal missing-dialog-box">
              <header className="missing-dialog-header">
                <div>
                  <h2 id={titleId}>
                    {selected?.title} <span>{selected && movieYear(selected)}</span>
                  </h2>
                  {selected && (
                    <p>
                      {library(selected.libraryKey)} · {managerUrl
                        ? (
                          <a
                            className="underline underline-offset-2 hover:text-base-content"
                            href={managerUrl}
                            title={importIssue
                              ? "Open " + importIssue.service + " queue"
                              : undefined}
                            onClick={importIssue ? () => setHandedOff(importIssue.id) : undefined}
                            target="_blank"
                            rel="noreferrer"
                          >
                            {instance(selected.instanceId)}
                            {importIssue && <span aria-hidden="true">↗</span>}
                          </a>
                        )
                        : instance(selected.instanceId)}
                      {selected.stale ? " · Stale audit" : ""}
                      {selected.dismissed ? " · Dismissed" : ""}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-circle btn-ghost"
                  aria-label="Close finding details"
                  onClick={() => dialogRef.current?.close()}
                >
                  <X />
                </button>
              </header>
              {matchFinding && data?.server && (
                <MovieMatchResolution
                  key={matchFinding.id + ":" + matchFinding.movie.evidence.auditedAt}
                  issue={matchFinding}
                  server={data.server}
                  source={source}
                  busy={busy}
                  feedback={status(matchFinding.id)}
                  dismiss={() =>
                    run(matchFinding.id, "Saving…", async () => {
                      await source.dismiss(matchFinding);
                      return matchFinding.title +
                        (matchFinding.dismissed ? " issue restored." : " issue dismissed.");
                    })}
                />
              )}
              {importIssue && data?.server && source.queueImport
                ? (
                  <QueueImportReview
                    key={importIssue.id + ":" + importIssue.lastSeen}
                    row={importIssue}
                    openedQueue={handedOff === importIssue.id}
                    onHandoff={() => setHandedOff(importIssue.id)}
                    server={data.server}
                    load={source.queueImport}
                    library={library(importIssue.libraryKey)}
                    dismiss={dismissButton}
                    check={checkButton}
                    feedback={status(importIssue.id)}
                    busy={busy}
                  />
                )
                : selected && !matchFinding && (
                  <>
                    {selected.type === "queue"
                      ? (
                        <QueueDecision
                          row={selected}
                          library={library(selected.libraryKey)}
                          onHandoff={() => setHandedOff(selected.id)}
                        />
                      )
                      : <FindingDetails row={selected.movie} />}
                    {status(selected.id)}
                    <footer className="incident-dialog-actions">
                      {dismissButton}
                      {handedOff === selected.id ||
                          issuePresentation(selected, library(selected.libraryKey)).action ===
                            "Check again" ||
                          ("movie" in selected &&
                            selected.movie.evidence.diagnosis?.code === "import_recent")
                        ? checkButton
                        : selected.type === "queue"
                        ? (
                          <QueuePrimaryAction
                            row={selected}
                            onHandoff={() => setHandedOff(selected.id)}
                          />
                        )
                        : "movie" in selected && (
                          <MoviePrimaryAction
                            row={selected.movie}
                            onHandoff={() => setHandedOff(selected.id)}
                          />
                        )}
                    </footer>
                  </>
                )}
            </div>
            <form method="dialog" className="modal-backdrop">
              <button type="submit">Close finding details</button>
            </form>
          </dialog>
        </>
      )}
    </div>
  );
}

const issueTypes = [
  [
    "mismatch",
    "Possible movie mismatches",
    "Plex and Radarr may identify the same file as different movies.",
  ],
  [
    "unverified",
    "Needs verification",
    "Queued downloads whose availability in Plex is still unknown.",
  ],
  [
    "queue",
    "Import warnings",
    "All download warnings in Radarr or Sonarr, including titles already in Plex.",
  ],
  ["missing", "Missing movies", "The mapped Plex library doesn’t list the copy Radarr imported."],
  ["metadata", "Metadata", "Compare the movie identifiers recorded by Plex and Radarr."],
  [
    "version",
    "Copy unverified",
    "The movie is in Plex, but the copy managed by Radarr could not be confirmed.",
  ],
  [
    "unable",
    "Inconclusive movie checks",
    "There was too little evidence to confirm whether the file is in Plex.",
  ],
];
const date = (seconds: number) =>
  seconds
    ? new Date(seconds * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" })
    : "Not audited";
const movieYear = (row: Issue) =>
  "movie" in row && row.movie.evidence.movie.year &&
    !row.title.endsWith("(" + row.movie.evidence.movie.year + ")")
    ? row.movie.evidence.movie.year
    : null;
function FindingRow(
  { row, instance, library, onOpen }: {
    row: Issue;
    instance: string;
    library: string;
    onOpen: () => void;
  },
) {
  const movie = "movie" in row ? row.movie : null;
  const finding = movie
    ? findingPresentation(movie).label
    : issuePresentation(row, library).summary.replace(/\.$/, "");
  const tone = movie?.evidence.possiblePlexMovie?.conflictingId
    ? "metadata"
    : row.type === "metadata" && movie && !hasMovieMatchConflict(movie.evidence)
    ? "unable"
    : row.type === "queue" && row.availability !== "missing"
    ? "unable"
    : row.type;
  return (
    <div className={`missing-row is-${row.type}`}>
      <button type="button" className="missing-row-summary" aria-haspopup="dialog" onClick={onOpen}>
        <div className="missing-movie">
          <PosterThumb
            thumb={null}
            src={movie?.posterUrl}
            mediaType={movie
              ? "movie"
              : row.type === "queue" && (!row.members || row.service === "Radarr")
              ? "download"
              : "tv"}
            width={75}
            height={90}
            loading="lazy"
            className="missing-movie-icon"
          />
          <div>
            <div className="missing-movie-title">
              <strong>{row.title}</strong>
              <span>{movieYear(row)}</span>
              {row.stale && <span className="missing-stale-tag">Stale</span>}
              {row.dismissed && <EyeOff aria-label="Dismissed" />}
            </div>
            <span className="missing-movie-source">
              {library}
              <i />
              {instance}
            </span>
          </div>
        </div>
        <div className="missing-finding">
          <span className={`missing-kind is-${tone}`}>
            <span />
            {finding}
          </span>
        </div>
        <time
          className="missing-checked"
          dateTime={new Date(row.lastSeen * 1000).toISOString()}
          title={new Date(row.lastSeen * 1000).toLocaleString()}
        >
          {date(row.lastSeen)}
        </time>
        <ChevronRight className="missing-row-chevron" />
      </button>
    </div>
  );
}
