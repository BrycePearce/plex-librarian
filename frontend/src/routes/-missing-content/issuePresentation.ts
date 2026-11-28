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
        ? `Radarr has a file. Plex didn’t find the movie in ${library}.`
        : findingPresentation(row.movie).summary,
      action: "See what to check",
    };
  }
  if (row.showLookup?.stale) {
    return {
      summary: "Plex availability is unverified. The last global check was incomplete.",
      action: "See how to add the files",
    };
  }
  if (row.showLookup?.status === "found") {
    return {
      summary: "Download finished, but it’s stuck in Sonarr.",
      action: "Open in Plex",
    };
  }
  if (row.showLookup?.status === "ambiguous") {
    return {
      summary: "Several shows match this title and year in Plex. Episodes unverified.",
      action: "See how to add the files",
    };
  }
  if (row.showLookup?.status === "unmatched") {
    return {
      summary: "Download stuck in Sonarr. Plex couldn’t find a show with this title and year.",
      action: "See how to add the files",
    };
  }
  if (row.catalog && !row.catalog.missing.length) {
    return {
      summary: "All expected episodes are in this show in Plex.",
      action: "Check again",
    };
  }
  if (row.catalog?.missing.length) {
    const missing = row.catalog.missing;
    if (
      !row.progress && !row.checkOnly && !row.catalog.available.length &&
      missing.length === row.members
    ) {
      return {
        summary: missing.length === 1
          ? "Stuck in Sonarr · 1 episode missing in Plex."
          : `Stuck in Sonarr · ${missing.length} episodes missing in Plex.`,
        action: "See import steps",
      };
    }
    const episode = missing.length === 1 ? /^S(\d+)E(\d+)$/i.exec(missing[0]) : null;
    const subject = episode && row.title.endsWith(" · Season " + Number(episode[1]))
      ? "Episode " + Number(episode[2])
      : missing.length <= 3
      ? missing.join(", ")
      : missing.length + " episodes";
    return {
      summary: subject + (missing.length === 1 ? " is" : " are") +
        " missing from this show in Plex.",
      action: row.searchEpisode
        ? "See search steps"
        : row.progress && !row.progress.outstanding?.length || row.checkOnly
        ? "Check again"
        : "See import steps",
    };
  }
  const { progress, service, members } = row;
  if (progress?.outstanding?.length) {
    const remaining = progress.outstanding;
    const number = /^S\d+E(\d+)$/i.exec(remaining[0])?.[1];
    const subject = remaining.length === 1
      ? number ? "episode " + Number(number) : remaining[0]
      : remaining.length + " episodes";
    return {
      summary: `Sonarr hasn’t confirmed adding ${subject} to your library.`,
      action: row.searchEpisode
        ? "See search steps"
        : row.checkOnly
        ? "Check again"
        : "See import steps",
    };
  }
  if (progress?.waiting.length) {
    const count = progress.waiting.length;
    return {
      summary: `${count} of ${progress.available.length + count} episodes ${
        count === 1 ? "is" : "are"
      } still waiting for Plex.`,
      action: "Check again",
    };
  }
  if (row.checkOnly) {
    return {
      summary: "Queue warning cleared. Plex availability is unverified.",
      action: "Check again",
    };
  }
  if (progress) {
    return {
      summary: "Episodes verified in Plex. The queue still needs a check.",
      action: "Check again",
    };
  }
  return {
    summary: `Download finished, but it’s stuck in ${service}.`,
    action: members ? "See import steps" : "See how to add the files",
  };
}
