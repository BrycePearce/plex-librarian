import { type ReactNode, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowUpRight, EyeOff } from "lucide-react";
import { FindingDetails, type MatchService, movieManagerHref } from "./FindingDetails.tsx";
import type { IssueSource } from "./issueSource.ts";
import type { MovieIssue } from "../../../../shared/missingIncidents.ts";

export function MovieMatchResolution({ issue, server, source, busy, feedback, dismiss }: {
  issue: MovieIssue;
  server: number;
  source: IssueSource;
  busy: boolean;
  feedback: ReactNode;
  dismiss: () => void;
}) {
  const [selected, choose] = useState<MatchService>("Radarr");
  const enabled = !!source.movieMatch && !issue.stale && !issue.dismissed;
  const review = useQuery({
    queryKey: ["movie-match-review", server, issue.id, issue.movie.evidence.auditedAt],
    queryFn: () => source.movieMatch!(server, issue),
    enabled,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const apply = useMutation({
    mutationFn: (fingerprint: string) => source.movieMatch!(server, issue, fingerprint),
    retry: false,
  });
  const result = apply.data ?? review.data;
  const ready = enabled && !apply.isError && result?.status === "ready";
  const waiting = busy || apply.isPending || review.isFetching;
  const manual = !waiting && !issue.dismissed && !issue.stale && !apply.isError &&
    (!enabled || result?.status === "manual" || review.isError || (ready && selected === "Plex"));
  const message = apply.isError
    ? "The update couldn’t be verified. Check the match in Plex."
    : !enabled
    ? "Review the entries in Plex and Radarr, then sync Librarian."
    : apply.isPending
    ? "Updating the match in Plex…"
    : review.isFetching
    ? "Checking both services for this movie file…"
    : ready
    ? selected === "Radarr"
      ? `Plex will use the title, poster, and description for “${issue.movie.evidence.movie.title}” from its own catalog.`
      : "Plex already shows your choice. Open Radarr to check which movie it has assigned to the file."
    : result && result.status !== "ready"
    ? result.message
    : "The match couldn’t be verified. Check the movie and file in Radarr.";
  return (
    <>
      <FindingDetails
        row={issue.movie}
        resolution
        selected={selected}
        choose={ready && !waiting ? choose : undefined}
      />
      <p role="status" className="missing-match-status">{message}</p>
      {feedback}
      <footer className="incident-dialog-actions">
        <button
          type="button"
          className="missing-hide-finding"
          disabled={waiting}
          onClick={dismiss}
        >
          <EyeOff />
          {issue.dismissed ? "Restore issue" : "Dismiss issue"}
        </button>
        {ready && selected === "Radarr" && (
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={waiting}
            onClick={() => apply.mutate(result.fingerprint)}
          >
            Match Plex to Radarr
          </button>
        )}
        {manual && (
          <a
            className="btn btn-sm btn-primary"
            href={movieManagerHref(issue.movie)}
            target="_blank"
            rel="noreferrer"
          >
            Open in Radarr <ArrowUpRight aria-hidden="true" />
          </a>
        )}
        {enabled && !manual && !ready && !waiting && (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              apply.reset();
              void review.refetch();
            }}
          >
            Check match again
          </button>
        )}
      </footer>
    </>
  );
}
