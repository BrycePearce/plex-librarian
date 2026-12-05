import type { Issue } from "../../../../shared/missingIncidents.ts";
import { findingPresentation } from "./findingPresentation.ts";

export function issuePresentation(row: Issue, library: string) {
  if (row.stale) {
    return {
      summary: "This issue needs a fresh check. The saved result may be stale.",
      action: "Check again",
    };
  }
  if ("movie" in row) {
    return {
      summary: row.type === "missing"
        ? `Plex doesn’t list Radarr’s copy in ${library}.`
        : findingPresentation(row.movie).summary,
      action: "See what to check",
    };
  }
  if (row.availability === "available") {
    return {
      summary: row.service === "Radarr"
        ? "Already in Plex · Radarr import pending."
        : "All expected episodes are in Plex.",
      action: "Review queue",
    };
  }
  if (row.availability !== "missing") {
    return {
      summary: row.service === "Radarr"
        ? "Movie availability in Plex is unverified."
        : "Episode availability in Plex is unverified.",
      action:
        row.showLookup?.status === "found" && !row.showLookup.stale && row.showLookup.ratingKey
          ? "Open in Plex"
          : "Review queue",
    };
  }
  if (row.service === "Radarr") {
    return {
      summary: `Missing from ${
        row.libraryKey ? library : "mapped Plex libraries"
      } · Radarr import pending.`,
      action: "See import steps",
    };
  }
  const missing = row.catalog?.missing ?? [];
  const episode = missing.length === 1 ? /^S(\d+)E(\d+)$/i.exec(missing[0]) : null;
  const subject = episode && row.title.endsWith(" · Season " + Number(episode[1]))
    ? "Episode " + Number(episode[2])
    : !missing.length
    ? "Episodes"
    : missing.length <= 3
    ? missing.join(", ")
    : missing.length + " episodes";
  return {
    summary: subject + (missing.length === 1 ? " is" : " are") + " missing from this show in Plex.",
    action: row.searchEpisode
      ? "See search steps"
      : row.checkOnly || row.progress && !row.progress.outstanding?.length
      ? "Check again"
      : "See import steps",
  };
}
