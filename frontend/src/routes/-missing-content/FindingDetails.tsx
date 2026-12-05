import { ArrowRight, ArrowUpRight, ChevronDown, Clock3, Star } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import type { MissingContentResponse } from "../../../../shared/missingContent.ts";
import { hasMovieMatchConflict } from "../../../../shared/missingContent.ts";
import { PosterThumb } from "../../components/PosterThumb.tsx";
import { findingPresentation } from "./findingPresentation.ts";

const recommendation =
  "Both services point to the same file. Plex found one match for the movie IDs Radarr tracks.";
type Row = MissingContentResponse["rows"][number];
const timestamp = (value: number | null) =>
  value ? new Date(value * 1000).toLocaleString() : "Unknown";
const fileName = (path: string) => path.split(/[\\/]/).pop() || path;
function Identity({ tmdb, imdb }: { tmdb: string[]; imdb: string[] }) {
  return (
    <dl>
      {(["tmdb", "imdb"] as const).map((kind) => (
        <div key={kind}>
          <dt>{kind === "tmdb" ? "TMDB" : "IMDb"}</dt>
          <dd>{(kind === "tmdb" ? tmdb : imdb).join(", ") || "Not provided"}</dd>
        </div>
      ))}
    </dl>
  );
}
export const movieManagerHref = (row: Row) =>
  `/api/tools/missing-content/open/${row.instanceId}/${
    encodeURIComponent(row.libraryKey)
  }/${row.movieId}`;
export type MatchService = "Radarr" | "Plex";
type MatchControls = {
  selected?: MatchService;
  choose?: (service: MatchService) => void;
  resolution?: boolean;
  nextStep?: ReactNode;
  compactComparison?: boolean;
};
function ServiceLink(
  { row, ratingKey, primary = false, onHandoff }: {
    row: Row;
    ratingKey?: string;
    primary?: boolean;
    onHandoff?: () => void;
  },
) {
  const service = ratingKey === undefined ? "Radarr" : "Plex";
  const href = ratingKey === undefined
    ? movieManagerHref(row)
    : `/api/tools/missing-content/plex/${encodeURIComponent(ratingKey)}`;
  return (
    <a
      className={primary ? "btn btn-sm btn-primary" : "missing-evidence-action"}
      onClick={onHandoff}
      href={href}
      target="_blank"
      rel="noreferrer"
      aria-label={primary ? `Open in ${service}` : `Open ${service}`}
    >
      {primary ? `Open in ${service}` : service}
      <ArrowUpRight />
    </a>
  );
}
function primaryRatingKey(row: Row) {
  if (row.evidence.possiblePlexMovie) return row.evidence.possiblePlexMovie.ratingKey;
  const matches = row.evidence.matches;
  return (row.type === "version" ||
      (row.type === "metadata" && !hasMovieMatchConflict(row.evidence))) &&
      matches.length === 1
    ? matches[0].ratingKey
    : undefined;
}

export function MoviePrimaryAction({ row, onHandoff }: { row: Row; onHandoff: () => void }) {
  return <ServiceLink row={row} ratingKey={primaryRatingKey(row)} primary onHandoff={onHandoff} />;
}

function KeyEvidence({ row, selected, choose, resolution }: { row: Row } & MatchControls) {
  const { movie, matches } = row.evidence;
  const match = matches.length === 1 ? matches[0] : null;
  const possible = row.evidence.possiblePlexMovie;
  if (possible) {
    return (
      <div
        className={`missing-key-evidence missing-movie-comparison ${
          possible.conflictingId ? "missing-directional-comparison" : ""
        }`}
      >
        {[{
          label: "Listed in Plex",
          title: possible.title,
          year: possible.year,
          thumb: `/library/metadata/${encodeURIComponent(possible.ratingKey)}/thumb`,
          poster: undefined,
          detail: possible.director ? "Directed by " + possible.director : undefined,
        }, {
          label: "Listed in Radarr",
          title: movie.title,
          year: movie.year,
          poster: row.posterUrl,
          thumb: null,
          detail: undefined,
        }].map((card) => (
          <Fragment key={card.label}>
            {!card.thumb && possible.conflictingId && <ArrowRight aria-hidden="true" />}
            <section className="missing-match-card missing-listing-card">
              <PosterThumb
                thumb={card.thumb}
                src={card.poster}
                mediaType="movie"
                width={144}
                height={216}
                className="missing-match-poster"
              />
              <div className="missing-listing-info">
                <span className="missing-evidence-label">{card.label}</span>
                <h4>{card.title}</h4>
                {card.year && <small>{card.year}</small>}
                {card.detail && <span className="missing-listing-note">{card.detail}</span>}
                {!card.thumb && movie.imdb && /^tt\d+$/.test(movie.imdb) && (
                  <div className="missing-listing-note">
                    <a
                      className="missing-evidence-action"
                      href={`https://www.imdb.com/title/${movie.imdb}/`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      IMDb listing <ArrowUpRight />
                    </a>
                  </div>
                )}
              </div>
            </section>
          </Fragment>
        ))}
      </div>
    );
  }
  if (row.type === "metadata" && match) {
    const differences = (["tmdb", "imdb"] as const).filter((kind) =>
      movie[kind] && !match[kind].includes(movie[kind]!)
    );
    return (
      <div className="missing-key-evidence missing-movie-comparison">
        {(["Radarr", "Plex"] as const).map((service) => {
          const plex = service === "Plex";
          return (
            <section
              key={service}
              aria-label={service + " movie match"}
              className="missing-match-card"
            >
              <PosterThumb
                thumb={plex
                  ? `/library/metadata/${encodeURIComponent(match.ratingKey)}/thumb`
                  : null}
                src={plex ? undefined : row.posterUrl}
                mediaType="movie"
                width={144}
                height={216}
                className="missing-match-poster"
              />
              <div>
                <div className="missing-match-service">
                  <span className="missing-evidence-label">{service}</span>
                  {!plex && choose && (
                    <span className="tooltip tooltip-bottom" data-tip={recommendation}>
                      <button
                        type="button"
                        className="missing-recommendation"
                        aria-label={"Recommended match. " + recommendation}
                      >
                        <Star aria-hidden="true" />
                      </button>
                    </span>
                  )}
                </div>
                <h4>{plex ? match.title : movie.title}</h4>
                {!plex && movie.year && <small>{movie.year}</small>}
                <div className="missing-match-links">
                  {differences.flatMap((kind) => {
                    const ids = plex ? match[kind] : [movie[kind]!];
                    return ids.filter((id) =>
                      kind === "imdb" ? /^tt\d+$/.test(id) : /^\d+$/.test(id)
                    ).map((id) => (
                      <a
                        key={kind + id}
                        className="missing-evidence-action"
                        target="_blank"
                        rel="noreferrer"
                        href={kind === "imdb"
                          ? `https://www.imdb.com/title/${id}/`
                          : `https://www.themoviedb.org/movie/${id}`}
                      >
                        {kind === "imdb" ? "IMDb" : "TMDB"} listing{ids.length > 1 && ` (${id})`}
                        <ArrowUpRight />
                      </a>
                    ));
                  })}
                  {((resolution && plex) || (!resolution && (row.stale ||
                    (plex
                      ? primaryRatingKey(row) !== match.ratingKey
                      : !!primaryRatingKey(row))))) &&
                    <ServiceLink row={row} ratingKey={plex ? match.ratingKey : undefined} />}
                </div>
                {choose && (
                  <label className="missing-match-choice">
                    <input
                      type="radio"
                      name="desired-match"
                      checked={selected === service}
                      onChange={() => choose(service)}
                    />Use {service} match
                  </label>
                )}
              </div>
            </section>
          );
        })}
      </div>
    );
  }
  if (matches.length > 1) {
    return (
      <div className="missing-key-evidence missing-candidate-list">
        <div className="missing-evidence-heading">
          <span className="missing-evidence-label">Radarr</span>
          {(row.stale || primaryRatingKey(row)) && <ServiceLink row={row} />}
        </div>
        <span className="missing-evidence-label">Plex matches</span>
        {matches.slice(0, 3).map((candidate) => (
          <a
            key={candidate.ratingKey}
            className="missing-match-link"
            target="_blank"
            rel="noreferrer"
            href={`/api/tools/missing-content/plex/${encodeURIComponent(candidate.ratingKey)}`}
          >
            {candidate.title}
            <ArrowUpRight />
          </a>
        ))}
        {matches.length > 3 && (
          <p className="missing-service-title">
            Showing 3 of {matches.length} matches. See Technical details for the rest.
          </p>
        )}
      </div>
    );
  }
  return (
    <dl className="missing-key-evidence missing-key-facts">
      <div>
        <dt>Radarr file</dt>
        <dd className="missing-fact-action">
          <span>{movie.path ? fileName(movie.path) : "File details unavailable"}</span>
          {(row.stale || primaryRatingKey(row)) && <ServiceLink row={row} />}
        </dd>
      </div>
      {row.type === "version" && match
        ? (
          <div>
            <dt>Plex file</dt>
            <dd className="missing-fact-action">
              <span>
                {match.paths.length ? match.paths.map(fileName).join(" · ") : "Path not provided"}
              </span>
              {(row.stale || primaryRatingKey(row) !== match.ratingKey) && (
                <ServiceLink row={row} ratingKey={match.ratingKey} />
              )}
            </dd>
          </div>
        )
        : (
          <div>
            <dt>Plex match</dt>
            <dd className="missing-fact-action">
              <span>{match ? match.title : "Librarian couldn’t identify the Plex entry"}</span>
              {match && (row.stale || primaryRatingKey(row) !== match.ratingKey) && (
                <ServiceLink row={row} ratingKey={match.ratingKey} />
              )}
            </dd>
          </div>
        )}
    </dl>
  );
}
export function FindingDetails({ row, ...controls }: { row: Row } & MatchControls) {
  const view = findingPresentation(row);
  const { movie, matches } = row.evidence;
  const informational = row.type === "metadata" && !hasMovieMatchConflict(row.evidence);
  const collapseComparison = informational || controls.compactComparison;
  return (
    <div className={`missing-evidence missing-detail is-${row.type}`}>
      {row.stale && (
        <p className="missing-stale-notice">
          <Clock3 />Saved evidence from an earlier audit. Sync Librarian before acting on it.
        </p>
      )}
      {!informational && !row.evidence.possiblePlexMovie && !controls.resolution && (
        <div className="missing-next-step">
          <h3>Next step</h3>
          <p>{view.nextStep}</p>
        </div>
      )}
      <div className="missing-evidence-intro">
        <div>
          <h3 className="missing-problem-title">
            {controls.compactComparison ? "Same title, different movie IDs" : view.headline}
          </h3>
          <p>
            {controls.compactComparison
              ? view.explanation
              : controls.resolution
              ? view.summary
              : view.explanation}
          </p>
        </div>
      </div>
      {informational && <p className="missing-candidate-step">{view.nextStep}</p>}
      {!collapseComparison && <KeyEvidence row={row} {...controls} />}
      {controls.nextStep}
      {row.evidence.possiblePlexMovie && (
        <div className="missing-next-step missing-candidate-step">
          <h3>Next step</h3>
          <p>{view.nextStep}</p>
        </div>
      )}
      <div className="missing-detail-footer">
        <details className="missing-technical">
          <summary>
            Technical details<ChevronDown />
          </summary>
          <div className="incident-record">
            {collapseComparison && <KeyEvidence row={row} resolution />}
            <section>
              <h3>Catalog check</h3>
              <p>{row.evidence.reason}</p>
              {controls.resolution && !controls.compactComparison && <p>{view.explanation}</p>}
              <dl>
                <div>
                  <dt>First seen</dt>
                  <dd>{timestamp(row.firstSeen)}</dd>
                </div>
                <div>
                  <dt>Last checked</dt>
                  <dd>{timestamp(row.lastSeen)}</dd>
                </div>
              </dl>
            </section>
            <section>
              <h3>Radarr file</h3>
              <dl>
                <div>
                  <dt>File path</dt>
                  <dd>
                    <code>{movie.path ?? "Path not provided"}</code>
                  </dd>
                </div>
                <div>
                  <dt>Comparison path</dt>
                  <dd>
                    {row.evidence.comparablePath && row.evidence.comparablePath === movie.path
                      ? "Same as file path"
                      : row.evidence.comparablePath
                      ? <code>{row.evidence.comparablePath}</code>
                      : "Trusted file comparison unavailable"}
                  </dd>
                </div>
              </dl>
              <Identity
                tmdb={movie.tmdb ? [movie.tmdb] : []}
                imdb={movie.imdb ? [movie.imdb] : []}
              />
              <dl>
                <div>
                  <dt>Radarr movie ID</dt>
                  <dd>{row.movieId}</dd>
                </div>
                <div>
                  <dt>Radarr file ID</dt>
                  <dd>{movie.fileId ?? "Unknown"}</dd>
                </div>
                <div>
                  <dt>Imported</dt>
                  <dd>{timestamp(movie.importedAt)}</dd>
                </div>
                <div>
                  <dt>Queue</dt>
                  <dd>{row.evidence.pending ? "Pending" : "No pending entry"}</dd>
                </div>
              </dl>
            </section>
            <section>
              <h3>Plex matches</h3>
              {!matches.length && <p>No catalog entry matched by movie ID or verified path.</p>}
              {matches.map((match) => (
                <div key={match.ratingKey}>
                  <a
                    className="missing-match-link"
                    target="_blank"
                    rel="noreferrer"
                    href={`/api/tools/missing-content/plex/${encodeURIComponent(match.ratingKey)}`}
                  >
                    {match.title}
                    <ArrowUpRight />
                  </a>
                  <Identity tmdb={match.tmdb} imdb={match.imdb} />
                  <p className="missing-service-title">Plex ID: {match.ratingKey}</p>
                  {match.paths.map((path) => <code key={path}>{path}</code>)}
                </div>
              ))}
            </section>
          </div>
        </details>
      </div>
    </div>
  );
}
