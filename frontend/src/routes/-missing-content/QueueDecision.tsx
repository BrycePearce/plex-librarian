import { copyText } from "../../lib/copyText.ts";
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

export function QueueDecision({ row, library, busy, run, onHandoff }: {
  row: QueueIssue;
  library: string;
  busy: boolean;
  run: (message: string, work: () => Promise<string>) => void;
  onHandoff: () => void;
}) {
  const { progress } = row;
  const view = issuePresentation(row, library);
  const titleMismatch = !row.stale && !row.checkOnly && !row.progress && row.service === "Sonarr" &&
    row.members > 0 && /title mismatch/i.test(row.warning);
  const guided = view.action !== "Check again";
  return (
    <div className="missing-evidence missing-detail">
      <div className="missing-next-step">
        {row.showLookup && !row.stale && <p>{view.summary}</p>}
        {guided && !row.members && !row.showLookup && (
          <>
            <h3>Why this download is stuck</h3>
            <p>
              {row.service} needs to know {row.service === "Sonarr"
                ? "which show these files belong to"
                : "which movie this file belongs to"}{" "}
              before it can add the download to your library for Plex to find.
            </p>
          </>
        )}
        <h3>{titleMismatch ? view.summary.replace(/\.$/, "") : "Next step"}</h3>
        {titleMismatch && (
          <p className="missing-import-reason">
            Sonarr couldn’t match the download title to the show, so it didn’t add these files to
            your library for Plex to find.
          </p>
        )}
        <p>
          {row.stale
            ? "Refresh the saved check before acting on this release."
            : view.action === "Open in Plex"
            ? "Open the show in Plex to see which episodes are there. If any are missing, use Manual Import in the Sonarr queue to add this download."
            : guided
            ? row.instruction
            : view.summary}
        </p>
        {!row.stale && !guided && (!row.catalog || row.catalog.missing.length > 0) &&
          !!progress?.waiting.length && (
          <p>In Plex, run Scan Library Files on {library}, then check again.</p>
        )}
        {guided && (
          <div className="incident-handoff">
            {view.action === "Open in Plex" && (
              <a
                className="btn btn-sm btn-ghost"
                href={row.managerUrl}
                onClick={onHandoff}
                target="_blank"
                rel="noreferrer"
              >
                Open Sonarr queue ↗
              </a>
            )}
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              disabled={busy}
              onClick={(event) => {
                const trigger = event.currentTarget;
                return run("Copying…", async () => {
                  await copyText(row.release, trigger);
                  return "Release name copied.";
                });
              }}
            >
              Copy release name
            </button>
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
              {row.warning && (
                <dl>
                  <div>
                    <dt>Queue warning</dt>
                    <dd>{row.warning}</dd>
                  </div>
                </dl>
              )}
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
