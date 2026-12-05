import { type ReactNode, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { PosterThumb } from "../../components/PosterThumb.tsx";
import { ArrowRight, FileVideo } from "lucide-react";
import type { QueueIssue } from "../../../../shared/missingIncidents.ts";
import type { IssueSource } from "./issueSource.ts";
import { QueueDecision } from "./QueueDecision.tsx";

export function QueueImportReview(
  { row, server, load, library, dismiss, check, feedback, busy, openedQueue, onHandoff }: {
    row: QueueIssue;
    server: number;
    load: NonNullable<IssueSource["queueImport"]>;
    library: string;
    dismiss: ReactNode;
    check: ReactNode;
    feedback: ReactNode;
    busy: boolean;
    openedQueue: boolean;
    onHandoff: () => void;
  },
) {
  const [choice, choose] = useState("");
  const review = useQuery({
    queryKey: ["queue-import", server, row.id, row.lastSeen],
    queryFn: () => load(server, row),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const apply = useMutation({
    mutationFn: (fingerprint: string) => load(server, row, fingerprint),
    retry: false,
  });
  const files = review.data?.files ?? [];
  const file = files.length === 1 ? files[0] : files.find((f) => f.path === choice);
  const unmatchedDownload = review.data?.unassigned === true && !review.isError;
  const noTarget = unmatchedDownload || (file && !file.target);
  const titleMismatch = file && /title mismatch/i.test(
    files.length === 1 ? row.warning + " " + file.reason : file.reason,
  );
  const sourceLabel = unmatchedDownload
    ? "Unmatched download"
    : noTarget
    ? "Unmatched file"
    : titleMismatch
    ? "Title mismatch"
    : "Downloaded file";
  const eligible = !!file?.fingerprint && !review.isError && apply.isIdle;
  const recheck = apply.isSuccess || apply.isError || review.isError || openedQueue;
  const message = apply.error?.message ?? apply.data?.message ?? review.error?.message ??
    review.data?.message;
  return (
    <>
      <QueueDecision
        row={row}
        library={library}
        onHandoff={onHandoff}
        review={
          <section className="queue-compare" aria-label="Import review">
            <h3>
              {apply.isSuccess
                ? "Import submitted"
                : noTarget
                ? "Review the unmatched download"
                : "Review the proposed import"}
            </h3>
            {review.isPending && <p role="status">Checking the download in {row.service}…</p>}
            {files.length > 1 && (
              <label>
                Downloaded file
                <select
                  value={choice}
                  onChange={(e) => choose(e.target.value)}
                  disabled={!apply.isIdle}
                >
                  <option value="">Choose a file to review</option>
                  {files.map((f) => <option key={f.path} value={f.path}>{f.path}</option>)}
                </select>
              </label>
            )}
            {(file || unmatchedDownload) && (
              <div className="queue-comparison-pair">
                <section>
                  <small>
                    <FileVideo /> {sourceLabel}
                  </small>
                  <strong title={file?.path}>
                    {file?.path.split(/[\\/]/).pop() || row.release}
                  </strong>
                </section>
                <ArrowRight aria-hidden="true" />
                <section className="queue-proposed-title">
                  {file?.target && (
                    <PosterThumb
                      thumb={null}
                      src={file.posterUrl}
                      mediaType={row.service === "Radarr" ? "movie" : "show"}
                      width={128}
                      height={192}
                      className="queue-proposed-poster"
                    />
                  )}
                  <div>
                    <small>Proposed {row.service === "Radarr" ? "movie" : "episodes"}</small>
                    <strong>{file?.target || "No match assigned"}</strong>
                  </div>
                </section>
              </div>
            )}
            {message ? <p role="status">{message}</p> : file && (
              eligible
                ? (
                  <p>
                    {row.service} proposes this assignment for the queued download.{" "}
                    If the match looks right, choose <strong>Fix import</strong> to ask{" "}
                    {row.service} to import this file as the{" "}
                    {row.service === "Radarr" ? "movie" : "episodes"} shown.
                  </p>
                )
                : <p>{file.reason || "Review the assignment in the manager queue."}</p>
            )}
          </section>
        }
      />
      {feedback}
      <footer className="incident-dialog-actions">
        {dismiss}
        {recheck ? check : file?.fingerprint && !review.isError && (
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={busy || !eligible || review.isFetching}
            onClick={() => apply.mutate(file.fingerprint!)}
          >
            {apply.isPending ? "Submitting…" : "Fix import"}
          </button>
        )}
      </footer>
    </>
  );
}
