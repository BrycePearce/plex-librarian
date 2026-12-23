import type { Coverage, SeriesDiagnostic } from '../../../../shared/missingIncidents.ts';
import { ArrApiError, SonarrValidationError } from '../../integrations/arr/client.ts';
import { TV_AUDIT_LIMITS } from './tvAuditLimits.ts';
import {
  PlexInventoryError,
  PlexReadError,
  PlexSyncReadTimeout,
  PlexTrackedShowError,
} from '../../integrations/plex/client.ts';

// Never expose provider errors. Only the UI receives a validated series title.
const messages = {
  AUDIT_INTERNAL: 'Series verification failed while processing local evidence.',
  AUDIT_TIMEOUT: `Series verification exceeded its ${TV_AUDIT_LIMITS.seconds}-second time limit.`,
  AUDIT_CANCELLED: 'The sync was cancelled during series verification.',
  AUDIT_SUPERSEDED: 'The library configuration or audit changed during verification.',
  SERIES_LIMIT:
    `More than ${TV_AUDIT_LIMITS.series} series need verification. Review outstanding Sonarr queue warnings.`,
  RELEASE_LIMIT:
    `More than ${TV_AUDIT_LIMITS.releasesPerSeries} releases need verification for this series.`,
  REQUEST_LIMIT:
    `Series verification exceeded the limit of ${TV_AUDIT_LIMITS.comparisonRequests} Sonarr comparison requests.`,
  PLEX_INVENTORY_READ: 'Could not read the show or episode inventory from Plex.',
  PLEX_RESPONSE_EMPTY: 'Plex returned an empty inventory response.',
  PLEX_RESPONSE_LIMIT: 'The Plex inventory response exceeded the page size limit.',
  PLEX_RESPONSE_INVALID: 'Plex returned invalid JSON while reading the series inventory.',
  PLEX_READ_TIMEOUT: 'Plex timed out while reading the series inventory.',
  PLEX_SHOW_MISSING:
    'No show in this Plex library matches the Sonarr TVDB ID. Check the library mapping and show match.',
  PLEX_SHOW_AMBIGUOUS:
    'Multiple shows in this Plex library match the Sonarr TVDB ID. Check for duplicate matches.',
  PLEX_SHOW_IDENTITY: 'The Plex show did not match the expected library or TVDB identity.',
  PLEX_EPISODE_BUDGET: `The tracked shows exceed the ${
    TV_AUDIT_LIMITS.episodes.toLocaleString('en-US')
  }-episode verification limit.`,
  PLEX_PAGE_INCOMPLETE:
    'Plex returned an incomplete or inconsistent episode page. Run another sync.',
  PLEX_EPISODE_UNRELATED: 'Plex returned an episode outside the expected show or library.',
  PLEX_EPISODE_DETAILS:
    'Plex episode details were incomplete or inconsistent with the show listing. Refresh the show metadata and sync again.',
  PLEX_ITEM_INVALID: 'Plex returned an invalid item identity.',
  PLEX_GUID_INVALID:
    'Plex returned a malformed external ID. Check the match and refresh metadata in Plex.',
  PLEX_MEDIA_INVALID: 'Plex returned a malformed media or file part record.',
  PLEX_ITEM_REPEATED:
    'Plex returned the same item more than once. Check the series inventory and sync again.',
  PLEX_TVDB_MISSING:
    'Plex did not provide a valid TVDB episode ID. Check the episode match and refresh metadata in Plex.',
  PLEX_TVDB_CONFLICT: 'Plex returned multiple TVDB IDs for one item. Check its match in Plex.',
  PLEX_EPISODE_INVALID: 'Plex episode numbering or parent information is missing or invalid.',
  PLEX_EPISODE_DUPLICATE: 'Multiple Plex episodes have the same TVDB ID.',
  PLEX_MEDIA_INCOMPLETE:
    'Plex could not confirm an accessible media file for this episode. Check all file parts.',
  PLEX_NUMBERING_CONFLICT:
    'Plex and Sonarr disagree on episode numbering or TVDB identity. Check episode ordering in both services.',
  SONARR_IDENTITY_READ: 'Could not read the series identity from Sonarr.',
  SONARR_SERIES_IDENTITY: 'The Sonarr series identity is invalid or conflicts with another series.',
  SONARR_SNAPSHOT_READ: 'Could not read the Sonarr episode and file inventory.',
  SONARR_SNAPSHOT_INVALID: 'Sonarr returned an invalid episode or file inventory.',
  SONARR_SNAPSHOT_LIMIT: 'The Sonarr episode or file inventory exceeded the record limit.',
  SONARR_EPISODE_INVALID: 'Sonarr returned incomplete or conflicting episode identities.',
  SONARR_FILE_INVALID: 'Sonarr returned incomplete or conflicting episode file records.',
  SONARR_FILE_MISSING:
    'A Sonarr episode references a file missing from its inventory. Rescan the series in Sonarr.',
  SONARR_RESPONSE_LIMIT: 'The Sonarr response exceeded the size limit.',
  SONARR_RESPONSE_INVALID: 'Sonarr returned an empty or invalid response.',
  SONARR_HISTORY_READ: 'Could not read import history from Sonarr.',
  SONARR_HISTORY_INVALID: 'Sonarr returned an invalid import history.',
  SONARR_HISTORY_LIMIT: `Sonarr import history exceeded ${
    TV_AUDIT_LIMITS.historyPerSeries.toLocaleString('en-US')
  } records.`,
  SONARR_HISTORY_CONFLICT: 'Sonarr import history links this episode to a different series.',
  SONARR_TVDB_MISSING: 'Sonarr did not provide a TVDB ID for this episode.',
  FILE_OWNERSHIP_CONFLICT:
    'Plex and Sonarr assign the same file to different episodes. Check file mappings.',
  FILE_OWNERSHIP_UNKNOWN: 'The mapped file could not be linked to the expected Plex episode.',
  RELEASE_CHANGED:
    'A tracked release includes an episode no longer listed for this series in Sonarr.',
  RELEASE_INCOMPLETE:
    'Some episodes in a tracked release could not be verified. Check Sonarr release membership and episode TVDB IDs.',
} as const;

type Code = keyof typeof messages;
interface EpisodeContext {
  ratingKey?: string;
  episodeId?: number;
  season?: number;
  episode?: number;
}
export class TvAuditError extends Error {
  constructor(readonly code: Code, readonly details: EpisodeContext = {}) {
    super(messages[code]);
  }
}

// ArrClient preserves typed ArrApiErrors across its transport boundary.
export class SeriesRequestLimit extends ArrApiError {
  constructor() {
    super(messages.REQUEST_LIMIT);
  }
}

export interface TvAuditContext {
  stage:
    | 'AUDIT_INTERNAL'
    | 'PLEX_INVENTORY_READ'
    | 'SONARR_IDENTITY_READ'
    | 'SONARR_SNAPSHOT_READ'
    | 'SONARR_HISTORY_READ';
  series?: { id: number; tvdbId?: number; title?: string };
}

function seriesTitle(title?: string) {
  const name = title?.trim();
  // Keep provider text single-line and bounded. Reject paths, URLs and credentials.
  if (
    !name || name.length > 200 ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|:\/\/|\\|(?:^|\s)\/|\b(?:apikey|api_key|x-plex-token|token|password)\s*[:=]/iu
      .test(name)
  ) {
    return undefined;
  }
  return name;
}

// The same column also holds plain-text warnings from older versions and interrupted syncs.
export function seriesCoverage(reason: string): Pick<Coverage, 'reason' | 'seriesDiagnostic'> {
  if (!reason.startsWith('{')) return { reason };
  try {
    const { subject, message, identifiers, retained } = JSON.parse(reason);
    if (
      typeof subject === 'string' && typeof message === 'string' &&
      typeof identifiers === 'string' && typeof retained === 'boolean'
    ) {
      return {
        reason: [subject, message, identifiers, retained && 'Earlier findings retained.'].filter(
          Boolean,
        ).join('\n'),
        seriesDiagnostic: { subject, message, identifiers, retained },
      };
    }
  } catch { /* An unreadable diagnostic cannot establish coverage. */ }
  return { reason: 'Run a library sync for episode verification.' };
}

function numeric(value: unknown, min = 1) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min
    ? value
    : undefined;
}
export function numericPlexKey(value: unknown) {
  return typeof value === 'string' && /^\d{1,16}$/.test(value) ? numeric(Number(value)) : undefined;
}
export function tvDiagnostic(
  error: unknown,
  context: TvAuditContext,
  deadline: AbortSignal,
  cancelled: boolean,
) {
  let code: Code = context.stage;
  let details: EpisodeContext = {};
  if (cancelled) code = 'AUDIT_CANCELLED';
  else if (deadline.aborted) code = 'AUDIT_TIMEOUT';
  else if (error instanceof TvAuditError) {
    code = error.code;
    details = error.details;
  } else if (error instanceof PlexTrackedShowError || error instanceof SonarrValidationError) {
    code = error.code;
    details = error;
  } else if (error instanceof PlexInventoryError) code = error.code;
  else if (error instanceof SeriesRequestLimit) code = 'REQUEST_LIMIT';
  else if (
    error instanceof PlexSyncReadTimeout ||
    (context.stage === 'PLEX_INVENTORY_READ' && error instanceof DOMException &&
      error.name === 'TimeoutError')
  ) code = 'PLEX_READ_TIMEOUT';

  const status = error instanceof ArrApiError || error instanceof PlexReadError
    ? numeric(error.status, 100)
    : undefined;
  const httpStatus = status && status <= 599 ? status : undefined;
  const seriesId = numeric(context.series?.id);
  const tvdbId = numeric(context.series?.tvdbId);
  const episodeId = numeric(details.episodeId);
  const ratingKey = numericPlexKey(details.ratingKey);
  const season = numeric(details.season, 0);
  const episode = numeric(details.episode, 0);
  const subject = [
    seriesId && seriesTitle(context.series?.title),
    season !== undefined && episode !== undefined &&
    'S' + String(season).padStart(2, '0') + 'E' + String(episode).padStart(2, '0'),
  ].filter(Boolean).join(' · ');
  const identifiers = [
    seriesId && 'Sonarr Series ID: ' + seriesId,
    tvdbId && 'TVDB Series ID: ' + tvdbId,
    episodeId && 'Sonarr Episode ID: ' + episodeId,
    ratingKey && 'Plex ID: ' + ratingKey,
    httpStatus && 'HTTP ' + httpStatus,
  ].filter(Boolean).join(' · ');
  const diagnostic: SeriesDiagnostic = {
    subject,
    message: messages[code],
    identifiers,
    retained: code !== 'RELEASE_INCOMPLETE',
  };
  return {
    diagnostic,
    log: {
      code,
      stage: context.stage,
      seriesId,
      tvdbId,
      episodeId,
      ratingKey,
      season,
      episode,
      httpStatus,
    },
  };
}
