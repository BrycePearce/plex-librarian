/// <reference lib="dom" />
import { useState } from "react";
import type { HistoricalDownloadPreview } from "../../../../shared/historicalDownloads.ts";
import type { DeletionOperation } from "../../../../shared/types.ts";

const PAGE_SIZE = 50;
type Outcome = NonNullable<DeletionOperation["historicalDownloads"]>[number];

function outcomeLabel(status: Outcome["status"]) {
  switch (status) {
    case "success":
      return "Deleted locally";
    case "already_absent":
      return "Already absent";
    case "handled_by_qb":
      return "Handled by qBittorrent";
    case "skipped":
    case "changed":
    case "failed":
    case "uncertain":
      return "Needs review";
    default:
      return status.replaceAll("_", " ");
  }
}

function OutcomeGroups({ outcomes }: { outcomes: Outcome[] }) {
  const groups = new Map<
    string,
    { folder: string; label: string; reason: string; files: string[] }
  >();
  for (const outcome of outcomes) {
    const split = outcome.path.lastIndexOf("/") + 1;
    const folder = outcome.path.slice(0, split);
    const label = outcomeLabel(outcome.status);
    const reason = historicalOutcomeDescription(outcome);
    const key = JSON.stringify([folder, label, reason]);
    const group = groups.get(key) ?? { folder, label, reason, files: [] };
    group.files.push(outcome.path.slice(split));
    groups.set(key, group);
  }
  return (
    <div className="space-y-2">
      {Array.from(
        groups,
        ([key, group]) => (
          <details key={key} className="rounded-box border border-base-300 bg-base-100 px-3 py-2">
            <summary className="cursor-pointer text-sm">
              <span
                className={`font-semibold ${group.label === "Needs review" ? "text-warning" : ""}`}
              >
                {group.label}
              </span>
              <span className="ml-2 text-base-content/70">
                {group.files.length} {group.files.length === 1 ? "file" : "files"}
              </span>
              <span className="mt-1 block font-mono text-xs [overflow-wrap:anywhere]">
                {group.folder}
              </span>
            </summary>
            {group.reason !== group.label && <p className="mt-2 text-sm">{group.reason}</p>}
            <ul className="mt-2 divide-y divide-base-300 border-t border-base-300">
              {group.files.map((file, i) => (
                <li key={i} className="py-2 font-mono text-xs [overflow-wrap:anywhere]">{file}</li>
              ))}
            </ul>
          </details>
        ),
      )}
    </div>
  );
}

export function historicalOutcomeDescription(
  outcome: NonNullable<DeletionOperation["historicalDownloads"]>[number],
): string {
  if (outcome.status === "handled_by_qb") {
    return "Handled by qBittorrent — selected job removal confirmed";
  }
  if (outcome.status === "success") return "Deleted locally";
  if (outcome.status === "already_absent") return "Already absent";
  if (
    outcome.status === "skipped" &&
    outcome.reason ===
      "The reviewed historical path is absent, changed, retained or could not be verified"
  ) {
    return "Skipped before local deletion. This older result did not record which check failed. Check whether the exact download path still exists and whether a download job owns it.";
  }
  const status = ["changed", "skipped", "failed", "uncertain"].includes(outcome.status)
    ? `Needs review (${outcome.status})`
    : outcome.status.replaceAll("_", " ");
  if (outcome.status === "changed" && (!outcome.reason || outcome.reason === "changed")) {
    return "Local cleanup was not performed because verification no longer matched. This older result did not record which check failed; it does not establish whether the file remains. Check the service outcomes.";
  }
  return status +
    (outcome.reason && outcome.reason !== outcome.status ? ` — ${outcome.reason}` : "");
}
/** Bound rendered rows without dropping any path from the review or consent scope. */
export function HistoricalDownloadPaths(
  props:
    | { preview: HistoricalDownloadPreview; exclusionsOnly?: boolean }
    | { outcomes: NonNullable<DeletionOperation["historicalDownloads"]> },
) {
  const exclusionsOnly = "exclusionsOnly" in props && props.exclusionsOnly;
  const preview = "preview" in props ? props.preview : undefined;
  const outcomes = "outcomes" in props ? props.outcomes : undefined;
  const [open, setOpen] = useState(!!outcomes);
  const [page, setPage] = useState(0);
  const total = preview
    ? preview.candidates.length + preview.skipped.length + (preview.handled?.length ?? 0)
    : outcomes!.length;
  const currentPage = Math.min(page, Math.max(0, Math.ceil(total / PAGE_SIZE) - 1));
  const start = currentPage * PAGE_SIZE;
  const end = Math.min(total, start + PAGE_SIZE);
  const rows = [];
  if (open && preview) {
    for (let i = start; i < end; i++) {
      const candidate = preview?.candidates[i];
      const skipped = preview?.skipped[i - preview.candidates.length];
      const handled = preview?.handled?.[i - preview.candidates.length - preview.skipped.length];
      rows.push(
        <div key={i} className="break-all">
          <p>
            {candidate
              ? `${candidate.path} · ${candidate.ownerCount} episode owners`
              : handled
              ? `${handled.source}: Covered by selected qBittorrent action; removal not yet confirmed`
              : `${skipped!.source}: ${skipped!.reason}`}
          </p>
          {skipped?.details && (
            <details>
              <summary>Technical details</summary>
              <pre className="whitespace-pre-wrap">{skipped.details}</pre>
            </details>
          )}
        </div>,
      );
    }
  }
  return (
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer py-1 text-sm font-medium">
        {exclusionsOnly
          ? "Download paths not included"
          : preview
          ? "Review exact paths and coverage"
          : "File outcomes"}
      </summary>
      {open && (
        <>
          <p className="my-2 text-xs text-base-content/70">
            {preview && !exclusionsOnly
              ? `Consent includes all ${preview.candidates.length} listed paths. `
              : ""}
            {total ? start + 1 : 0}–{end} of {total} paths shown.
          </p>
          {outcomes ? <OutcomeGroups outcomes={outcomes.slice(start, end)} /> : rows}
          {total > PAGE_SIZE && (
            <div className="flex gap-2">
              <button
                type="button"
                className="btn btn-sm"
                disabled={currentPage === 0}
                onClick={() => setPage(currentPage - 1)}
              >
                Previous paths
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={end === total}
                onClick={() => setPage(currentPage + 1)}
              >
                Next paths
              </button>
            </div>
          )}
        </>
      )}
    </details>
  );
}
