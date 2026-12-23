import { SeriesRequestLimit, type TvAuditContext, TvAuditError } from './tvAuditError.ts';
import { TV_AUDIT_LIMITS } from './tvAuditLimits.ts';
import { createHash } from 'node:crypto';
import { ArrClient } from '../../integrations/arr/client.ts';
import { hasAllAccessibleParts } from '../../integrations/plex/fileBackedMedia.ts';
import { type PlexRawMetadata, trackedTvdbId } from '../../integrations/plex/index.ts';
import { type SqliteClient, withTransaction } from '../../db/index.ts';
import { trustedPath } from './model.ts';
import { execute, type Root, rows } from './store.ts';
import { type Manager, managers } from './queue.ts';
import { createSyncYield } from '../sync/cooperativeYield.ts';

export function tvMappings(db: SqliteClient, server: number) {
  return rows<{ instance: number; library: string }>(
    db,
    `SELECT a.id instance,m.library_key library FROM arr_library_mappings m JOIN arr_instances a ON a.id=m.arr_instance_id AND a.server_id=m.server_id JOIN libraries l ON l.server_id=a.server_id AND l.key=m.library_key WHERE a.server_id=? AND a.type='sonarr' AND l.type='show' ORDER BY a.id,m.library_key`,
    server,
  );
}
// Episode verification can assign a tracked release only when its manager maps to one TV library.
export function tvLibraryByManager(db: SqliteClient, server: number) {
  const libraries = new Map<number, string | null>();
  for (const { instance, library } of tvMappings(db, server)) {
    libraries.set(instance, libraries.has(instance) ? null : library);
  }
  return libraries;
}
export function tvFingerprint(db: SqliteClient, server: number, movieFingerprint: string) {
  return createHash('sha256').update(
    JSON.stringify([
      movieFingerprint,
      tvMappings(db, server),
      managers(db, server).filter((m) => m.type === 'sonarr'),
    ]),
  ).digest('hex');
}
const positive = (id: unknown): id is number =>
  typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
export function stageTvPage(
  db: SqliteClient,
  sync: number,
  library: string,
  type: 'show' | 'episode',
  page: PlexRawMetadata[] | undefined,
  roots: Root[] = [],
) {
  if (!Array.isArray(page)) throw new TvAuditError('PLEX_PAGE_INCOMPLETE');
  for (const item of page) {
    const details = { ratingKey: item?.ratingKey, season: item?.parentIndex, episode: item?.index };
    if (
      item?.type !== type || !item.ratingKey ||
      item.librarySectionID !== undefined && String(item.librarySectionID) !== library
    ) throw new TvAuditError('PLEX_ITEM_INVALID', details);
    const tvdb = trackedTvdbId(item);
    // Unidentified entries could account for an apparently absent episode.
    if (!tvdb) throw new TvAuditError('PLEX_TVDB_MISSING', details);
    if (
      type === 'episode' &&
      (!item.grandparentRatingKey || !item.parentRatingKey || !Number.isInteger(item.parentIndex) ||
        !positive(item.index))
    ) throw new TvAuditError('PLEX_EPISODE_INVALID', details);
    const versions = item.Media ?? [];
    if (
      !Array.isArray(versions) ||
      versions.some((media) =>
        !media || typeof media !== 'object' || Array.isArray(media) ||
        (media.Part != null && (!Array.isArray(media.Part) || media.Part.some((part) =>
          !part || typeof part !== 'object' || Array.isArray(part) ||
          (part.file != null && typeof part.file !== 'string')
        )))
      )
    ) throw new TvAuditError('PLEX_MEDIA_INVALID', details);
    const fileBacked = versions.some(hasAllAccessibleParts);
    if (type === 'episode' && roots.length) {
      for (const media of versions) {
        for (const part of media.Part ?? []) {
          const path = trustedPath(part.file ?? null, roots);
          if (path) {
            execute(
              db,
              "INSERT OR IGNORE INTO missing_stage_keys VALUES(?,?,'tvpath',?,?)",
              sync,
              library,
              path,
              item.ratingKey,
            );
          }
        }
      }
    }
    const inserted = rows(
      db,
      'INSERT INTO missing_tv_stage VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(sync,library,rating) DO NOTHING RETURNING 1',
      sync,
      library,
      item.ratingKey,
      type === 'show' ? null : item.grandparentRatingKey!,
      tvdb,
      item.parentIndex ?? null,
      item.index ?? null,
      Number(!!fileBacked),
    );
    if (!inserted.length) throw new TvAuditError('PLEX_ITEM_REPEATED', details);
  }
}
function downloadIdentity(value: string) {
  return /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(value) ? value.toLowerCase() : value;
}
interface Pack {
  group_key: string;
  members: string;
  download: string;
  cleared_at: number | null;
}
// Resolved releases stop participating once their queue warning clears.
export const trackedPack = `series IS NOT NULL AND download IS NOT NULL AND download<>'' AND
  (cleared_at IS NULL OR verification IS NULL OR json_array_length(verification,'$.members')<>json_array_length(members)
   OR (json_array_length(verification,'$.waiting')>0 AND coalesce(json_extract(verification,'$.expectedOnly'),0)=0))`;

export type TrackedSeries = Awaited<ReturnType<ArrClient['sonarrSeriesIdentity']>>;

export async function compareTv(
  sync: number,
  m: Manager,
  library: string,
  deadline: AbortSignal,
  fetcher: typeof fetch,
  current: () => boolean,
  roots: Root[],
  targets: TrackedSeries[],
  generation: string,
  context: TvAuditContext,
) {
  context.stage = 'AUDIT_INTERNAL';
  context.series = undefined;
  const yieldNeeded = createSyncYield(15);
  let requests = 0;
  const bounded: typeof fetch = (input, init) => {
    deadline.throwIfAborted();
    if (++requests > TV_AUDIT_LIMITS.comparisonRequests) throw new SeriesRequestLimit();
    return fetcher(input, { ...init, redirect: 'error', signal: deadline });
  };
  const client = new ArrClient('sonarr', m.url, m.api_key, bounded);
  const valid = withTransaction((db) =>
    !rows(
      db,
      `SELECT 1 FROM missing_tv_stage e WHERE e.sync=? AND e.library=? AND e.parent IS NOT NULL AND NOT EXISTS(SELECT 1 FROM missing_tv_stage s WHERE s.sync=e.sync AND s.library=e.library AND s.rating=e.parent AND s.parent IS NULL) LIMIT 1`,
      sync,
      library,
    ).length
  );
  if (!valid) throw new TvAuditError('PLEX_EPISODE_UNRELATED');
  const seen = new Set<number>();
  const external = new Set<number>();
  const now = Math.floor(Date.now() / 1000);
  const changes = new Map<string, string>();
  for (const series of targets) {
    context.series = series;
    if (
      !positive(series.id) || !positive(series.tvdbId) || typeof series.title !== 'string' ||
      seen.has(series.id) || external.has(series.tvdbId)
    ) throw new TvAuditError('SONARR_SERIES_IDENTITY');
    seen.add(series.id);
    external.add(series.tvdbId);
    const identity = series.tvdbId;
    const title = series.title;
    const seriesId = series.id;
    const packs = withTransaction((db) =>
      rows<Pack>(
        db,
        `SELECT group_key,members,download,cleared_at FROM missing_queue_incidents WHERE instance_id=? AND series=? AND ${trackedPack} LIMIT ?`,
        m.id,
        seriesId,
        TV_AUDIT_LIMITS.releasesPerSeries + 1,
      )
    );
    if (!packs.length) continue;
    if (packs.length > TV_AUDIT_LIMITS.releasesPerSeries) throw new TvAuditError('RELEASE_LIMIT');
    const shows = withTransaction((db) =>
      rows<{ rating: string }>(
        db,
        'SELECT rating FROM missing_tv_stage WHERE sync=? AND library=? AND parent IS NULL AND tvdb=? LIMIT 2',
        sync,
        library,
        identity,
      )
    );
    if (shows.length !== 1) throw new TvAuditError('PLEX_SHOW_IDENTITY');
    context.stage = 'SONARR_SNAPSHOT_READ';
    const snapshot = await client.sonarrSeriesSnapshot(seriesId);
    context.stage = 'AUDIT_INTERNAL';
    const files = new Map(snapshot.files.map((f) => [f.id, f]));
    const externalByOwner = new Map(snapshot.episodes.map((e) => [e.id, e.tvdbId]));
    const histories = new Map<number, Set<string>>();
    const recordedImports = new Set<number>();
    const releaseIds = new Set(packs.map((p) => downloadIdentity(p.download)));
    const packEpisodes = new Set<number>(packs.flatMap((p) => JSON.parse(p.members) as number[]));
    if (packs.length) {
      context.stage = 'SONARR_HISTORY_READ';
      const history = await client.downloadHistory(seriesId);
      context.stage = 'AUDIT_INTERNAL';
      if (!Array.isArray(history)) throw new TvAuditError('SONARR_HISTORY_INVALID');
      if (history.length > TV_AUDIT_LIMITS.historyPerSeries) {
        throw new TvAuditError('SONARR_HISTORY_LIMIT');
      }
      for (const h of history) {
        if (h?.eventType === 'downloadFolderImported' && positive(h.episodeId)) {
          recordedImports.add(h.episodeId);
        }
        if (
          h?.eventType !== 'downloadFolderImported' || !positive(h.episodeId) ||
          typeof h.downloadId !== 'string' || !h.downloadId.trim()
        ) continue;
        if (!packEpisodes.has(h.episodeId) && !releaseIds.has(downloadIdentity(h.downloadId))) {
          continue;
        }
        if (h.seriesId !== undefined && h.seriesId !== seriesId) {
          throw new TvAuditError('SONARR_HISTORY_CONFLICT', { episodeId: h.episodeId });
        }
        const fileIds = [h.data?.fileId, h.data?.FileId].filter((v) => v !== undefined);
        if (
          !fileIds.length ||
          fileIds.some((v) => typeof v !== 'string' || !/^\d+$/.test(v) || v !== fileIds[0])
        ) continue;
        const file = files.get(Number(fileIds[0]));
        if (!file?.episodeIds.includes(h.episodeId) || file.path !== h.data?.importedPath) continue;
        const owners = histories.get(h.episodeId) ?? new Set<string>();
        owners.add(downloadIdentity(h.downloadId));
        histories.set(h.episodeId, owners);
      }
    }
    const observed = new Map<
      number,
      { label: string; available: boolean; comparable: boolean; managed: boolean }
    >();
    for (let start = 0; start < snapshot.episodes.length; start += 200) {
      withTransaction((db) => {
        for (const e of snapshot.episodes.slice(start, start + 200)) {
          if (!packEpisodes.has(e.id) && !histories.has(e.id)) continue;
          const details = { episodeId: e.id, season: e.seasonNumber, episode: e.episodeNumber };
          const label = 'S' + String(e.seasonNumber).padStart(2, '0') + 'E' +
            String(e.episodeNumber).padStart(2, '0');
          const file = files.get(e.episodeFileId);
          let available = false;
          if (e.tvdbId && (file || packEpisodes.has(e.id))) {
            const matches = rows<
              { series: number; file_backed: number; season: number; episode: number }
            >(
              db,
              `SELECT s.tvdb series,e.file_backed,e.season,e.episode FROM missing_tv_stage e JOIN missing_tv_stage s ON s.sync=e.sync AND s.library=e.library AND s.rating=e.parent WHERE e.sync=? AND e.library=? AND e.tvdb=? AND e.parent IS NOT NULL LIMIT 2`,
              sync,
              library,
              e.tvdbId,
            );
            if (matches.length > 1) throw new TvAuditError('PLEX_EPISODE_DUPLICATE', details);
            const match = matches[0];
            if (match) {
              if (match.series !== identity) {
                throw new TvAuditError('PLEX_EPISODE_UNRELATED', details);
              }
              if (!match.file_backed) throw new TvAuditError('PLEX_MEDIA_INCOMPLETE', details);
              if (match.season !== e.seasonNumber || match.episode !== e.episodeNumber) {
                throw new TvAuditError('PLEX_NUMBERING_CONFLICT', details);
              }
            }
            if (
              rows(
                db,
                'SELECT 1 FROM missing_tv_stage WHERE sync=? AND library=? AND parent=? AND season=? AND episode=? AND tvdb<>? LIMIT 1',
                sync,
                library,
                shows[0].rating,
                e.seasonNumber,
                e.episodeNumber,
                e.tvdbId,
              ).length
            ) {
              throw new TvAuditError('PLEX_NUMBERING_CONFLICT', details);
            }
            available = matches.length === 1;
          }
          if (file) {
            if (!e.tvdbId) throw new TvAuditError('SONARR_TVDB_MISSING', details);
            const path = roots.length ? trustedPath(file.path, roots) : null;
            let linkedPath = false;
            if (path) {
              const pathMatches = rows<{ tvdb: number }>(
                db,
                `SELECT e.tvdb FROM missing_stage_keys k JOIN missing_tv_stage e ON e.sync=k.sync_id AND e.library=k.library_key AND e.rating=k.rating_key WHERE k.sync_id=? AND k.library_key=? AND k.kind='tvpath' AND k.value=? LIMIT 101`,
                sync,
                library,
                path,
              );
              linkedPath = pathMatches.length > 0;
              if (
                pathMatches.length > 100 ||
                pathMatches.some((p) =>
                  !file.episodeIds.some((owner) => externalByOwner.get(owner) === p.tvdb)
                )
              ) throw new TvAuditError('FILE_OWNERSHIP_CONFLICT', details);
            }
            if (!available && linkedPath) {
              throw new TvAuditError('FILE_OWNERSHIP_UNKNOWN', details);
            }
          }
          if (packEpisodes.has(e.id) || histories.has(e.id)) {
            observed.set(e.id, { label, available, comparable: !!e.tvdbId, managed: !!file });
          }
        }
      });
      await yieldNeeded();
      deadline.throwIfAborted();
    }
    const releaseCounts = new Map<string, number>();
    for (const pack of packs) {
      const release = downloadIdentity(pack.download);
      releaseCounts.set(release, (releaseCounts.get(release) ?? 0) + 1);
    }
    const importsByRelease = new Map<string, number[]>();
    for (const [id, owners] of histories) {
      if (owners.size !== 1) continue;
      const [release] = owners;
      if (releaseCounts.get(release) !== 1) continue;
      const ids = importsByRelease.get(release);
      if (ids) ids.push(id);
      else importsByRelease.set(release, [id]);
    }
    for (const p of packs) {
      const release = downloadIdentity(p.download);
      if (releaseCounts.get(release) !== 1) continue;
      const expected = new Set<number>(JSON.parse(p.members));
      // Native imports from the same release can outlive individual queue entries.
      for (const id of importsByRelease.get(release) ?? []) expected.add(id);
      if (!expected.size) continue;
      const available: string[] = [],
        waiting: string[] = [],
        outstanding: string[] = [],
        noRecordedImport: string[] = [],
        linked: number[] = [],
        elsewhere: string[] = [];
      for (const id of expected) {
        const e = observed.get(id);
        if (!e) throw new TvAuditError('RELEASE_CHANGED', { episodeId: id });
        const history = histories.get(id);
        if (history?.size === 1 && history.has(release) && e.managed) {
          linked.push(id);
          (e.available ? available : waiting).push(e.label);
        } else if (e.available && e.managed && history?.size === 1) {
          available.push(e.label);
          elsewhere.push(e.label);
        } else {
          outstanding.push(e.label);
          if (!recordedImports.has(id)) noRecordedImport.push(e.label);
        }
      }
      const catalogAvailable: string[] = [],
        catalogMissing: string[] = [],
        catalogMissingIds: number[] = [];
      for (const id of expected) {
        const e = observed.get(id)!;
        if (!e.comparable) continue;
        if (e.available) catalogAvailable.push(e.label);
        else {
          catalogMissing.push(e.label);
          catalogMissingIds.push(id);
        }
      }
      const catalogComplete = catalogAvailable.length + catalogMissing.length === expected.size;
      if (available.length || waiting.length || catalogComplete) {
        changes.set(
          p.group_key,
          JSON.stringify({
            members: [...expected],
            sync,
            generation,
            // The only remaining work is acquiring an expected episode when every
            // managed file reached Plex and the other episodes have no file or import.
            expectedOnly: catalogComplete && available.length > 0 && !waiting.length &&
              outstanding.length > 0 && outstanding.length === noRecordedImport.length &&
              [...expected].every((id) => {
                const episode = observed.get(id)!;
                return episode.available || !episode.managed;
              }) && catalogMissing.length === outstanding.length,
            catalogOnly: !available.length && !waiting.length,
            ...(catalogComplete ? { catalogAvailable, catalogMissing, catalogMissingIds } : {}),
            available,
            series: title,
            slug: typeof series.titleSlug === 'string' ? series.titleSlug : null,
            linked,
            elsewhere,
            waiting: [...waiting, ...outstanding],
            outstanding,
            noRecordedImport,
            checked: now,
            library,
          }),
        );
      }
    }
  }
  context.series = undefined;
  deadline.throwIfAborted();
  return withTransaction((db) => {
    if (
      !current() ||
      !rows(
        db,
        'SELECT 1 FROM missing_tv_scopes WHERE instance=? AND library=? AND sync=?',
        m.id,
        library,
        sync,
      ).length
    ) throw new TvAuditError('AUDIT_SUPERSEDED');
    for (const [key, evidence] of changes) {
      execute(
        db,
        "UPDATE missing_queue_incidents SET verification=?,members=json_extract(?,'$.members') WHERE instance_id=? AND group_key=?",
        evidence,
        evidence,
        m.id,
        key,
      );
    }
    const [incomplete] = rows<{ series: number }>(
      db,
      `SELECT series FROM missing_queue_incidents WHERE instance_id=? AND ${trackedPack} AND
      (json_extract(verification,'$.sync') IS NOT ? OR json_array_length(verification,'$.catalogMissing') IS NULL OR
       json_array_length(verification,'$.members') IS NOT json_array_length(members)) LIMIT 1`,
      m.id,
      sync,
    );
    // Individual releases can have valid progress even without full catalog coverage.
    // Return after committing that progress, keeping the scope incomplete.
    if (incomplete) return incomplete.series;
    execute(
      db,
      "UPDATE missing_tv_scopes SET complete=1,checked=?,reason='' WHERE instance=? AND library=? AND sync=?",
      now,
      m.id,
      library,
      sync,
    );
  });
}
