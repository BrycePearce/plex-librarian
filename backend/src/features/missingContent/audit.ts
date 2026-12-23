import { numericPlexKey, type TvAuditContext, TvAuditError, tvDiagnostic } from './tvAuditError.ts';
import { TV_AUDIT_LIMITS } from './tvAuditLimits.ts';
import { publishShowLookups, stageLocalShowTitles, unmatchedTitleKeys } from './showLookup.ts';
import {
  compareTv,
  stageTvPage,
  trackedPack,
  type TrackedSeries,
  tvFingerprint,
  tvLibraryByManager,
} from './tv.ts';
import { ArrClient } from '../../integrations/arr/client.ts';
import { beginQueue, checkQueue, managers } from './queue.ts';
import { createSyncYield } from '../sync/cooperativeYield.ts';
import { withTransaction } from '../../db/index.ts';
import type { PlexClient, PlexRawMetadata } from '../../integrations/plex/index.ts';
import { hasAllAccessibleParts } from '../../integrations/plex/fileBackedMedia.ts';
import {
  classify,
  fileHint,
  type MatchEvidence,
  type MovieEvidence,
  movieProviderIds,
  providerIds,
  trustedPath,
} from './model.ts';
import { readMovies } from './inventory.ts';
import {
  catalogIdsComparable,
  identityMask,
  movieCatalogStatus,
  titleHint,
} from './queueMovies.ts';
import { clearStage, configuration, execute, type Mapping, rows } from './store.ts';

export interface AuditSink {
  tvComplete?(key: string): void;
  page(libraryKey: string, raw: PlexRawMetadata[] | undefined): void;
  complete(libraryKey: string): void;
}
export async function withMissingAudit<T>(
  plex: PlexClient,
  serverId: number,
  syncId: number,
  libraryKey: string | null,
  signal: AbortSignal,
  task: (sink: AuditSink) => Promise<T>,
  fetchImpl: typeof fetch = fetch,
): Promise<T> {
  const config = withTransaction((db) => configuration(db, serverId));
  const scopes = config.mappings.filter((m) => libraryKey === null || m.library_key === libraryKey);
  const queueManagers = withTransaction((db) => managers(db, serverId, libraryKey));
  const now = Math.floor(Date.now() / 1000);
  const complete = new Set<string>();
  const identityMasks = new Map<string, Set<number>>();
  const invalid = new Set<string>();
  const generations = new Map(queueManagers.map((m) => [m.id, beginQueue(serverId, m)]));
  const tvLibraries = withTransaction((db) => tvLibraryByManager(db, serverId));
  const tvScopes = [...tvLibraries].filter(([, library]) =>
    library && (libraryKey === null || libraryKey === library)
  );
  const tvHash = withTransaction((db) => tvFingerprint(db, serverId, config.fingerprint));
  const tvDone = new Set<string>();
  const lookupShows = libraryKey === null && queueManagers.some((m) => m.type === 'sonarr');
  let syncCompleted = false;
  let identityOK = false;
  const stillCurrent = () =>
    withTransaction((db) =>
      !signal.aborted &&
      rows(
          db,
          "SELECT 1 FROM sync_log WHERE id=? AND server_id=? AND status='pending'",
          syncId,
          serverId,
        ).length === 1 &&
      rows(db, 'SELECT 1 FROM settings WHERE id=1 AND active_server_id=?', serverId).length === 1 &&
      configuration(db, serverId).fingerprint === config.fingerprint
    );
  withTransaction((db) => {
    execute(
      db,
      "DELETE FROM missing_tv_stage WHERE sync NOT IN (SELECT id FROM sync_log WHERE status='pending')",
    );
    if (lookupShows) {
      execute(
        db,
        "UPDATE missing_queue_incidents SET show_lookup=json_set(show_lookup,'$.stale',json('true')) WHERE show_lookup IS NOT NULL AND instance_id IN (SELECT id FROM arr_instances WHERE server_id=?)",
        serverId,
      );
    }
    // A later switch back to a single library must not revive pre-remapping coverage.
    for (const manager of queueManagers) {
      if (tvLibraries.get(manager.id) === null) {
        execute(db, 'DELETE FROM missing_tv_scopes WHERE instance=?', manager.id);
      }
    }
    for (const [instance, library] of tvScopes) {
      execute(
        db,
        `INSERT INTO missing_tv_scopes(instance,library,sync,fingerprint,complete,reason) VALUES(?,?,?,?,0,'Plex or manager coverage incomplete.') ON CONFLICT(instance,library) DO UPDATE SET sync=excluded.sync,fingerprint=excluded.fingerprint,complete=0,reason=excluded.reason`,
        instance,
        library,
        syncId,
        tvHash,
      );
    }
    // Crash leftovers are never publication candidates. Do not touch another active run.
    for (const table of ['plex', 'keys', 'movies', 'queue', 'findings']) {
      execute(
        db,
        `DELETE FROM missing_stage_${table} WHERE sync_id NOT IN (SELECT id FROM sync_log WHERE status='pending')`,
      );
    }
    execute(
      db,
      'DELETE FROM missing_findings WHERE resolved_at IS NOT NULL AND resolved_at<?',
      now - 30 * 86400,
    );
    for (const scope of scopes) {
      execute(
        db,
        `INSERT INTO missing_audit_scopes(server_id,instance_id,library_key,sync_id,fingerprint,attempted_at,status,reason) VALUES(?,?,?,?,?,?,'incomplete','Audit in progress or interrupted')
      ON CONFLICT(server_id,instance_id,library_key) DO UPDATE SET sync_id=excluded.sync_id,fingerprint=excluded.fingerprint,attempted_at=excluded.attempted_at,status=excluded.status,reason=excluded.reason`,
        serverId,
        scope.instance_id,
        scope.library_key,
        syncId,
        config.fingerprint,
        now,
      );
    }
  });
  const sink: AuditSink = {
    tvComplete(key) {
      tvDone.add(key);
    },
    page(key, raw) {
      if (!scopes.some((s) => s.library_key === key) || signal.aborted) return;
      if (!raw) {
        invalid.add(key);
        return;
      }
      try {
        withTransaction((db) => {
          for (const item of raw) {
            if (
              item.type !== 'movie' || typeof item.ratingKey !== 'string' || !item.ratingKey ||
              typeof item.title !== 'string' ||
              (item.librarySectionID !== undefined && String(item.librarySectionID) !== key)
            ) {
              throw new Error('Unexpected movie inventory');
            }
            const ids = providerIds(item);
            let masks = identityMasks.get(key);
            if (!masks) identityMasks.set(key, masks = new Set());
            masks.add(identityMask(ids.tmdb.length === 1, ids.imdb.length === 1));
            const parts = (item.Media ?? []).flatMap((m) => m.Part ?? []);
            const paths = parts.flatMap((p) => typeof p.file === 'string' ? [p.file] : []);
            const roots = config.plexRoots.filter((r) => r.library_key === key);
            const translated = paths.map((p) => trustedPath(p, roots));
            const evidence = {
              ratingKey: item.ratingKey,
              title: item.title,
              ...ids,
              fileBacked: item.Media?.some(hasAllAccessibleParts),
              paths: paths.slice(0, 30),
              exact: false,
              year: item.year,
              director: item.Director?.[0]?.tag?.slice(0, 200),
              multipleVersions: (item.Media?.length ?? 0) > 1 || undefined,
            };
            const completePaths = paths.length > 0 && paths.length === parts.length &&
              translated.every(Boolean);
            execute(
              db,
              'INSERT INTO missing_stage_plex VALUES(?,?,?,?,?)',
              syncId,
              key,
              item.ratingKey,
              JSON.stringify(evidence),
              Number(completePaths),
            );
            for (
              const [kind, values] of Object.entries({
                ...ids,
                title: [titleHint(item.title)],
                fileHint: parts.flatMap((part) => {
                  if (
                    part.exists === false || part.exists === 0 || part.accessible === false ||
                    part.accessible === 0
                  ) return [];
                  const hint = fileHint(part.file, part.size);
                  return hint ? [hint] : [];
                }),
                path: translated.filter((p): p is string => p !== null),
              })
            ) {
              for (const value of values) {
                execute(
                  db,
                  'INSERT OR IGNORE INTO missing_stage_keys VALUES(?,?,?,?,?)',
                  syncId,
                  key,
                  kind,
                  value,
                  item.ratingKey,
                );
              }
            }
          }
        });
      } catch {
        invalid.add(key);
      }
    },
    complete(key) {
      if (!invalid.has(key)) complete.add(key);
    },
  };
  const markFailed = (scope: Mapping, reason: string) =>
    withTransaction((db) => {
      execute(
        db,
        "UPDATE missing_audit_scopes SET status='incomplete',reason=? WHERE server_id=? AND instance_id=? AND library_key=? AND sync_id=?",
        reason,
        serverId,
        scope.instance_id,
        scope.library_key,
        syncId,
      );
    });
  const finish = async () => {
    const yieldIfNeeded = createSyncYield(20);
    try {
      if (scopes.length || syncCompleted && (tvScopes.length || lookupShows)) {
        try {
          identityOK = await plex.identity() === config.server?.machine_identifier;
        } catch { /* Prior results stay stale. */ }
      }
      for (const instance of queueManagers) {
        if (!stillCurrent()) break;
        const queue = await checkQueue(
          serverId,
          instance,
          signal,
          fetchImpl,
          syncId,
          generations.get(instance.id),
        );
        const generationCurrent = () =>
          stillCurrent() &&
          withTransaction((db) =>
            rows(
              db,
              'SELECT 1 FROM missing_queue_checks WHERE instance_id=? AND generation=?',
              instance.id,
              generations.get(instance.id)!,
            ).length === 1
          );
        if (instance.type === 'sonarr') {
          if (lookupShows && syncCompleted && identityOK && queue.complete && generationCurrent()) {
            const wanted = new Set(withTransaction((db) => unmatchedTitleKeys(db, instance.id)));
            if (
              wanted.size && await stageLocalShowTitles(serverId, syncId, tvDone, wanted, signal) &&
              generationCurrent()
            ) {
              withTransaction((db) =>
                publishShowLookups(db, serverId, syncId, instance.id, tvDone)
              );
            }
          }
          const library = tvLibraries.get(instance.id);
          if (
            syncCompleted && identityOK && queue.complete && library &&
            tvDone.has(library) && generationCurrent()
          ) {
            const context: TvAuditContext = { stage: 'AUDIT_INTERNAL' };
            const deadline = AbortSignal.any([
              signal,
              AbortSignal.timeout(TV_AUDIT_LIMITS.seconds * 1000),
            ]);
            try {
              const ids = withTransaction((db) =>
                rows<{ series: number }>(
                  db,
                  `SELECT DISTINCT series FROM missing_queue_incidents WHERE instance_id=? AND ${trackedPack} LIMIT ?`,
                  instance.id,
                  TV_AUDIT_LIMITS.series + 1,
                )
              );
              if (!ids.length) continue;
              if (ids.length > TV_AUDIT_LIMITS.series) throw new TvAuditError('SERIES_LIMIT');
              const arr = new ArrClient(
                'sonarr',
                instance.url,
                instance.api_key,
                (url, init) => fetchImpl(url, { ...init, redirect: 'error', signal: deadline }),
              );
              const series: TrackedSeries[] = [];
              let remaining: number = TV_AUDIT_LIMITS.episodes;
              withTransaction((db) => {
                execute(
                  db,
                  'DELETE FROM missing_tv_stage WHERE sync=? AND library=?',
                  syncId,
                  library,
                );
                execute(
                  db,
                  "DELETE FROM missing_stage_keys WHERE sync_id=? AND library_key=? AND kind='tvpath'",
                  syncId,
                  library,
                );
              });
              for (const { series: id } of ids) {
                context.series = { id };
                context.stage = 'SONARR_IDENTITY_READ';
                const target = await arr.sonarrSeriesIdentity(id);
                context.series = target;
                context.stage = 'AUDIT_INTERNAL';
                if (series.some((s) => s.tvdbId === target.tvdbId)) {
                  throw new TvAuditError('SONARR_SERIES_IDENTITY');
                }
                const matches = withTransaction((db) =>
                  rows<{ rating_key: string }>(
                    db,
                    "SELECT rating_key FROM items INDEXED BY items_server_tvdb_id_idx WHERE server_id=? AND tvdb_id=? AND library_key=? AND type='show' LIMIT 2",
                    serverId,
                    target.tvdbId,
                    library,
                  )
                );
                if (matches.length !== 1) {
                  throw new TvAuditError(
                    matches.length ? 'PLEX_SHOW_AMBIGUOUS' : 'PLEX_SHOW_MISSING',
                  );
                }
                context.stage = 'PLEX_INVENTORY_READ';
                for await (
                  const { type, page } of plex.trackedShowPages(
                    library,
                    matches[0].rating_key,
                    target.tvdbId,
                    remaining,
                    deadline,
                  )
                ) {
                  context.stage = 'AUDIT_INTERNAL';
                  if (type === 'episode') remaining -= page.length;
                  withTransaction((db) =>
                    stageTvPage(
                      db,
                      syncId,
                      library,
                      type,
                      page,
                      config.plexRoots.filter((r) => r.library_key === library),
                    )
                  );
                  context.stage = 'PLEX_INVENTORY_READ';
                }
                series.push(target);
              }
              const incomplete = await compareTv(
                syncId,
                instance,
                library,
                deadline,
                fetchImpl,
                () =>
                  generationCurrent() &&
                  withTransaction((db) =>
                    tvFingerprint(db, serverId, config.fingerprint) === tvHash
                  ),
                config.arrRoots.filter((r) => r.instance_id === instance.id),
                series,
                generations.get(instance.id)!,
                context,
              );
              if (incomplete !== undefined) {
                context.series = series.find((s) => s.id === incomplete) ?? { id: incomplete };
                throw new TvAuditError('RELEASE_INCOMPLETE');
              }
            } catch (error) {
              const { diagnostic, log } = tvDiagnostic(error, context, deadline, signal.aborted);
              console.warn('[Missing Content] Series audit incomplete', {
                syncId,
                instanceId: instance.id,
                library: numericPlexKey(library),
                ...log,
              });
              withTransaction((db) =>
                execute(
                  db,
                  'UPDATE missing_tv_scopes SET reason=? WHERE instance=? AND library=? AND sync=? AND fingerprint=? AND complete=0',
                  JSON.stringify(diagnostic),
                  instance.id,
                  library,
                  syncId,
                  tvHash,
                )
              );
            }
          }
          continue;
        }
        const instanceScopes = scopes.filter((s) => s.instance_id === instance.id);
        if (!instanceScopes.length) continue;
        const eligible = instanceScopes.filter((s) => identityOK && complete.has(s.library_key));
        for (const scope of instanceScopes.filter((s) => !eligible.includes(s))) {
          markFailed(
            scope,
            'Plex identity or library coverage incomplete; previous findings retained.',
          );
        }
        if (!eligible.length) continue;
        if (!queue.catalogComplete) {
          for (const scope of eligible) {
            markFailed(scope, 'Manager queue incomplete; previous findings retained.');
          }
          continue;
        }
        if (!generationCurrent()) {
          for (const scope of eligible) {
            markFailed(
              scope,
              'Sync cancelled or configuration changed; previous findings retained.',
            );
          }
          continue;
        }
        const controller = new AbortController();
        const abort = () => controller.abort();
        signal.addEventListener('abort', abort, { once: true });
        const timer = setTimeout(abort, 120_000);
        try {
          const arrRoots = config.arrRoots.filter((r) => r.instance_id === instance.id);
          const pathRoots = new Map(eligible.map(({ library_key }) => [
            library_key,
            config.plexRoots.filter((r) => r.library_key === library_key).map((r) => ({
              source: r.target,
              target: r.target,
              caseSensitive: r.caseSensitive,
            })),
          ]));
          const comparablePath = (path: string | null, library: string) =>
            trustedPath(trustedPath(path, arrRoots), pathRoots.get(library) ?? []);
          const allMapped = config.mappings.filter((s) => s.instance_id === instance.id);
          const verifyQueue = syncCompleted && queue.complete &&
            allMapped.length === eligible.length;
          const owners = new Set(
            verifyQueue
              ? withTransaction((db) =>
                rows<{ owner: number }>(
                  db,
                  `SELECT DISTINCT json_extract(members,'$[0]') owner FROM missing_queue_incidents
             WHERE instance_id=? AND cleared_at IS NULL AND json_array_length(members)=1`,
                  instance.id,
                ).map((r) => r.owner)
              )
              : [],
          );
          let batch: Array<
            {
              movie: MovieEvidence | null;
              id: number;
              queued?: Pick<MovieEvidence, 'tmdb' | 'imdb' | 'title'>;
            }
          > = [];
          const flush = () => {
            withTransaction((db) => {
              for (const { movie, id, queued } of batch) {
                execute(
                  db,
                  'INSERT INTO missing_stage_movies(sync_id,instance_id,movie_id,evidence,queue_status) VALUES(?,?,?,?,?)',
                  syncId,
                  instance.id,
                  id,
                  movie ? JSON.stringify(movie) : null,
                  queued
                    ? movieCatalogStatus(
                      db,
                      syncId,
                      eligible,
                      identityMasks,
                      queued,
                      movie,
                      comparablePath,
                    )
                    : null,
                );
              }
            });
            batch = [];
          };
          await readMovies(
            instance.url,
            instance.api_key,
            controller.signal,
            async (movie, id, raw) => {
              const queued = owners.has(id)
                ? { title: String(raw.title), ...movieProviderIds(raw) }
                : undefined;
              batch.push({ movie, id, queued });
              if (batch.length >= 100) {
                flush();
                await yieldIfNeeded();
              }
            },
            fetchImpl,
          );
          flush();
          for (const scope of eligible) {
            const allPaths = withTransaction((db) =>
              rows(
                db,
                'SELECT 1 FROM missing_stage_plex WHERE sync_id=? AND library_key=? AND complete_paths=0 LIMIT 1',
                syncId,
                scope.library_key,
              ).length === 0
            );
            let after = 0;
            while (true) {
              controller.signal.throwIfAborted();
              const batch = withTransaction((db) =>
                rows<{ movie_id: number; evidence: string }>(
                  db,
                  'SELECT movie_id,evidence FROM missing_stage_movies WHERE sync_id=? AND instance_id=? AND movie_id>? AND evidence IS NOT NULL ORDER BY movie_id LIMIT 100',
                  syncId,
                  instance.id,
                  after,
                )
              );
              if (!batch.length) break;
              withTransaction((db) => {
                for (const row of batch) {
                  const movie: MovieEvidence = JSON.parse(row.evidence);
                  const path = comparablePath(movie.path, scope.library_key);
                  // Separate equality probes use the entire composite index. An OR/group
                  // query here can scan the whole library once per managed movie.
                  const byKey = new Map<string, MatchEvidence>();
                  for (
                    const [kind, value] of [['path', path], ['tmdb', movie.tmdb], [
                      'imdb',
                      movie.imdb,
                    ]]
                  ) {
                    if (!value) continue;
                    for (
                      const found of rows<{ evidence: string }>(
                        db,
                        'SELECT p.evidence FROM missing_stage_keys k JOIN missing_stage_plex p USING(sync_id,library_key,rating_key) WHERE k.sync_id=? AND k.library_key=? AND k.kind=? AND k.value=? LIMIT 31',
                        syncId,
                        scope.library_key,
                        kind,
                        value,
                      )
                    ) {
                      const evidence: MatchEvidence = JSON.parse(found.evidence);
                      evidence.exact = kind === 'path' ||
                        byKey.get(evidence.ratingKey)?.exact === true;
                      byKey.set(evidence.ratingKey, evidence);
                    }
                  }
                  const matches = [...byKey.values()];
                  const pending = rows(
                    db,
                    'SELECT 1 FROM missing_stage_queue WHERE sync_id=? AND instance_id=? AND movie_id=? LIMIT 1',
                    syncId,
                    instance.id,
                    movie.id,
                  ).length > 0;
                  const comparable = !!path;
                  let finding = classify(movie, matches, comparable, allPaths, pending, now);
                  if (finding) {
                    const hint = finding.diagnosis.code === 'evidence_incomplete' && !matches.length
                      ? fileHint(movie.path, movie.sizeBytes)
                      : null;
                    const candidates = hint
                      ? rows<{ evidence: string }>(
                        db,
                        "SELECT p.evidence FROM missing_stage_keys k JOIN missing_stage_plex p USING(sync_id,library_key,rating_key) WHERE k.sync_id=? AND k.library_key=? AND k.kind='fileHint' AND k.value=? LIMIT 2",
                        syncId,
                        scope.library_key,
                        hint,
                      )
                      : [];
                    // The first pass already checked IDs and managed path. Reuse those results
                    // and the filename/size candidates; only the title still needs an indexed probe.
                    if (
                      hint && !candidates.length && verifyQueue && allMapped.length === 1 &&
                      comparable && !allPaths &&
                      catalogIdsComparable(
                        identityMasks.get(scope.library_key),
                        identityMask(!!movie.tmdb, !!movie.imdb),
                      )
                    ) {
                      const title = titleHint(movie.title);
                      if (
                        !title ||
                        !rows(
                          db,
                          "SELECT 1 FROM missing_stage_keys WHERE sync_id=? AND library_key=? AND kind='title' AND value=? LIMIT 1",
                          syncId,
                          scope.library_key,
                          title,
                        ).length
                      ) {
                        finding = {
                          type: 'missing',
                          diagnosis: { code: 'missing_from_plex' },
                          reason:
                            'The completed Plex catalog has comparable movie IDs for every entry. No movie ID, title, managed path or filename and size matched the imported movie.',
                        };
                      }
                    }
                    let possiblePlexMovie;
                    if (candidates.length === 1) {
                      const candidate = JSON.parse(
                        candidates[0].evidence,
                      );
                      const { ratingKey, title, year, director, multipleVersions } = candidate;
                      const conflictingId = (['tmdb', 'imdb'] as const).find((kind) =>
                        movie[kind] && candidate[kind].length === 1 &&
                        candidate[kind][0] !== movie[kind]
                      );
                      possiblePlexMovie = {
                        ratingKey,
                        title,
                        year,
                        director,
                        multipleVersions,
                        conflictingId,
                      };
                    }
                    execute(
                      db,
                      'INSERT INTO missing_stage_findings VALUES(?,?,?,?,?,?,?)',
                      syncId,
                      instance.id,
                      scope.library_key,
                      movie.id,
                      finding.type,
                      movie.title,
                      JSON.stringify({
                        movie,
                        matches: matches.slice(0, 30),
                        possiblePlexMovie,
                        reason: finding.reason,
                        diagnosis: finding.diagnosis,
                        comparablePath: path,
                        pending,
                        auditedAt: now,
                      }),
                    );
                  }
                }
              });
              after = batch[batch.length - 1].movie_id;
              await yieldIfNeeded();
            }
            if (!generationCurrent()) throw new Error('Obsolete audit');
            withTransaction((db) => {
              // Guard against an older run completing after a replacement audit.
              if (
                !rows(
                  db,
                  'SELECT 1 FROM missing_audit_scopes WHERE server_id=? AND instance_id=? AND library_key=? AND sync_id=?',
                  serverId,
                  instance.id,
                  scope.library_key,
                  syncId,
                ).length
              ) return;
              execute(
                db,
                `UPDATE missing_findings SET resolved_at=? WHERE server_id=? AND instance_id=? AND library_key=? AND resolved_at IS NULL AND movie_id NOT IN (SELECT movie_id FROM missing_stage_findings WHERE sync_id=? AND instance_id=? AND library_key=?)`,
                now,
                serverId,
                instance.id,
                scope.library_key,
                syncId,
                instance.id,
                scope.library_key,
              );
              execute(
                db,
                `INSERT INTO missing_findings(server_id,instance_id,library_key,movie_id,type,title,evidence,first_seen,last_seen)
                SELECT ?,instance_id,library_key,movie_id,type,title,evidence,?,? FROM missing_stage_findings WHERE sync_id=? AND instance_id=? AND library_key=?
                ON CONFLICT(server_id,instance_id,library_key,movie_id) DO UPDATE SET type=excluded.type,title=excluded.title,evidence=excluded.evidence,last_seen=excluded.last_seen,resolved_at=NULL,
                dismissed=CASE WHEN missing_findings.resolved_at IS NOT NULL OR missing_findings.type<>excluded.type THEN 0 ELSE missing_findings.dismissed END`,
                serverId,
                now,
                now,
                syncId,
                instance.id,
                scope.library_key,
              );
              execute(
                db,
                "UPDATE missing_audit_scopes SET status='complete',reason=NULL,completed_at=? WHERE server_id=? AND instance_id=? AND library_key=? AND sync_id=?",
                now,
                serverId,
                instance.id,
                scope.library_key,
                syncId,
              );
            });
          }
          if (owners.size && generationCurrent()) {
            withTransaction((db) =>
              execute(
                db,
                `UPDATE missing_queue_incidents AS q SET movie_availability=json_object(
                'status', coalesce((SELECT queue_status FROM missing_stage_movies m WHERE m.sync_id=?
                  AND m.instance_id=q.instance_id AND m.movie_id=json_extract(q.members,'$[0]')
                  AND json_array_length(q.members)=1),'unverified'),
                'sync',?, 'generation',?, 'fingerprint',?, 'checked',?)
               WHERE q.instance_id=? AND q.cleared_at IS NULL AND
                (SELECT count(*) FROM missing_audit_scopes s WHERE s.instance_id=?
                  AND s.server_id=? AND s.status='complete' AND s.sync_id=? AND s.fingerprint=?)=?`,
                syncId,
                syncId,
                generations.get(instance.id)!,
                config.fingerprint,
                now,
                instance.id,
                instance.id,
                serverId,
                syncId,
                config.fingerprint,
                allMapped.length,
              )
            );
          }
        } catch {
          for (const scope of eligible) {
            markFailed(
              scope,
              'Radarr read, queue, or audit incomplete; previous findings retained.',
            );
          }
        } finally {
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          controller.abort();
        }
      }
    } finally {
      withTransaction((db) => {
        execute(db, 'DELETE FROM missing_tv_stage WHERE sync=?', syncId);
      });
      clearStage(syncId);
    }
  };
  try {
    const result = await task(sink);
    syncCompleted = true;
    return result;
  } finally {
    await finish();
  }
}
