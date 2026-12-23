import { eq } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import { servers, settings } from '../../db/schema.ts';
import type {
  PlexActiveSession,
  PlexEpisode,
  PlexEpisodeMediaVersion,
  PlexHistoryEntry,
  PlexItem,
  PlexLibrary,
  PlexLibraryLocationEvidence,
  PlexLocalAccount,
  PlexMediaPathPreview,
  PlexMediaStreamSummary,
  PlexMediaTechnicalDetails,
  PlexMediaVersion,
  PlexMediaVersionPathPreview,
  PlexMetadataIdentity,
  PlexRawMetadata,
  PlexSeasonDeletionEpisode,
  PlexTrack,
} from './types.ts';
import { plexProjectedKilobytes } from '../../features/mediaDeletion/radarrSize.ts';
import { buildPlexHeaders } from './headers.ts';
import {
  existingFileParts,
  isFileBackedMedia,
  type PlexRawMedia as RawMedia,
  type PlexRawPart as RawPart,
} from './fileBackedMedia.ts';
import { normalizePlexTimestamp } from './timestamps.ts';
export { buildPlexHeaders, PLEX_CLIENT_PRODUCT, PLEX_TV } from './headers.ts';

const ITEMS_PAGE_SIZE = 300;
export const MAX_PREVIEW_MEDIA_PATHS = 2_000;
// Max concurrent page-fetch requests per library. Override via FETCH_CONCURRENCY env var.
const FETCH_CONCURRENCY = Math.max(1, parseInt(Deno.env.get('FETCH_CONCURRENCY') ?? '', 10) || 8);

// Plex media type IDs used in ?type= filters on /library/sections/:key/all
export const PLEX_TYPE = {
  MOVIE: 1,
  SHOW: 2,
  SEASON: 3,
  EPISODE: 4,
  ARTIST: 8,
  ALBUM: 9,
  TRACK: 10,
} as const;

type PlexRawSession = {
  sessionKey?: string | number;
  ratingKey?: string | number;
  type?: string;
  grandparentRatingKey?: string | number;
  User?: { id?: number | string; title?: string };
  Player?: {
    address?: string;
    publicAddress?: string;
    machineIdentifier?: string;
    uuid?: string;
    title?: string;
    local?: boolean | number | string;
    state?: string;
  };
  Session?: { id?: string; location?: string };
};

function plexBoolean(value: boolean | number | string | undefined): boolean | null {
  if (value === true || value === 1 || value === '1' || value === 'true') return true;
  if (value === false || value === 0 || value === '0' || value === 'false') return false;
  return null;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timeout);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function mapActiveSessions(raw: PlexRawSession[]): PlexActiveSession[] {
  return raw.flatMap((session) => {
    const playerUuid = session.Player?.machineIdentifier ?? session.Player?.uuid ?? null;
    const ratingKey = session.ratingKey == null ? '' : String(session.ratingKey);
    const sessionKey = session.sessionKey == null
      ? session.Session?.id ??
        `${playerUuid ?? `user-${session.User?.id ?? 'unknown'}`}:${ratingKey}`
      : String(session.sessionKey);
    if (!ratingKey) return [];

    const rawState = session.Player?.state;
    const state: PlexActiveSession['state'] = rawState === 'paused'
      ? 'paused'
      : rawState === 'buffering'
      ? 'buffering'
      : 'playing';
    const explicitLocal = plexBoolean(session.Player?.local);
    const isLocal = explicitLocal ??
      (session.Session?.location === 'lan'
        ? true
        : session.Session?.location === 'wan'
        ? false
        : null);
    const parsedAccountId = Number(session.User?.id);

    return [{
      sessionKey,
      ratingKey,
      type: session.type ?? '',
      grandparentRatingKey: session.grandparentRatingKey == null
        ? null
        : String(session.grandparentRatingKey),
      state,
      accountId: Number.isSafeInteger(parsedAccountId) ? parsedAccountId : null,
      username: session.User?.title ?? null,
      playerUuid,
      playerTitle: session.Player?.title ?? null,
      ip: session.Player?.publicAddress ?? session.Player?.address ?? null,
      isLocal,
    }];
  });
}

// Plex reports sizes as 32-bit signed integers. Values 2–4 GB wrap negative and are
// corrected here. Values ≥ 4 GB wrap back to a smaller positive number and cannot be
// recovered — fileSize will be under-reported for those items.
// Result is stored in kilobytes to keep values well within 32-bit range for @db/sqlite.
const normalizeSize = (s: number) => s < 0 ? s + 2 ** 32 : s;

// Sums a single Media entry's own Part sizes — the per-version counterpart to
// extractFileSize's sum across every Media entry on the item.
function sumPartSizes(parts: RawPart[]): number | null {
  const sized = parts.filter((p) => p.size != null);
  if (sized.length === 0) return null;
  const bytes = sized.reduce((acc, p) => acc + normalizeSize(p.size!), 0);
  return Math.round(bytes / 1000);
}

function extractFileSize(item: PlexRawMetadata): number | null {
  return sumPartSizes((item.Media ?? []).flatMap(existingFileParts));
}

function appendMediaPaths(
  metadata: PlexRawMetadata[],
  paths: string[],
  seen: Set<string>,
  limit: number,
  fileSizes?: Record<string, number | null>,
  accessSample?: { value?: { ratingKey: string; mediaId: number; path: string; size: number } },
  versionFiles?: PlexMediaPathPreview['versionFiles'],
): boolean {
  for (const item of metadata) {
    for (const media of item.Media ?? []) {
      for (const part of existingFileParts(media)) {
        // Keep Plex's path byte-for-byte. Normalizing separators or case would corrupt
        // valid Windows/UNC paths and can also merge distinct Linux paths.
        const size = Number.isSafeInteger(part.size) && part.size! > 0 ? part.size! : null;
        if (versionFiles) {
          if (versionFiles.length >= limit) return true;
          if (
            !item.ratingKey || !Number.isSafeInteger(Number(media.id)) || Number(media.id) <= 0 ||
            size === null
          ) {
            throw new Error('Complete Plex version identity is required for deletion');
          }
          versionFiles.push({
            ratingKey: String(item.ratingKey),
            mediaId: Number(media.id),
            path: part.file,
            size,
            ...(item.type === 'episode' && item.grandparentRatingKey &&
                item.librarySectionID != null && Number.isSafeInteger(item.parentIndex) &&
                item.parentIndex! >= 0 && Number.isSafeInteger(item.index) && item.index! > 0
              ? {
                episodeIdentity: {
                  showRatingKey: String(item.grandparentRatingKey),
                  librarySectionId: String(item.librarySectionID),
                  seasonIndex: item.parentIndex!,
                  episodeIndex: item.index!,
                },
              }
              : {}),
          });
        }
        if (seen.has(part.file)) {
          if (fileSizes && fileSizes[part.file] !== size) fileSizes[part.file] = null;
          continue;
        }
        if (paths.length >= limit) return true;
        seen.add(part.file);
        paths.push(part.file);
        if (fileSizes) fileSizes[part.file] = size;
        if (
          accessSample && !accessSample.value && size !== null &&
          Number.isSafeInteger(Number(media.id)) && Number(media.id) > 0 && item.ratingKey
        ) {
          accessSample.value = {
            ratingKey: String(item.ratingKey),
            mediaId: Number(media.id),
            path: part.file,
            size,
          };
        }
      }
    }
  }
  return false;
}

export function extractExternalIds(
  item: Pick<PlexRawMetadata, 'Guid' | 'guid'>,
): { tmdbId: number | null; tvdbId: number | null } {
  const ids = [...(item.Guid ?? []).map((guid) => guid.id), item.guid].filter(
    (value): value is string => typeof value === 'string',
  );

  const findId = (provider: 'tmdb' | 'tvdb'): number | null => {
    for (const raw of ids) {
      const modern = raw.match(new RegExp(`^${provider}://(\\d+)`, 'i'));
      const legacy = raw.match(
        provider === 'tmdb' ? /themoviedb:\/\/(\d+)/i : /thetvdb:\/\/(\d+)/i,
      );
      const match = modern ?? legacy;
      if (match) return Number(match[1]);
    }
    return null;
  };

  return { tmdbId: findId('tmdb'), tvdbId: findId('tvdb') };
}

function mapItems(raw: PlexRawMetadata[]): PlexItem[] {
  return raw.map((item) => {
    const externalIds = extractExternalIds(item);
    return {
      ratingKey: item.ratingKey,
      title: item.title,
      editionTitle: item.editionTitle?.trim() || null,
      type: item.type,
      thumb: item.thumb ?? null,
      addedAt: normalizePlexTimestamp(item.addedAt),
      lastViewedAt: normalizePlexTimestamp(item.lastViewedAt),
      viewCount: item.viewCount ?? 0,
      fileSize: extractFileSize(item),
      duration: item.duration ?? null,
      year: item.year ?? null,
      ...externalIds,
    };
  });
}

type RawStream = NonNullable<NonNullable<RawMedia['Part']>[number]['Stream']>[number];

function asFlag(value: boolean | number | undefined): boolean {
  return value === true || value === 1;
}

function streamSummary(stream: RawStream): PlexMediaStreamSummary {
  return {
    codec: stream.codec ?? null,
    language: stream.languageCode ?? stream.language ?? null,
    channels: stream.channels ?? null,
    channelLayout: stream.channelLayout ?? stream.audioChannelLayout ?? null,
    title: stream.title ?? stream.displayTitle ?? null,
    forced: asFlag(stream.forced),
    default: asFlag(stream.default),
  };
}

function uniqueStreams(streams: PlexMediaStreamSummary[]): PlexMediaStreamSummary[] {
  const seen = new Set<string>();
  return streams.filter((stream) => {
    const key = JSON.stringify(stream);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function technicalDetails(media: RawMedia): PlexMediaTechnicalDetails {
  const parts = existingFileParts(media);
  const streams = parts.flatMap((part) => part.Stream ?? []);
  const videoStream = streams.find((stream) => stream.streamType === 1);
  const dynamicRange = media.videoDynamicRange ?? (
    asFlag(videoStream?.DOVIPresent)
      ? 'Dolby Vision'
      : asFlag(videoStream?.HDR10PlusMetadataPresent)
      ? 'HDR10+'
      : videoStream?.colorTrc?.toLowerCase().includes('2084')
      ? 'HDR'
      : null
  );
  return {
    width: media.width ?? null,
    height: media.height ?? null,
    duration: media.duration ?? null,
    videoProfile: media.videoProfile ?? null,
    videoBitDepth: videoStream?.bitDepth ?? null,
    videoDynamicRange: dynamicRange,
    videoFrameRate: media.videoFrameRate ?? null,
    videoScanType: videoStream?.scanType ?? null,
    audioCodec: media.audioCodec ?? null,
    audioChannels: media.audioChannels ?? null,
    audioProfile: media.audioProfile ?? null,
    audioStreams: uniqueStreams(
      streams.filter((stream) => stream.streamType === 2).map(streamSummary),
    ),
    subtitleStreams: uniqueStreams(
      streams.filter((stream) => stream.streamType === 3).map(streamSummary),
    ),
    streamDetailsAvailable: parts.some((part) => Array.isArray(part.Stream)),
  };
}

function mapMediaVersions(raw: PlexRawMetadata[]): PlexMediaVersion[] {
  return raw
    .filter((item) => item.type === 'movie')
    .flatMap((item) =>
      (item.Media ?? [])
        .filter(isFileBackedMedia)
        .map((m) => ({
          mediaId: m.id,
          itemRatingKey: item.ratingKey,
          videoResolution: m.videoResolution ?? null,
          ...technicalDetails(m),
          bitrate: m.bitrate ?? null,
          videoCodec: m.videoCodec ?? null,
          container: m.container ?? null,
          fileSize: sumPartSizes(existingFileParts(m)),
        }))
    );
}

function mapTracks(raw: PlexRawMetadata[]): PlexTrack[] {
  return raw
    .filter((item) => item.grandparentRatingKey)
    .map((item) => ({
      ratingKey: item.ratingKey,
      artistRatingKey: item.grandparentRatingKey!,
      fileSize: extractFileSize(item),
    }));
}

function mapEpisodes(raw: PlexRawMetadata[]): PlexEpisode[] {
  return raw
    .filter((item) => item.parentRatingKey && item.grandparentRatingKey && item.parentIndex != null)
    .map((item) => ({
      ratingKey: item.ratingKey,
      seasonRatingKey: item.parentRatingKey!,
      showRatingKey: item.grandparentRatingKey!,
      seasonIndex: item.parentIndex!,
      episodeIndex: item.index ?? null,
      seasonTitle: item.parentTitle ?? `Season ${item.parentIndex}`,
      addedAt: normalizePlexTimestamp(item.addedAt),
      lastViewedAt: normalizePlexTimestamp(item.lastViewedAt),
      fileSize: extractFileSize(item),
      duration: item.duration ?? null,
      viewCount: item.viewCount ?? 0,
    }));
}

// Write-time duplicate filter: only episodes whose file-backed Media count is
// already >= 2 ever produce rows here — see episodeMediaVersions in db/schema.ts for
// why. Filtering on the valid count (not raw Media.length) matters: an episode with
// one file-backed version and one malformed or pathless entry must not end up with a
// single-row "duplicate" that the delete route's last-version guard can never resolve.
// Same parent/grandparent/parentIndex requirement as mapEpisodes, deliberately — an
// episode that syncs normally there must not silently fail to surface here too.
// episodeIndex falls back to 0 (display-only miscount, same style as viewCount ?? 0
// below) rather than excluding the episode outright: `index` missing while
// `parentIndex` is present is an edge case with no confirmed real-world trigger, but
// requiring it would mean a genuine duplicate-episode's versions never appear on the
// Duplicates page or stale-table badge with no error indicating why.
function mapEpisodeMediaVersions(raw: PlexRawMetadata[]): PlexEpisodeMediaVersion[] {
  return raw
    .filter((item) => item.parentRatingKey && item.grandparentRatingKey && item.parentIndex != null)
    .flatMap((item) => {
      const validMedia = (item.Media ?? [])
        .filter(isFileBackedMedia);
      if (validMedia.length < 2) return [];
      return validMedia.map((m) => ({
        mediaId: m.id,
        episodeRatingKey: item.ratingKey,
        seasonRatingKey: item.parentRatingKey!,
        showRatingKey: item.grandparentRatingKey!,
        episodeTitle: item.title,
        episodeIndex: item.index ?? 0,
        seasonIndex: item.parentIndex!,
        videoResolution: m.videoResolution ?? null,
        ...technicalDetails(m),
        bitrate: m.bitrate ?? null,
        videoCodec: m.videoCodec ?? null,
        container: m.container ?? null,
        fileSize: sumPartSizes(existingFileParts(m)),
      }));
    });
}

export class PlexInventoryError extends Error {
  constructor(
    readonly code: 'PLEX_RESPONSE_EMPTY' | 'PLEX_RESPONSE_LIMIT' | 'PLEX_RESPONSE_INVALID',
    message: string,
  ) {
    super(message);
  }
}

async function readPlexJson<T>(res: Response, maxBytes?: number): Promise<T> {
  if (maxBytes === undefined) return await res.json() as T;
  if (!res.body) {
    throw new PlexInventoryError('PLEX_RESPONSE_EMPTY', 'Plex inventory response has no body');
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0, text = '';
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > maxBytes) {
        throw new PlexInventoryError(
          'PLEX_RESPONSE_LIMIT',
          'Plex inventory page exceeds response budget',
        );
      }
      text += decoder.decode(next.value, { stream: true });
    }
    if (!bytes) {
      throw new PlexInventoryError('PLEX_RESPONSE_EMPTY', 'Plex inventory response has no body');
    }
    try {
      return JSON.parse(text + decoder.decode()) as T;
    } catch {
      throw new PlexInventoryError(
        'PLEX_RESPONSE_INVALID',
        'Plex inventory response is not valid JSON',
      );
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export class PlexSyncReadTimeout extends Error {}

export class PlexReadError extends Error {
  constructor(readonly status: number, path: string) {
    super(`Plex ${status}: ${path}`);
  }
}

export class PlexTrackedShowError extends Error {
  readonly ratingKey?: string;
  readonly season?: number;
  readonly episode?: number;

  constructor(
    readonly code:
      | 'PLEX_SHOW_IDENTITY'
      | 'PLEX_EPISODE_BUDGET'
      | 'PLEX_PAGE_INCOMPLETE'
      | 'PLEX_GUID_INVALID'
      | 'PLEX_TVDB_CONFLICT'
      | 'PLEX_TVDB_MISSING'
      | 'PLEX_EPISODE_DETAILS'
      | 'PLEX_EPISODE_UNRELATED',
    item?: PlexRawMetadata,
  ) {
    super(code);
    // Keep provider strings, media paths, and raw records out of audit diagnostics.
    if (typeof item?.ratingKey === 'string' && /^\d{1,19}$/.test(item.ratingKey)) {
      this.ratingKey = item.ratingKey;
    }
    const { parentIndex, index } = item ?? {};
    if (parentIndex !== undefined && Number.isSafeInteger(parentIndex) && parentIndex >= 0) {
      this.season = parentIndex;
    }
    if (index !== undefined && Number.isSafeInteger(index) && index > 0) this.episode = index;
  }
}

// Unlike the general catalog lookup, audit evidence must be unambiguous.
// A legacy episode guid can embed the *show* ID followed by season/episode.
// Only accept an explicit TVDB episode ID from the external Guid list.
export function trackedTvdbId(item: PlexRawMetadata): number | undefined {
  const guids = item.Guid ?? [];
  if (!Array.isArray(guids)) throw new PlexTrackedShowError('PLEX_GUID_INVALID', item);
  const ids = new Set<number>();
  for (const guid of guids) {
    if (typeof guid?.id !== 'string' || !guid.id.trim()) {
      throw new PlexTrackedShowError('PLEX_GUID_INVALID', item);
    }
    if (!/^tvdb:/i.test(guid.id)) continue;
    const id = Number(/^tvdb:\/\/(\d+)$/i.exec(guid.id)?.[1]);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new PlexTrackedShowError('PLEX_GUID_INVALID', item);
    }
    ids.add(id);
  }
  if (item.type === 'show' && typeof item.guid === 'string') {
    const legacy = /^(?:com\.plexapp\.agents\.thetvdb|tvdb):\/\/(\d+)(?:\?.*)?$/i.exec(item.guid);
    if (legacy && Number.isSafeInteger(Number(legacy[1])) && Number(legacy[1]) > 0) {
      ids.add(Number(legacy[1]));
    }
  }
  if (ids.size > 1) throw new PlexTrackedShowError('PLEX_TVDB_CONFLICT', item);
  return ids.values().next().value;
}

export class PlexClient {
  private readonly url: string;

  constructor(
    url: string,
    private readonly token: string,
    private readonly clientId?: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly syncSignal?: AbortSignal,
  ) {
    this.url = url.replace(/\/$/, '');
  }

  get serverUrl(): string {
    return this.url;
  }

  forSync(signal: AbortSignal): PlexClient {
    return new PlexClient(this.url, this.token, this.clientId, this.fetchImpl, signal);
  }

  private async get<T>(
    path: string,
    extraHeaders?: Record<string, string>,
    { signal = this.syncSignal, maxBytes, description = path }: {
      signal?: AbortSignal;
      maxBytes?: number;
      description?: string;
    } = {},
  ): Promise<T> {
    const url = `${this.url}${path}`;
    const headers = { ...extraHeaders, ...buildPlexHeaders(this.clientId, this.token) };
    const timeoutMs = 30_000;
    let lastError: unknown;
    let retriedTimeout = false;
    let delayMs = 0;
    for (let attempt = 1; attempt <= 3; attempt++) {
      signal?.throwIfAborted();
      if (delayMs) await abortableDelay(delayMs, signal);
      const deadline = AbortSignal.timeout(timeoutMs);
      let res: Response | undefined;
      try {
        res = await this.fetchImpl(url, {
          headers,
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        });
        if (res.ok) return await readPlexJson<T>(res, maxBytes);
      } catch (err) {
        signal?.throwIfAborted();
        if (deadline.aborted || (err instanceof DOMException && err.name === 'TimeoutError')) {
          if (!this.syncSignal) throw err;
          const message = `Plex timed out reading ${description} (${
            timeoutMs / 1000
          }s deadline, attempt ${attempt})`;
          if (retriedTimeout || attempt === 3) {
            throw new PlexSyncReadTimeout(message, { cause: err });
          }
          retriedTimeout = true;
          delayMs = 5000 + Math.random() * 5000;
          console.warn(`${message}. Retrying in ${Math.round(delayMs / 1000)}s.`);
          continue;
        }
        // Preserve parse, response-size and body-stream failures.
        if (res) throw err;
        lastError = err;
      }
      if (res) {
        res.body?.cancel();
        lastError = new PlexReadError(res.status, path);
        if (res.status !== 429 && res.status < 500) throw lastError;
      }
      const base = 1000 * 2 ** (attempt - 1);
      delayMs = base + Math.random() * base * 0.5;
    }
    throw lastError;
  }

  private async getBounded<T>(path: string, maxBytes: number, description: string): Promise<T> {
    const response = await this.fetchImpl(`${this.url}${path}`, {
      headers: buildPlexHeaders(this.clientId, this.token),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      response.body?.cancel();
      throw new Error(`Plex ${response.status}: ${path}`);
    }
    if (!response.body) throw new Error(`Plex returned an empty ${description}`);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Plex ${description} exceeded the ${maxBytes}-byte safety limit`);
      }
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      return JSON.parse(new TextDecoder().decode(bytes)) as T;
    } catch {
      throw new Error(`Plex returned malformed ${description}`);
    }
  }

  private async exactMetadata(
    ratingKey: string,
    description = `metadata for item ${ratingKey}`,
  ): Promise<PlexRawMetadata | null> {
    try {
      const data = await this.get<{ MediaContainer: { Metadata?: PlexRawMetadata[] } }>(
        `/library/metadata/${encodeURIComponent(ratingKey)}?includeGuids=1`,
        undefined,
        { description },
      );
      return data.MediaContainer.Metadata?.[0] ?? null;
    } catch (error) {
      if (error instanceof PlexReadError && error.status === 404) return null;
      throw error;
    }
  }

  // Plex can retain a deleted Media entry in the bulk library endpoint after the
  // exact metadata endpoint has stopped reporting it. Reconcile only items that look
  // like duplicate candidates in bulk: this keeps exact metadata authoritative for
  // the feature without turning a full scan into one request per library item.
  private async reconcileDuplicateCandidates(
    page: PlexRawMetadata[],
    libraryKey: string,
    expectedType: 'movie' | 'episode',
    libraryTitle: string,
  ): Promise<PlexRawMetadata[]> {
    const reconciled: Array<PlexRawMetadata | null> = [...page];
    const candidates = page.flatMap((item, index) =>
      item.type === expectedType && (item.Media ?? []).filter(isFileBackedMedia).length >= 2
        ? [{ index, item }]
        : []
    );

    for (let start = 0; start < candidates.length; start += FETCH_CONCURRENCY) {
      const batch = candidates.slice(start, start + FETCH_CONCURRENCY);
      const exactItems = await Promise.all(
        batch.map(({ item }) =>
          this.exactMetadata(
            item.ratingKey,
            `${libraryTitle} duplicate ${expectedType} metadata (item ${item.ratingKey})`,
          )
        ),
      );
      for (let offset = 0; offset < batch.length; offset++) {
        const { index, item: bulkItem } = batch[offset]!;
        const exactItem = exactItems[offset];
        if (exactItem === null) {
          reconciled[index] = null;
          continue;
        }
        if (
          exactItem.ratingKey !== bulkItem.ratingKey || exactItem.type !== expectedType ||
          (exactItem.librarySectionID != null && String(exactItem.librarySectionID) !== libraryKey)
        ) {
          throw new Error(
            `Plex returned conflicting exact metadata for ${expectedType} ${bulkItem.ratingKey}`,
          );
        }
        reconciled[index] = exactItem;
      }
    }

    return reconciled.filter((item): item is PlexRawMetadata => item !== null);
  }

  async libraries(): Promise<PlexLibrary[]> {
    const data = await this.get<{ MediaContainer: { Directory?: PlexLibrary[] } }>(
      '/library/sections',
      undefined,
      { description: 'the library list' },
    );
    return data.MediaContainer.Directory ?? [];
  }

  async libraryLocations(libraryKey: string): Promise<PlexLibraryLocationEvidence> {
    return (await this.libraryLocationReader())(libraryKey);
  }

  /** One bounded, request-scoped snapshot; every requested library is validated separately. */
  async libraryLocationReader(): Promise<(libraryKey: string) => PlexLibraryLocationEvidence> {
    const data = await this.getBounded<{
      MediaContainer?: { Directory?: PlexLibrary[]; size?: number };
    }>(
      // The section detail endpoint returns navigation directories (all, unwatched,
      // etc.). Storage Location records belong to the section listing instead.
      '/library/sections',
      1024 * 1024,
      'library-section response',
    );
    const directories = data.MediaContainer?.Directory;
    if (!Array.isArray(directories)) {
      throw new Error('Plex returned an incomplete library-section listing');
    }
    return (libraryKey) => this.readLibraryLocations(directories, libraryKey);
  }

  private readLibraryLocations(
    directories: PlexLibrary[],
    libraryKey: string,
  ): PlexLibraryLocationEvidence {
    const matches = directories.filter((section) => String(section.key) === libraryKey);
    const sectionLocations = matches[0]?.Location;
    if (matches.length !== 1 || !Array.isArray(sectionLocations)) {
      throw new Error('Plex returned a conflicting library section or omitted its locations');
    }
    if (sectionLocations.length === 0 || sectionLocations.length > 100) {
      throw new Error('Plex library location coverage is empty or exceeds the safety limit');
    }
    const locations = sectionLocations.map((location) => {
      const id = Number(location.id);
      const path = location.path?.trim() ?? '';
      if (!Number.isSafeInteger(id) || id < 0 || !path) {
        throw new Error('Plex returned an incomplete library location');
      }
      return { id, path };
    });
    const folded = new Set(
      locations.map((location) =>
        location.path.replaceAll('\\', '/').replace(/\/+$/, '').toLocaleLowerCase('en-US')
      ),
    );
    if (folded.size !== locations.length) {
      throw new Error('Plex returned case-colliding or duplicate library locations');
    }
    return { libraryKey, locations };
  }

  async hasPlexPass(): Promise<boolean> {
    const data = await this.get<{ MediaContainer: { myPlexSubscription?: number } }>('/');
    return !!data.MediaContainer.myPlexSubscription;
  }

  // Stable per-install identifier for the PMS itself — used to detect when
  // PLEX_URL/PLEX_TOKEN now point at a different server than before.
  async identity(): Promise<string> {
    const data = await this.get<{ MediaContainer: { machineIdentifier: string } }>('/identity');
    return data.MediaContainer.machineIdentifier;
  }

  // Accounts the PMS itself knows about — see PlexLocalAccount above for why this
  // exists (bridging local ids used by webhooks/history to the global ids used by the
  // plex.tv roster). id 0's nameless placeholder is filtered out here so callers never
  // have to remember to skip it.
  async localAccounts(): Promise<PlexLocalAccount[]> {
    const data = await this.get<{
      MediaContainer: {
        size?: number;
        Account?: Array<{ id: number; name?: string }>;
      };
    }>(
      '/accounts',
      undefined,
      { description: 'local account information' },
    );
    const { Account: accounts, size } = data.MediaContainer;
    if (!Array.isArray(accounts)) {
      throw new Error('Plex /accounts response omitted the account collection');
    }
    if (!Number.isSafeInteger(size) || size !== accounts.length) {
      throw new Error('Plex /accounts response contained an incomplete account collection');
    }
    if (
      accounts.some((account) => !Number.isSafeInteger(account.id) || account.id < 0)
    ) {
      throw new Error('Plex /accounts response contained an invalid account id');
    }
    if (new Set(accounts.map((account) => account.id)).size !== accounts.length) {
      throw new Error('Plex /accounts response contained a duplicate account id');
    }
    const normalized = accounts
      .filter((account) => account.id > 0)
      .map(({ id, name }) => ({ id, name: name || null }));
    if (!normalized.some((account) => account.id === 1)) {
      throw new Error('Plex /accounts response omitted the server owner');
    }
    return normalized;
  }

  async activeSessions(): Promise<PlexActiveSession[]> {
    const data = await this.get<{ MediaContainer: { Metadata?: PlexRawSession[] } }>(
      '/status/sessions',
    );
    return mapActiveSessions(data.MediaContainer.Metadata ?? []);
  }

  async movieMatchRecord(key: string) {
    const result = await this.getBounded<{ MediaContainer: { Metadata?: PlexRawMetadata[] } }>(
      `/library/metadata/${encodeURIComponent(key)}?includeGuids=1`,
      1024 * 1024,
      'movie match record',
    );
    const items = result.MediaContainer.Metadata;
    return items?.length === 1 && items[0].type === 'movie' && items[0].ratingKey === key
      ? items[0]
      : null;
  }

  async movieMatchCandidates(imdb: string, title: string, year: number) {
    const params = new URLSearchParams({
      type: '1',
      guid: 'imdb://' + imdb,
      title,
      year: String(year),
      includeFullMetadata: '1',
    });
    const result = await this.getBounded<{ MediaContainer: { Metadata?: PlexRawMetadata[] } }>(
      '/library/matches?' + params,
      1024 * 1024,
      'movie match candidates',
    );
    return result.MediaContainer.Metadata ?? [];
  }

  async applyMovieMatch(key: string, guid: string, title: string, year: number) {
    const params = new URLSearchParams({ guid, name: title, year: String(year) });
    const response = await this.fetchImpl(
      `${this.url}/library/metadata/${encodeURIComponent(key)}/match?${params}`,
      {
        method: 'PUT',
        redirect: 'error',
        headers: buildPlexHeaders(this.clientId, this.token),
        signal: AbortSignal.timeout(15000),
      },
    );
    await response.body?.cancel();
    if (!response.ok) throw new Error('Plex did not confirm the match request');
  }

  async metadataIdentity(ratingKey: string): Promise<PlexMetadataIdentity | null> {
    const item = await this.exactMetadata(ratingKey);
    if (!item) return null;
    const externalIds = extractExternalIds(item);
    return {
      ratingKey: item.ratingKey,
      title: item.title,
      editionTitle: item.editionTitle?.trim() || null,
      type: item.type,
      librarySectionId: item.librarySectionID == null ? null : String(item.librarySectionID),
      tmdbId: externalIds.tmdbId,
      tvdbId: externalIds.tvdbId,
      parentRatingKey: item.parentRatingKey ?? null,
      grandparentRatingKey: item.grandparentRatingKey ?? null,
      seasonIndex: item.parentIndex ?? null,
      index: item.index ?? null,
      media: (item.Media ?? []).flatMap((media) =>
        !isFileBackedMedia(media) ? [] : [{
          mediaId: media.id,
          videoResolution: media.videoResolution ?? null,
          height: media.height ?? null,
          bitrate: media.bitrate ?? null,
          videoCodec: media.videoCodec ?? null,
          container: media.container ?? null,
          fileSize: sumPartSizes(existingFileParts(media)),
        }]
      ),
    };
  }

  private async seasonEpisodes(
    seasonRatingKey: string,
    limit: number,
    requireFileEvidence: boolean,
  ): Promise<PlexSeasonDeletionEpisode[]> {
    const basePath = `/library/metadata/${encodeURIComponent(seasonRatingKey)}/children`;
    const episodes: PlexSeasonDeletionEpisode[] = [];
    let start = 0;
    let expectedTotal: number | null = null;
    while (true) {
      const data = await this.get<{
        MediaContainer: { Metadata?: PlexRawMetadata[]; totalSize?: number };
      }>(basePath, {
        'X-Plex-Container-Start': String(start),
        'X-Plex-Container-Size': String(Math.min(ITEMS_PAGE_SIZE, limit + 1 - start)),
      });
      const page = data.MediaContainer.Metadata ?? [];
      const total = data.MediaContainer.totalSize;
      if (!Number.isSafeInteger(total) || total! < 0) {
        throw new Error('Plex omitted the exact season episode count');
      }
      if (expectedTotal === null) expectedTotal = total!;
      else if (expectedTotal !== total) {
        throw new Error('Plex season membership changed while reading');
      }
      if (expectedTotal > limit) {
        throw new Error(`this season exceeds the supported safety limit of ${limit} episodes`);
      }
      for (const item of page) {
        if (
          item.type !== 'episode' || item.parentRatingKey !== seasonRatingKey ||
          !item.grandparentRatingKey || !Number.isSafeInteger(item.parentIndex) ||
          !Number.isSafeInteger(item.index) || item.index! <= 0
        ) throw new Error('Plex returned conflicting season episode ancestry');
        const media = (item.Media ?? []).flatMap((entry) => {
          if (!Number.isSafeInteger(entry.id) || entry.id! < 0) return [];
          const paths = existingFileParts(entry).flatMap((part) =>
            typeof part.file === 'string' && part.file.trim() &&
              Number.isSafeInteger(part.size) && part.size! > 0
              ? [{ path: part.file, byteSize: part.size! }]
              : []
          );
          return paths.length > 0 ? [{ mediaId: entry.id!, paths }] : [];
        });
        if (requireFileEvidence && media.length === 0) {
          throw new Error('Plex season episode has no exact file evidence');
        }
        episodes.push({
          ratingKey: item.ratingKey,
          title: item.title,
          showRatingKey: item.grandparentRatingKey,
          seasonRatingKey,
          seasonIndex: item.parentIndex!,
          episodeIndex: item.index!,
          media,
        });
      }
      start += page.length;
      if (start >= expectedTotal) break;
      if (page.length === 0) throw new Error('Plex returned an incomplete season episode list');
    }
    if (episodes.length !== expectedTotal) {
      throw new Error('Plex returned incomplete season evidence');
    }
    return episodes;
  }

  async seasonDeletionEpisodes(
    seasonRatingKey: string,
    limit = 500,
  ): Promise<PlexSeasonDeletionEpisode[]> {
    return await this.seasonEpisodes(seasonRatingKey, limit, true);
  }

  // Membership remains readable after an authorized qBittorrent/Sonarr mutation has
  // removed the underlying file. This keeps retries bound to the accepted episode set
  // without incorrectly requiring already-deleted Part evidence to reappear.
  async seasonEpisodeMembership(
    seasonRatingKey: string,
    limit = 500,
  ): Promise<PlexSeasonDeletionEpisode[]> {
    return await this.seasonEpisodes(seasonRatingKey, limit, false);
  }

  // Shows do not expose episode Media entries on their own metadata response, and this
  // app deliberately does not persist every episode. Walk allLeaves page-by-page and
  // stop as soon as one episode has multiple file-backed Plex versions.
  async showHasMultiVersionEpisodes(
    ratingKey: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const basePath = `/library/metadata/${encodeURIComponent(ratingKey)}/allLeaves`;
    let start = 0;
    while (true) {
      const data = await this.get<{
        MediaContainer: { Metadata?: PlexRawMetadata[]; totalSize?: number };
      }>(basePath, {
        'X-Plex-Container-Start': String(start),
        'X-Plex-Container-Size': String(ITEMS_PAGE_SIZE),
      }, { signal });
      const metadata = data.MediaContainer.Metadata ?? [];
      if (
        metadata.some((episode) => (episode.Media ?? []).filter(isFileBackedMedia).length >= 2)
      ) {
        return true;
      }
      start += metadata.length;
      const total = data.MediaContainer.totalSize;
      if (
        metadata.length === 0 ||
        (total !== undefined ? start >= total : metadata.length < ITEMS_PAGE_SIZE)
      ) {
        return false;
      }
    }
  }

  // Fetches bounded current Plex Part paths for previews and ordinary deletion evidence. Movies and
  // other leaf items expose Media directly; shows and artists require allLeaves because
  // this app intentionally does not persist every episode/track. The cap prevents a
  // bulk preview from accumulating an unbounded TV/music library in memory.
  async mediaPathPreview(
    ratingKey: string,
    itemType: string,
    limit = MAX_PREVIEW_MEDIA_PATHS,
    signal?: AbortSignal,
    includeFileSizes = false,
    includeVersionFiles = false,
  ): Promise<PlexMediaPathPreview> {
    const paths: string[] = [];
    const fileSizes: Record<string, number | null> | undefined = includeFileSizes ? {} : undefined;
    const versionFiles: PlexMediaPathPreview['versionFiles'] = includeVersionFiles ? [] : undefined;
    const accessSample: {
      value?: { ratingKey: string; mediaId: number; path: string; size: number };
    } = {};
    const extraEvidence = () =>
      fileSizes
        ? {
          fileSizes,
          ...(versionFiles ? { versionFiles } : {}),
          ...(accessSample.value ? { pathAccessSample: accessSample.value } : {}),
        }
        : {};
    const seen = new Set<string>();
    const encodedKey = encodeURIComponent(ratingKey);
    if (itemType !== 'show' && itemType !== 'artist') {
      const data = await this.get<{ MediaContainer: { Metadata?: PlexRawMetadata[] } }>(
        `/library/metadata/${encodedKey}`,
        undefined,
        { signal },
      );
      const truncated = appendMediaPaths(
        data.MediaContainer.Metadata ?? [],
        paths,
        seen,
        limit,
        fileSizes,
        includeFileSizes ? accessSample : undefined,
        versionFiles,
      );
      return { paths, truncated, ...extraEvidence() };
    }

    const basePath = `/library/metadata/${encodedKey}/allLeaves`;
    let start = 0;
    // Bound leaf inspection as well as returned paths. A malformed or restricted Plex
    // response might contain millions of leaves but omit Part.file on every one.
    const leafLimit = Math.max(ITEMS_PAGE_SIZE, limit);
    while (true) {
      const data = await this.get<{
        MediaContainer: { Metadata?: PlexRawMetadata[]; totalSize?: number };
      }>(basePath, {
        'X-Plex-Container-Start': String(start),
        'X-Plex-Container-Size': String(ITEMS_PAGE_SIZE),
      }, { signal });
      const metadata = data.MediaContainer.Metadata ?? [];
      if (
        appendMediaPaths(
          metadata,
          paths,
          seen,
          limit,
          fileSizes,
          includeFileSizes ? accessSample : undefined,
          versionFiles,
        )
      ) {
        return { paths, truncated: true, ...extraEvidence() };
      }
      start += metadata.length;
      const total = data.MediaContainer.totalSize;
      if (
        metadata.length === 0 ||
        (total !== undefined ? start >= total : metadata.length < ITEMS_PAGE_SIZE)
      ) {
        return { paths, truncated: false, ...extraEvidence() };
      }
      if (start >= leafLimit || paths.length >= limit) {
        return { paths, truncated: true, ...extraEvidence() };
      }
    }
  }

  // Resolves Part paths for each live Media entry under one movie or episode. Unlike
  // mediaPathPreview(), this preserves the Media id boundary so a duplicate-version
  // confirmation never attributes another version's file to the selected one.
  async mediaVersionPathPreviews(
    ratingKey: string,
    limitPerVersion = 100,
    signal?: AbortSignal,
  ): Promise<PlexMediaVersionPathPreview[]> {
    const data = await this.get<{ MediaContainer: { Metadata?: PlexRawMetadata[] } }>(
      `/library/metadata/${encodeURIComponent(ratingKey)}`,
      undefined,
      { signal },
    );
    const metadata = data.MediaContainer.Metadata ?? [];
    const allMediaEntriesRepresented = metadata.every((entry) =>
      (entry.Media ?? []).every((media) => media.id != null)
    );
    return metadata.flatMap((metadata) =>
      (metadata.Media ?? []).flatMap((media) => {
        if (media.id == null) return [];
        const paths: string[] = [];
        const seen = new Set<string>();
        let truncated = false;
        for (const part of existingFileParts(media)) {
          if (seen.has(part.file)) {
            continue;
          }
          if (paths.length >= limitPerVersion) {
            truncated = true;
            break;
          }
          seen.add(part.file);
          paths.push(part.file);
        }
        const matchingParts = paths.length === 1
          ? existingFileParts(media).filter((part) => part.file === paths[0])
          : [];
        const rawFileSize = matchingParts.length === 1 ? matchingParts[0]!.size : undefined;
        const fileSize = typeof rawFileSize === 'number' && Number.isSafeInteger(rawFileSize) &&
            rawFileSize >= 0
          ? rawFileSize
          : null;
        return [{
          mediaId: media.id,
          allMediaEntriesRepresented,
          paths,
          truncated,
          fileSize,
          projectedFileSize: plexProjectedKilobytes(rawFileSize),
        }];
      })
    );
  }

  async exactLibraryMediaPath(
    libraryKey: string,
    ratingKey: string,
    mediaId: number,
  ): Promise<{ path: string; size: number }> {
    const data = await this.getBounded<{ MediaContainer?: { Metadata?: PlexRawMetadata[] } }>(
      `/library/metadata/${encodeURIComponent(ratingKey)}`,
      2 * 1024 * 1024,
      'metadata path response',
    );
    const metadata = data.MediaContainer?.Metadata;
    if (!Array.isArray(metadata) || metadata.length !== 1) {
      throw new Error('Plex returned incomplete metadata for mapping validation');
    }
    const item = metadata[0]!;
    if (String(item.librarySectionID ?? '') !== libraryKey) {
      throw new Error('The validation item is not in the selected Plex library section');
    }
    const matches = (item.Media ?? []).filter((media) => media.id === mediaId);
    if (matches.length !== 1) throw new Error('Plex did not return one exact validation Media');
    const parts = existingFileParts(matches[0]!);
    if (parts.length !== 1) {
      throw new Error('The validation Media does not have one exact existing Plex Part path');
    }
    const size = Number(parts[0]!.size);
    if (!Number.isSafeInteger(size) || size <= 0) {
      throw new Error('The validation Plex Part does not have a known positive size');
    }
    return { path: parts[0]!.file!, size };
  }

  // Fetches full per-item Media/Part/Stream detail live from Plex, keyed by Media id.
  // The bulk library listing that populates itemMediaVersions/episodeMediaVersions at
  // sync time can come back with thinner (or absent) Stream-level detail than a
  // single-item lookup does, which is why a duplicate group can show matching
  // resolution/codec/container but still land in the "unknown" comparison bucket — the
  // audio/subtitle track signatures needed to rule out a real difference were never
  // available. Called on demand (not during sync) for the bounded set of groups a user
  // actually opens, reusing the same technicalDetails() mapping sync already uses so
  // there is one source of truth for "how a Plex Media entry becomes comparison data."
  async mediaVersionTechnicalDetails(
    ratingKey: string,
    signal?: AbortSignal,
  ): Promise<Map<number, PlexMediaTechnicalDetails>> {
    const data = await this.get<{ MediaContainer: { Metadata?: PlexRawMetadata[] } }>(
      `/library/metadata/${encodeURIComponent(ratingKey)}?includeOptionalElements=Stream`,
      undefined,
      { signal },
    );
    const result = new Map<number, PlexMediaTechnicalDetails>();
    for (const metadata of data.MediaContainer.Metadata ?? []) {
      for (const media of metadata.Media ?? []) {
        if (!isFileBackedMedia(media)) continue;
        const parts = existingFileParts(media);
        result.set(media.id, {
          ...technicalDetails(media),
          filePath: parts.length === 1 ? parts[0]!.file : null,
        });
      }
    }
    return result;
  }

  // Deletes an item's media from Plex (metadata + underlying file(s) on disk).
  // Requires "Allow media deletion" enabled on the server, or Plex rejects with a 5xx —
  // surfaced as-is so the UI can show Plex's own reason rather than a generic failure.
  // Not retried: unlike get(), a failed delete is far more likely to be a real
  // rejection (deletion disabled, permissions) than a transient blip worth retrying.
  async deleteItem(
    ratingKey: string,
    onResponse?: (
      result: import('../../../../shared/serviceStorage.ts').ServiceDeletionResponse,
    ) => void,
  ): Promise<void> {
    const url = `${this.url}/library/metadata/${ratingKey}`;
    const headers = buildPlexHeaders(this.clientId, this.token);
    const res = await this.fetchImpl(url, {
      method: 'DELETE',
      headers,
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      // Some failures (e.g. 404 for an item Plex doesn't recognize) come back as a
      // generic web-server HTML error page rather than a useful API error body — only
      // surface response text when it's not HTML, so callers never have to render markup.
      const contentType = res.headers.get('content-type') ?? '';
      const rawText = await res.text().catch(() => '');
      const text = contentType.includes('html') ? '' : rawText.slice(0, 500);
      throw new PlexDeleteError(
        res.status,
        `Plex ${res.status} deleting ${ratingKey}${text ? `: ${text}` : ''}`,
      );
    }
    if (onResponse) {
      const body = (await res.text()).trim();
      if (
        body &&
        !/^<\?xml[^>]*>\s*<MediaContainer\b[^>]*\/?>\s*(?:<\/MediaContainer>)?$/.test(body) &&
        !/^<MediaContainer\b[^>]*\/?>\s*(?:<\/MediaContainer>)?$/.test(body)
      ) {
        throw new PlexDeleteError(res.status, 'Plex returned an ambiguous deletion response');
      }
      if (/\b(?:error|status)\s*=/i.test(body)) {
        throw new PlexDeleteError(res.status, 'Plex returned an ambiguous deletion response');
      }
      onResponse({ status: res.status === 202 ? 'accepted' : 'succeeded', httpStatus: res.status });
    }
  }

  // Deletes a single Media version (one file) from an item without touching its other
  // versions or the item itself — distinct from deleteItem, which removes the whole
  // item and everything under it. Same auth/error/retry behavior as deleteItem; see
  // its comment above for the reasoning.
  async deleteMedia(
    ratingKey: string,
    mediaId: number,
    onResponse?: (
      response: import('../../../../shared/serviceStorage.ts').ServiceDeletionResponse,
    ) => void,
  ): Promise<void> {
    const url = `${this.url}/library/metadata/${ratingKey}/media/${mediaId}`;
    const headers = buildPlexHeaders(this.clientId, this.token);
    const res = await this.fetchImpl(url, {
      method: 'DELETE',
      headers,
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const contentType = res.headers.get('content-type') ?? '';
      const rawText = await res.text().catch(() => '');
      const text = contentType.includes('html') ? '' : rawText.slice(0, 500);
      throw new PlexDeleteError(
        res.status,
        `Plex ${res.status} deleting media ${mediaId} of ${ratingKey}${text ? `: ${text}` : ''}`,
      );
    }
    if (onResponse) {
      const body = (await res.text()).trim();
      if (
        body &&
        (!/^(?:<\?xml[^>]*>\s*)?<MediaContainer\b[^>]*\/?>\s*(?:<\/MediaContainer>)?$/.test(body) ||
          /\b(?:error|status)\s*=/i.test(body))
      ) {
        throw new PlexDeleteError(res.status, 'Plex returned an ambiguous media deletion response');
      }
      onResponse({ status: res.status === 202 ? 'accepted' : 'succeeded', httpStatus: res.status });
    }
  }

  assetUrl(path: string): string {
    const url = new URL(`${this.url}${path}`);
    url.searchParams.set('X-Plex-Token', this.token);
    return url.toString();
  }

  resizedAssetUrl(path: string, opts: { width?: string; height?: string }): string {
    const params = new URLSearchParams({
      url: this.assetUrl(path),
      'X-Plex-Token': this.token,
      minSize: '1',
      upscale: '0',
    });
    if (opts.width) params.set('width', opts.width);
    if (opts.height) params.set('height', opts.height);
    return `${this.url}/photo/:/transcode?${params}`;
  }

  private async *paginatedMetadata(
    libraryKey: string,
    typeFilter: number | undefined,
    includeGuids: boolean,
    description: string,
  ): AsyncGenerator<PlexRawMetadata[]> {
    const params = new URLSearchParams();
    if (typeFilter !== undefined) params.set('type', String(typeFilter));
    if (includeGuids) params.set('includeGuids', '1');
    const query = params.toString();
    const basePath = `/library/sections/${libraryKey}/all${query ? `?${query}` : ''}`;
    const fetchPage = (start: number) =>
      this.get<{ MediaContainer: { Metadata?: PlexRawMetadata[]; totalSize?: number } }>(
        basePath,
        {
          'X-Plex-Container-Start': String(start),
          'X-Plex-Container-Size': String(ITEMS_PAGE_SIZE),
        },
        { maxBytes: 8 * 1024 * 1024, description: `${description} at offset ${start}` },
      );

    const first = await fetchPage(0);
    const total = first.MediaContainer.totalSize;
    if (!Number.isSafeInteger(total) || total! < 0) {
      throw new Error(`Plex did not return totalSize for library ${libraryKey}`);
    }
    const validate = (data: typeof first, start: number) => {
      const rows = data.MediaContainer.Metadata ?? [];
      if (
        data.MediaContainer.totalSize !== total ||
        rows.length !== Math.min(ITEMS_PAGE_SIZE, total! - start)
      ) throw new Error(`Incomplete Plex inventory for library ${libraryKey}`);
      return rows;
    };

    yield validate(first, 0);

    for (
      let start = ITEMS_PAGE_SIZE;
      start < total!;
      start += ITEMS_PAGE_SIZE * FETCH_CONCURRENCY
    ) {
      const starts: number[] = [];
      for (let i = 0; i < FETCH_CONCURRENCY && start + i * ITEMS_PAGE_SIZE < total!; i++) {
        starts
          .push(start + i * ITEMS_PAGE_SIZE);
      }
      const batch = await Promise.all(starts.map(fetchPage));
      yield batch.flatMap((d, j) => validate(d, starts[j]));
    }
  }

  // mediaVersions is only ever non-empty for movie libraries — mapMediaVersions filters
  // to type === 'movie' internally, and TV/artist libraries' raw pages never contain
  // movie-typed entries in the first place (their typeFilter excludes them), so no
  // separate lib.type check is needed at the call site.
  async *libraryItems(
    libraryKey: string,
    typeFilter?: number,
    libraryTitle = `library ${libraryKey}`,
  ): AsyncGenerator<
    { items: PlexItem[]; mediaVersions: PlexMediaVersion[]; auditMetadata?: PlexRawMetadata[] }
  > {
    // External provider GUIDs are opt-in on Plex's bulk library endpoint. Request them
    // only for item/show syncs: episode and track streams can contain millions of rows
    // and do not need TMDB/TVDB IDs.
    for await (
      const page of this.paginatedMetadata(libraryKey, typeFilter, true, `${libraryTitle} items`)
    ) {
      const reconciled = await this.reconcileDuplicateCandidates(
        page,
        libraryKey,
        'movie',
        libraryTitle,
      );
      yield {
        items: mapItems(reconciled),
        mediaVersions: mapMediaVersions(reconciled),
        auditMetadata: page,
      };
    }
  }

  // Only a file-backed episode belonging to this exact, verified show can prove availability.
  async *trackedShowPages(
    library: string,
    rating: string,
    tvdb: number,
    budget: number,
    signal: AbortSignal,
  ) {
    type Page = {
      MediaContainer: {
        Metadata?: PlexRawMetadata[];
        size: number;
        totalSize?: number;
        offset?: number;
      };
    };
    const root = '/library/metadata/' + encodeURIComponent(rating);
    const opts = { signal, maxBytes: 8 * 1024 * 1024, description: 'tracked show inventory' };
    const parent = (await this.get<Page>(root + '?includeGuids=1', undefined, opts))
      ?.MediaContainer;
    const show = parent?.Metadata?.[0];
    if (
      parent?.size !== 1 || !Array.isArray(parent.Metadata) || parent.Metadata.length !== 1 ||
      !show || show.type !== 'show' ||
      show.ratingKey !== rating || String(show.librarySectionID) !== library ||
      trackedTvdbId(show) !== tvdb
    ) throw new PlexTrackedShowError('PLEX_SHOW_IDENTITY');
    yield { type: 'show' as const, page: [show] };
    let total: number | undefined;
    for (let start = 0;; start += 200) {
      const data = (await this.get<Page>(
        root + '/allLeaves?includeGuids=1&X-Plex-Container-Start=' + start +
          '&X-Plex-Container-Size=200',
        undefined,
        opts,
      ))?.MediaContainer;
      const count = data?.totalSize;
      if (
        count === undefined || !Number.isSafeInteger(count) || count < 0 ||
        total !== undefined && total !== count ||
        data.offset !== undefined && data.offset !== start
      ) throw new PlexTrackedShowError('PLEX_PAGE_INCOMPLETE');
      if (count > budget) throw new PlexTrackedShowError('PLEX_EPISODE_BUDGET');
      total = count;
      const page = data.Metadata ?? [];
      if (
        !Array.isArray(page) || page.length !== data.size ||
        page.length !== Math.min(200, count - start)
      ) throw new PlexTrackedShowError('PLEX_PAGE_INCOMPLETE');
      const missing = new Map<string, PlexRawMetadata>();
      for (const e of page) {
        if (
          e?.type !== 'episode' || e.grandparentRatingKey !== rating ||
          e.librarySectionID !== undefined && String(e.librarySectionID) !== library
        ) throw new PlexTrackedShowError('PLEX_EPISODE_UNRELATED', e);
        if (trackedTvdbId(e) === undefined) {
          if (typeof e.ratingKey !== 'string' || !/^[1-9]\d{0,18}$/.test(e.ratingKey)) {
            throw new PlexTrackedShowError('PLEX_TVDB_MISSING', e);
          }
          missing.set(e.ratingKey, e);
        }
      }
      // A listing can omit external IDs. Fetch only missing records, at most one
      // batch per page, under the same response cap and audit deadline.
      if (missing.size) {
        const details = (await this.get<Page>(
          '/library/metadata/' + [...missing.keys()].join(',') + '?includeGuids=1',
          undefined,
          opts,
        ))?.MediaContainer;
        if (
          !Array.isArray(details?.Metadata) || details.size !== details.Metadata.length ||
          details.size > missing.size
        ) {
          throw new PlexTrackedShowError('PLEX_EPISODE_DETAILS');
        }
        for (const detail of details.Metadata) {
          const listed = missing.get(detail?.ratingKey);
          if (
            !listed || detail.type !== 'episode' || String(detail.librarySectionID) !== library ||
            detail.grandparentRatingKey !== rating ||
            detail.parentRatingKey !== listed.parentRatingKey ||
            detail.parentIndex !== listed.parentIndex || detail.index !== listed.index ||
            (listed.guid && detail.guid && listed.guid !== detail.guid)
          ) {
            throw new PlexTrackedShowError('PLEX_EPISODE_DETAILS', listed);
          }
          if (trackedTvdbId(detail) === undefined) {
            throw new PlexTrackedShowError('PLEX_TVDB_MISSING', listed);
          }
          // Keep the listing's original media, path and numbering evidence.
          listed.Guid = detail.Guid;
          missing.delete(detail.ratingKey);
        }
        if (missing.size) {
          throw new PlexTrackedShowError('PLEX_EPISODE_DETAILS', missing.values().next().value);
        }
      }
      yield { type: 'episode' as const, page };
      if (start + page.length === count) break;
    }
  }

  async *libraryEpisodes(
    libraryKey: string,
    libraryTitle = `library ${libraryKey}`,
  ): AsyncGenerator<
    {
      episodes: PlexEpisode[];
      episodeMediaVersions: PlexEpisodeMediaVersion[];
    }
  > {
    for await (
      const page of this.paginatedMetadata(
        libraryKey,
        PLEX_TYPE.EPISODE,
        false,
        `${libraryTitle} episodes`,
      )
    ) {
      const reconciled = await this.reconcileDuplicateCandidates(
        page,
        libraryKey,
        'episode',
        libraryTitle,
      );
      yield {
        episodes: mapEpisodes(reconciled),
        episodeMediaVersions: mapEpisodeMediaVersions(reconciled),
      };
    }
  }

  async *libraryTracks(
    libraryKey: string,
    libraryTitle = `library ${libraryKey}`,
  ): AsyncGenerator<PlexTrack[]> {
    for await (
      const page of this.paginatedMetadata(
        libraryKey,
        PLEX_TYPE.TRACK,
        false,
        `${libraryTitle} tracks`,
      )
    ) {
      yield mapTracks(page);
    }
  }

  // Streams all play history for a library section across ALL users.
  // Episodes are returned at episode granularity; use grandparentRatingKey to attribute to show.
  async *libraryHistory(
    libraryKey: string,
    libraryTitle = `library ${libraryKey}`,
  ): AsyncGenerator<PlexHistoryEntry[]> {
    type RawHistoryEntry = Omit<PlexHistoryEntry, 'accountID'> & {
      accountID?: number | string | null;
    };
    const fetchPage = (start: number, size = ITEMS_PAGE_SIZE) =>
      this.get<{ MediaContainer: { Metadata?: RawHistoryEntry[]; totalSize?: number } }>(
        // Oldest-first makes the initial `totalSize` a stable prefix: plays added while
        // this walk is running append after that prefix instead of shifting offsets and
        // causing duplicate/missed history. They are picked up by the next full sync.
        `/status/sessions/history/all?librarySectionID=${libraryKey}&sort=viewedAt:asc`,
        {
          'X-Plex-Container-Start': String(start),
          'X-Plex-Container-Size': String(size),
        },
        { description: `${libraryTitle} watch history at offset ${start}` },
      );

    const normalizeHistoryPage = (entries: RawHistoryEntry[]): PlexHistoryEntry[] =>
      entries.map((entry) => {
        const rawAccountId = entry.accountID;
        const accountID = typeof rawAccountId === 'string' && /^\d+$/.test(rawAccountId)
          ? Number(rawAccountId)
          : rawAccountId;
        if (!Number.isSafeInteger(accountID) || Number(accountID) <= 0) {
          throw new Error(
            `Plex history contained an invalid account id for library ${libraryKey}`,
          );
        }
        return {
          ...entry,
          viewedAt: normalizePlexTimestamp(entry.viewedAt) ?? undefined,
          accountID: accountID as number,
        };
      });

    const sameHistoryEntry = (left: PlexHistoryEntry, right: PlexHistoryEntry): boolean => {
      if (left.historyKey !== undefined || right.historyKey !== undefined) {
        return left.historyKey !== undefined && left.historyKey === right.historyKey;
      }
      return left.ratingKey === right.ratingKey &&
        left.grandparentKey === right.grandparentKey &&
        left.parentIndex === right.parentIndex &&
        left.viewedAt === right.viewedAt &&
        left.accountID === right.accountID;
    };

    const first = await fetchPage(0);
    const total = first.MediaContainer.totalSize;
    if (total === undefined) {
      throw new Error(`Plex did not return totalSize for history of library ${libraryKey}`);
    }

    const firstPage = normalizeHistoryPage(first.MediaContainer.Metadata ?? []);
    const expectedFirstPageSize = Math.min(ITEMS_PAGE_SIZE, total);
    if (firstPage.length !== expectedFirstPageSize) {
      throw new Error(
        `Plex history sync was incomplete for library ${libraryKey}: received ${firstPage.length} of ${expectedFirstPageSize} entries at offset 0`,
      );
    }
    yield firstPage;
    let previousBoundary = firstPage.at(-1);

    for (
      let batchStart = ITEMS_PAGE_SIZE;
      batchStart < total;
      batchStart += ITEMS_PAGE_SIZE * FETCH_CONCURRENCY
    ) {
      const starts: number[] = Array.from(
        { length: FETCH_CONCURRENCY },
        (_, index) => batchStart + index * ITEMS_PAGE_SIZE,
      ).filter((start) => start < total);
      const batch = await Promise.all(starts.map((start) => {
        const expectedPageSize = Math.min(ITEMS_PAGE_SIZE, total - start);
        return fetchPage(start - 1, expectedPageSize + 1);
      }));
      const entries: PlexHistoryEntry[] = [];
      for (let pageIndex = 0; pageIndex < batch.length; pageIndex++) {
        const start = starts[pageIndex];
        const page = batch[pageIndex].MediaContainer;
        if (page.totalSize === undefined || page.totalSize < total) {
          throw new Error(
            `Plex history count shrank during sync for library ${libraryKey} (${total} to ${
              page.totalSize ?? 'missing'
            })`,
          );
        }
        const metadata = normalizeHistoryPage(page.Metadata ?? []);
        const expectedPageSize = Math.min(ITEMS_PAGE_SIZE, total - start);
        if (metadata.length < expectedPageSize + 1) {
          throw new Error(
            `Plex history sync was incomplete for library ${libraryKey}: received ${
              Math.max(0, metadata.length - 1)
            } of ${expectedPageSize} entries at offset ${start}`,
          );
        }
        if (!previousBoundary || !sameHistoryEntry(previousBoundary, metadata[0])) {
          throw new Error(
            `Plex history ordering changed during sync for library ${libraryKey} at offset ${start}`,
          );
        }
        const logicalPage = metadata.slice(1, expectedPageSize + 1);
        entries.push(...logicalPage);
        previousBoundary = logicalPage.at(-1);
      }
      yield entries;
    }
  }
}

export class PlexConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlexConfigError';
  }
}

// Thrown by deleteItem() on a non-ok response. Carries the HTTP status so callers can
// distinguish "Plex already doesn't have this item" (404 — likely deleted outside this
// app) from a real rejection (permissions, deletion disabled, etc.).
export class PlexDeleteError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'PlexDeleteError';
  }
}

let _cachedClient: PlexClient | null = null;
let _cachedServerId: number | null = null;

// Call after any credential/active-server change so the next request re-resolves from DB.
export function clearPlexClientCache(): void {
  _cachedClient = null;
  _cachedServerId = null;
}

// Upserts a server row by its stable machineIdentifier so reconnecting to a
// previously-known server reuses its id — and everything scoped to that id
// (libraries/items/seasons/sync history) — instead of colliding with or losing
// another server's data. Refreshes name/url/token/lastConnectedAt on every call
// since those can legitimately change (server renamed, local IP changed, etc).
export async function findOrCreateServer(
  opts: { machineIdentifier: string; name: string; url: string; accessToken: string },
): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  const [row] = await db.insert(servers)
    .values({ ...opts, lastConnectedAt: now })
    .onConflictDoUpdate({
      target: servers.machineIdentifier,
      set: { name: opts.name, url: opts.url, accessToken: opts.accessToken, lastConnectedAt: now },
    })
    .returning({ id: servers.id });
  return row!.id;
}

type SettingsIdentity = { clientId: string; activeServerId: number | null };

async function resolveEnvServer(
  settingsRow: SettingsIdentity,
): Promise<{ client: PlexClient; serverId: number }> {
  const envUrl = Deno.env.get('PLEX_URL')!;
  const envToken = Deno.env.get('PLEX_TOKEN')!;
  const client = new PlexClient(envUrl, envToken, settingsRow.clientId);

  let machineIdentifier: string;
  try {
    // No OAuth resource list to pull a machine identifier from here — ask the PMS directly.
    machineIdentifier = await client.identity();
  } catch (err) {
    // Plex is briefly unreachable and we can't verify identity right now. If we've resolved
    // a server before, assume it's still the same one rather than failing outright — per
    // this app's own model, url/token can legitimately change without it being a different
    // server (dynamic IP, token rotation), so requiring an exact match here would be
    // stricter than the rest of the app treats "same server" (see machineIdentifier in
    // CLAUDE.md's Plex auth section). This self-corrects the moment Plex becomes reachable
    // again and identity() succeeds. Only the very first resolution ever (no activeServerId
    // yet) has nothing to fall back to and must fail.
    if (settingsRow.activeServerId !== null) {
      return { client, serverId: settingsRow.activeServerId };
    }
    throw err;
  }

  const serverId = await findOrCreateServer({
    machineIdentifier,
    name: 'Plex Server',
    url: envUrl,
    accessToken: envToken,
  });
  if (settingsRow.activeServerId !== serverId) {
    await db.update(settings).set({ activeServerId: serverId }).where(eq(settings.id, 1));
  }
  return { client, serverId };
}

async function resolveDbServer(
  settingsRow: SettingsIdentity,
): Promise<{ client: PlexClient; serverId: number }> {
  if (!settingsRow.activeServerId) {
    throw new PlexConfigError('Plex is not configured — complete setup at /setup');
  }

  const [serverRow] = await db.select({ url: servers.url, accessToken: servers.accessToken })
    .from(servers).where(eq(servers.id, settingsRow.activeServerId)).limit(1);
  if (!serverRow) {
    throw new PlexConfigError('Plex is not configured — complete setup at /setup');
  }

  const client = new PlexClient(serverRow.url, serverRow.accessToken, settingsRow.clientId);
  return { client, serverId: settingsRow.activeServerId };
}

// Single source of truth for "which server, and what client, are we talking to right
// now" — returns both atomically so callers never pair a client from one resolution
// with a serverId from another. Callers that need both (sync execution) should call
// this once and thread the result through, rather than calling createPlexClient() and
// getActiveServerId() separately, which could observe different servers if the cache
// is cleared in between.
export async function resolveActiveServer(): Promise<{ client: PlexClient; serverId: number }> {
  if (_cachedClient && _cachedServerId !== null) {
    return { client: _cachedClient, serverId: _cachedServerId };
  }

  // Ensure the settings row exists so clientId is always sent with requests.
  await db.insert(settings).values({ id: 1, clientId: crypto.randomUUID() })
    .onConflictDoNothing();
  const [settingsRow] = await db.select({
    clientId: settings.clientId,
    activeServerId: settings.activeServerId,
  }).from(settings).where(eq(settings.id, 1)).limit(1);

  // Env vars take precedence — power users and Docker setups can skip OAuth.
  const envUrl = Deno.env.get('PLEX_URL');
  const envToken = Deno.env.get('PLEX_TOKEN');
  let resolved: { client: PlexClient; serverId: number };
  if (envUrl && envToken) {
    resolved = await resolveEnvServer(settingsRow!);
  } else if (envUrl || envToken) {
    throw new PlexConfigError('Both PLEX_URL and PLEX_TOKEN must be set when using env var auth');
  } else {
    resolved = await resolveDbServer(settingsRow!);
  }

  _cachedClient = resolved.client;
  _cachedServerId = resolved.serverId;
  return resolved;
}

export async function createPlexClient(): Promise<PlexClient> {
  return (await resolveActiveServer()).client;
}

// The server currently synced/displayed. Throws PlexConfigError if unconfigured,
// mirroring createPlexClient().
export async function getActiveServerId(): Promise<number> {
  return (await resolveActiveServer()).serverId;
}

// Same as getActiveServerId(), but returns null instead of throwing — whether that's
// because Plex isn't configured, or because resolution failed for any other reason
// (e.g. Plex briefly unreachable while resolving an env-var server) — and never lets a
// resolution error surface as a 500 on these read-only routes. Routes through the same
// resolveActiveServer() cache as createPlexClient(), so an env-var install's server
// gets resolved on the first request that needs it rather than only reading whatever
// startupSyncIfStale() has (or hasn't yet, since it runs unawaited) written to
// settings.activeServerId in the background.
export async function getActiveServerIdOrNull(): Promise<number | null> {
  try {
    return await getActiveServerId();
  } catch {
    return null;
  }
}

export interface ActiveServerInfo {
  serverId: number;
  clientId: string;
  url: string;
  accessToken: string;
  machineIdentifier: string;
}

// Full connection/identity info for the active server, read fresh from the DB with
// no caching and without building a PlexClient. Shared by routes that need to
// validate or identify the active server (GET /auth/status, POST /webhook/plex)
// rather than actually talk to Plex.
export async function getActiveServer(): Promise<ActiveServerInfo | null> {
  const [row] = await db.select({
    serverId: settings.activeServerId,
    clientId: settings.clientId,
    url: servers.url,
    accessToken: servers.accessToken,
    machineIdentifier: servers.machineIdentifier,
  }).from(settings)
    .leftJoin(servers, eq(settings.activeServerId, servers.id))
    .where(eq(settings.id, 1)).limit(1);
  if (!row?.serverId || !row.url || !row.accessToken || !row.machineIdentifier) return null;
  return {
    serverId: row.serverId,
    clientId: row.clientId,
    url: row.url,
    accessToken: row.accessToken,
    machineIdentifier: row.machineIdentifier,
  };
}
