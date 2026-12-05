import type { ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import type { QueueIssue } from "../../../../shared/missingIncidents.ts";
import { issuePresentation } from "./issuePresentation.ts";

// Only combine adjacent, consecutive episodes within the same season.
function episodeRanges(episodes: string[]) {
  const ranges: string[] = [];
  let i = 0;
  while (i < episodes.length) {
    const first = episodes[i++];
    const match = /^(S\d+E)(\d+)$/i.exec(first);
    let last = first;
    if (match) {
      let next = Number(match[2]) + 1;
      while (i < episodes.length) {
        const candidate = /^(S\d+E)(\d+)$/i.exec(episodes[i]);
        if (candidate?.[1] !== match[1] || Number(candidate[2]) !== next) break;
        last = episodes[i++];
        next++;
      }
    }
    ranges.push(first === last ? first : first + "–" + last);
  }
  return ranges.join(", ");
}

export function QueueDecision({ row, library, onHandoff, review }: {
  row: QueueIssue;
  library: string;
  review?: ReactNode;
  onHandoff: () => void;
}) {
  const { progress } = row;
  const view = issuePresentation(row, library);
  const titleMismatch = !row.stale && !row.checkOnly && !row.progress && row.service === "Sonarr" &&
    row.members > 0 && /title mismatch/i.test(row.warning);
  const guided = !row.stale && row.availability === "missing" && view.action !== "Check again";
  return (
    <div className="missing-evidence missing-detail">
      <div className="missing-next-step">
        {guided && !row.searchEpisode && !review && (
          <section className="queue-warning">
            <h3>
              {titleMismatch ? view.summary.replace(/\.$/, "") : "Import blocked in " + row.service}
            </h3>
            <p>{row.warning || row.diagnosis}</p>
          </section>
        )}
        {review}
        {(!review || !guided || row.searchEpisode) && (
          <>
            <h3>
              {!row.stale && row.availability !== "missing" ? "Plex availability" : "Next step"}
            </h3>
            <p>
              {row.stale
                ? "Refresh the saved check before acting on this release."
                : row.availability === "available"
                ? row.service === "Radarr"
                  ? "Plex lists this movie with a media file. You can review the pending download in Radarr."
                  : "Plex lists the expected episodes with media files. You can review the download in Sonarr."
                : view.action === "Open in Plex"
                ? "Plex has a show with this title and year. Open it to check the episodes."
                : row.availability !== "missing"
                ? row.service === "Radarr"
                  ? "The Radarr queue has a warning for this release. Check whether the movie is already in Plex."
                  : "Sonarr has a queue warning for this release. Check the expected episodes in Plex."
                : guided
                ? row.instruction
                : view.summary}
            </p>
          </>
        )}
        {!row.stale && row.availability === "missing" && !guided &&
          (!row.catalog || row.catalog.missing.length > 0) &&
          !!progress?.waiting.length && (
          <p>In Plex, run Scan Library Files on {library}, then check again.</p>
        )}
        {view.action === "Open in Plex" && (
          <div className="incident-handoff">
            <a
              className="btn btn-sm btn-ghost"
              href={row.managerUrl}
              onClick={onHandoff}
              target="_blank"
              rel="noreferrer"
            >
              Open Sonarr queue ↗
            </a>
          </div>
        )}
      </div>
      <div className="missing-detail-footer">
        <details className="missing-technical">
          <summary>
            Technical details<ChevronDown />
          </summary>
          <div className="incident-record">
            <section>
              <h3>{row.service} download</h3>
              <code>{row.release}</code>
              <p>{row.diagnosis}</p>
              {row.sharedTvLibraries && (
                <p>
                  Sonarr manages several Plex libraries, so Librarian couldn’t verify which episodes
                  from this release are in Plex.
                </p>
              )}
              {row.warning && !row.diagnosis.includes(row.warning) && <p>{row.warning}</p>}
            </section>
            {(progress || row.catalog) && (
              <section>
                <h3>Episode check</h3>
                <dl>
                  {progress && (
                    <>
                      <div>
                        <dt>Available in Plex ({progress.available.length})</dt>
                        <dd>{episodeRanges(progress.available) || "None verified"}</dd>
                      </div>
                      <div>
                        <dt>Awaiting verification</dt>
                        <dd>{episodeRanges(progress.waiting) || "None"}</dd>
                      </div>
                      {!!progress.elsewhere?.length && (
                        <div>
                          <dt>Other release</dt>
                          <dd>{episodeRanges(progress.elsewhere)}</dd>
                        </div>
                      )}
                    </>
                  )}
                  {row.catalog && (
                    <>
                      <div>
                        <dt>In Plex</dt>
                        <dd>
                          {row.catalog.available.length} of{" "}
                          {row.catalog.available.length + row.catalog.missing.length} episodes
                          {row.catalog.available.length > 0 &&
                            " · " + episodeRanges(row.catalog.available)}
                        </dd>
                      </div>
                      {row.catalog.missing.length > 0 && (
                        <div>
                          <dt>Missing in Plex</dt>
                          <dd>{episodeRanges(row.catalog.missing)}</dd>
                        </div>
                      )}
                    </>
                  )}
                </dl>
              </section>
            )}
            {row.showLookup?.status === "found" && (
              <section>
                <h3>Plex match</h3>
                <p>The title and year matched one show. Individual episodes are unverified.</p>
              </section>
            )}
          </div>
        </details>
      </div>
    </div>
  );
}

export function QueuePrimaryAction({ row, onHandoff }: {
  row: QueueIssue;
  onHandoff: () => void;
}) {
  if (row.showLookup?.status === "found" && !row.showLookup.stale && row.showLookup.ratingKey) {
    return (
      <a
        className="btn btn-sm btn-primary"
        href={"/api/tools/missing-content/plex/" + encodeURIComponent(row.showLookup.ratingKey)}
        target="_blank"
        rel="noreferrer"
      >
        Open in Plex ↗
      </a>
    );
  }
  return (
    <a
      className="btn btn-sm btn-primary"
      href={row.managerUrl}
      target="_blank"
      rel="noreferrer"
      onClick={onHandoff}
    >
      Open {row.service} {row.managerLocation === "Series" ? "series" : "queue"} ↗
    </a>
  );
}
