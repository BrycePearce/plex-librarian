import { normalizeArrUrl } from '../../integrations/arr/client.ts';
import { seriesCoverage } from './tvAuditError.ts';
import { trackedPack, tvFingerprint, tvLibraryByManager } from './tv.ts';
import { Hono } from 'hono';
import { type SqliteClient, withTransaction } from '../../db/index.ts';
import { type ActiveServerVariables } from '../../middleware/activeServer.ts';
import type {
  Coverage,
  Issue,
  IssueFilters,
  IssueList,
  IssuePage,
  MovieFinding,
} from '../../../../shared/missingIncidents.ts';
import { missingFindingLabels } from '../../../../shared/missingContent.ts';
import { configuration, execute, rows } from './store.ts';
import { findingPredicate } from './query.ts';
import { queueCoverage } from './queueAvailability.ts';
import { checkQueue, managers } from './queue.ts';

// These headings are display labels only. Manager identity and repair always use saved evidence.
function releaseHeading(release: string) {
  const words = release.replace(/[._]+/g, ' ').trim();
  const match = /^(.*?)\s+(?:(\d{4})\s+)?S(\d{1,2})(?:E(\d{1,3}))?\b/i.exec(words);
  if (!match) {
    return words.split(/\s+(?:2160p|1080p|720p|bluray|web-dl)\b/i)[0] || 'Unmatched download';
  }
  const [, title, year, season, episode] = match;
  return title + (year ? ' (' + year + ')' : '') + ' · Season ' + Number(season) +
    (episode ? ', episode ' + Number(episode) : '');
}

function seriesHeading(title: string, members: string[]) {
  const seasons = new Set(members.map((e) => /^S(\d+)E/i.exec(e)?.[1]));
  const season = [...seasons][0];
  return seasons.size === 1 && season ? title + ' · Season ' + Number(season) : title;
}

function incidentKey(
  raw: unknown,
  server: number | null,
): [number, number, 'queue' | 'movie', string, string] | null {
  if (typeof raw !== 'string' || raw.length > 4096 || server === null) return null;
  try {
    const id = JSON.parse(raw);
    return Array.isArray(id) && id.length === 5 && id[0] === server &&
        Number.isSafeInteger(id[1]) && id[1] > 0 && ['queue', 'movie'].includes(id[2]) &&
        typeof id[3] === 'string' && typeof id[4] === 'string'
      ? (id as [number, number, 'queue' | 'movie', string, string])
      : null;
  } catch {
    return null;
  }
}
export function managerQueueUrl(base: string) {
  const url = new URL(normalizeArrUrl(base));
  if (!['http:', 'https:'].includes(url.protocol)) throw Error('Invalid manager address');
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  url.pathname = url.pathname.replace(/\/+$/, '') + '/activity/queue';
  return url.toString();
}
export function listIssues(db: SqliteClient, server: number, f: IssueFilters): IssueList;
export function listIssues(
  db: SqliteClient,
  server: number,
  f: IssueFilters,
  memberCounts: boolean,
): IssuePage;
export function listIssues(
  db: SqliteClient,
  server: number,
  f: IssueFilters,
  memberCounts = true,
): IssuePage {
  const config = configuration(db, server);
  const tvHash = tvFingerprint(db, server, config.fingerprint);
  const instances = managers(db, server);
  const movie = findingPredicate(db, server, {
    type: f.type ? '' : 'missing',
    instance: 0,
    library: '',
    includeDismissed: f.dismissed,
    hideSetupLimitations: true,
    actionableMetadataOnly: f.type === 'mismatch',
  });
  const cte = `WITH ${queueCoverage},
 issues AS (SELECT f.type,f.title,f.instance_id instanceId,f.library_key libraryKey,CAST(f.movie_id AS TEXT) ref,f.first_seen firstSeen,f.last_seen lastSeen,f.dismissed,
 CASE WHEN s.status='complete' AND s.fingerprint=? THEN 0 ELSE 1 END stale,CASE WHEN f.type IN ('unable','version') THEN 2 ELSE 0 END priority,1 active,NULL availability
 FROM missing_findings f LEFT JOIN missing_audit_scopes s ON s.server_id=f.server_id AND s.instance_id=f.instance_id AND s.library_key=f.library_key WHERE ${movie.where}
 ${
    f.type === 'mismatch'
      ? "AND (f.type='metadata' OR (f.type='unable' AND json_extract(f.evidence,'$.possiblePlexMovie.conflictingId') IS NOT NULL))"
      : ''
  }
 UNION ALL SELECT 'queue',title,instance_id,CASE WHEN json_array_length(members)>0 AND (managerType='radarr' OR series IS NOT NULL) THEN coalesce(lib,'') ELSE '' END,group_key,first_seen,coalesce(completed_at,last_seen),dismissed,
 CASE WHEN queueCurrent AND (coalesce(movie_availability,verification) IS NULL OR proofCurrent) THEN 0 ELSE 1 END,
 CASE WHEN availability='available' THEN 3 WHEN cleared_at IS NOT NULL THEN 1 ELSE 0 END,cleared_at IS NULL,availability
 FROM queueState WHERE (cleared_at IS NULL OR (lib IS NOT NULL AND series IS NOT NULL AND json_array_length(members)>0 AND (verification IS NULL OR json_array_length(verification,'$.waiting')>0 OR json_extract(verification,'$.members') IS NOT members OR tvFingerprint IS NOT tvHash)))
 AND NOT (cleared_at IS NOT NULL AND coalesce(json_extract(verification,'$.expectedOnly'),0)=1 AND json_array_length(members)=json_array_length(verification,'$.members') AND tvFingerprint IS tvHash)
 AND (? OR dismissed=0)
),
 filtered AS (SELECT * FROM issues WHERE ${
    f.type === 'unverified'
      ? "type='queue' AND availability='unverified'"
      : f.type === 'queue'
      ? "type='queue' AND (active OR availability<>'available')"
      : f.type === 'mismatch'
      ? "type IN ('metadata','unable')"
      : f.type
      ? 'type=?'
      : "(stale=0 AND (type='missing' OR availability='missing'))"
  } AND (?='' OR instanceId=CAST(? AS INTEGER)) AND (?='' OR libraryKey=?))`;
  const args = [
    server,
    config.fingerprint,
    tvHash,
    config.fingerprint,
    ...movie.args,
    Number(f.dismissed),
    ...(f.type && f.type !== 'unverified' && f.type !== 'queue' && f.type !== 'mismatch'
      ? [f.type]
      : []),
    f.instance,
    f.instance,
    f.library,
    f.library === 'unassigned' ? '' : f.library,
  ];
  const page = rows<
    {
      total: number;
      title: string;
      type: Issue['type'];
      instanceId: number;
      libraryKey: string;
      ref: string;
      firstSeen: number;
      lastSeen: number;
      stale: number;
      dismissed: number;
      availability: 'available' | 'missing' | 'unverified';
    }
  >(
    db,
    cte +
      ` SELECT *,count(*) OVER () total FROM filtered ORDER BY stale,priority,title,instanceId,libraryKey,type,ref LIMIT 50 OFFSET ?`,
    ...args,
    f.offset,
  );
  // The common first-page read computes count and page from the same filtered rows.
  // An empty page beyond the last offset still needs the current total for pagination.
  const total = page[0]?.total ??
    (f.offset > 0
      ? rows<{ total: number }>(db, cte + ' SELECT count(*) total FROM filtered', ...args)[0].total
      : 0);
  const counts = memberCounts
    ? rows<{ episodes: number; movies: number }>(
      db,
      cte +
        ` SELECT (SELECT count(*) FROM (SELECT DISTINCT i.instanceId,j.value FROM filtered i JOIN arr_instances a ON a.id=i.instanceId AND a.type='sonarr' JOIN missing_queue_incidents q ON i.type='queue' AND q.group_key=i.ref AND q.instance_id=i.instanceId JOIN json_each(${
          f.type ? 'q.members' : "q.verification,'$.catalogMissingIds'"
        }) j)) episodes,
 (SELECT count(*) FROM (SELECT instanceId,CAST(ref AS INTEGER) FROM filtered WHERE type<>'queue' UNION SELECT i.instanceId,j.value FROM filtered i JOIN arr_instances a ON a.id=i.instanceId AND a.type='radarr' JOIN missing_queue_incidents q ON i.type='queue' AND q.group_key=i.ref AND q.instance_id=i.instanceId JOIN json_each(q.members) j)) movies`,
      ...args,
    )[0]
    : undefined;
  const tvLibraries = tvLibraryByManager(db, server);
  const result: Issue[] = page.map((r) => {
    const base = {
      instanceId: r.instanceId,
      libraryKey: r.libraryKey,
      title: r.title,
      firstSeen: r.firstSeen,
      lastSeen: r.lastSeen,
      id: JSON.stringify([
        server,
        r.instanceId,
        r.type === 'queue' ? r.type : 'movie',
        r.libraryKey,
        r.ref,
      ]),
      stale: !!r.stale,
      dismissed: !!r.dismissed,
    };
    if (r.type !== 'queue') {
      const [{ evidence }] = rows<{ evidence: string }>(
        db,
        'SELECT evidence FROM missing_findings WHERE server_id=? AND instance_id=? AND library_key=? AND movie_id=?',
        server,
        r.instanceId,
        r.libraryKey,
        Number(r.ref),
      );
      const movie: MovieFinding = {
        ...base,
        type: r.type,
        movieId: Number(r.ref),
        posterUrl: `/api/tools/missing-content/poster/${server}/${r.instanceId}/${
          encodeURIComponent(r.libraryKey)
        }/${r.ref}`,
        evidence: JSON.parse(evidence),
      };
      return { ...base, type: r.type, movie };
    }
    const [{ warning, members, verification, show_lookup, cleared_at }] = rows<
      {
        warning: string;
        members: number;
        verification: string | null;
        show_lookup: string | null;
        cleared_at: number | null;
      }
    >(
      db,
      'SELECT show_lookup,verification,cleared_at,warning,json_array_length(members) members FROM missing_queue_incidents WHERE instance_id=? AND group_key=?',
      r.instanceId,
      r.ref,
    );
    const m = instances.find((i) => i.id === r.instanceId)!;
    const service = m.type === 'sonarr' ? 'Sonarr' : 'Radarr';
    const saved = verification ? JSON.parse(verification) : undefined;
    // Queue refreshes only add members. A larger pack invalidates the earlier episode breakdown.
    const progress = !r.stale && saved?.members?.length === members ? saved : undefined;
    const { catalogAvailable, catalogMissing, ...importEvidence } = progress ?? {};
    const remaining = progress?.outstanding as string[] | undefined;
    const search = !!cleared_at && !progress?.catalogOnly && remaining?.length === 1 &&
      progress.available.length > 0 && (!catalogMissing || catalogMissing.includes(remaining[0]));
    const location = search ? 'Series' : 'Activity → Queue';
    return {
      ...base,
      title: progress?.series
        ? seriesHeading(progress.series, [...progress.available, ...progress.waiting])
        : releaseHeading(r.title),
      searchEpisode: search,
      checkOnly: !!cleared_at && !search,
      managerLocation: location,
      ...(progress && !progress.catalogOnly ? { progress: importEvidence } : {}),
      ...(catalogAvailable
        ? {
          catalog: {
            available: catalogAvailable,
            missing: catalogMissing,
            checked: progress.checked,
          },
        }
        : {}),
      ...(show_lookup && !r.stale ? { showLookup: JSON.parse(show_lookup) } : {}),
      type: 'queue',
      availability: r.availability,
      ...(tvLibraries.get(m.id) === null && members > 0 ? { sharedTvLibraries: true } : {}),
      service,
      release: r.title,
      warning,
      members,
      ...(m.type === 'sonarr' && !r.stale && progress?.slug && !search
        ? {
          seriesUrl: managerQueueUrl(m.url).replace(
            /activity\/queue$/,
            'series/' + encodeURIComponent(progress.slug),
          ),
        }
        : {}),
      managerUrl: location === 'Series'
        ? managerQueueUrl(m.url).replace(
          /activity\/queue$/,
          progress.slug ? 'series/' + encodeURIComponent(progress.slug) : '',
        )
        : managerQueueUrl(m.url),
      diagnosis: progress && !progress.catalogOnly
        ? (progress.outstanding?.length
          ? `${progress.available.length} episodes reached Plex. Episodes without a confirmed import: ${
            remaining?.slice(0, 50).join(', ')
          }.`
          : 'Sonarr imported the reviewed episodes. Run Scan Library Files on the assigned Plex library, then check again.')
        : cleared_at
        ? 'The manager cleared its queue warning. Run a library check to verify which episodes reached Plex.'
        : members
        ? `${service} needs an import decision for ${members} known ${
          service === 'Sonarr'
            ? (members === 1 ? 'episode' : 'episodes')
            : (members === 1 ? 'movie' : 'movies')
        }. ${warning ? warning.slice(0, 200) : 'Review the file assignments in the manager.'}`
        : `${service} has a completed download without a confirmed ${
          service === 'Sonarr' ? 'episode' : 'movie'
        } match.`,
      instruction: search
        ? `Open ${progress.series} in Sonarr and expand the season containing ${
          remaining![0]
        }. Run Interactive Search for that episode and review the results before grabbing a release.`
        : members
        ? 'In Activity → Queue, find this release and open Manual Import. Review each file assignment before importing.'
        : service === 'Sonarr'
        ? 'Open the Sonarr queue and find this download. Choose Manual Import, select the show, then choose the episode for each file and confirm the import. If the show isn’t listed, add it to Sonarr first.'
        : 'Open the Radarr queue and find this download. Choose Manual Import, select the movie this file belongs to and confirm the import. If the movie isn’t listed, add it to Radarr first.',
    };
  });
  const coverage: Coverage[] = [];
  for (const m of instances) {
    const c = rows<{ status: string; revision: number; completed_at: number | null }>(
      db,
      'SELECT * FROM missing_queue_checks WHERE instance_id=?',
      m.id,
    )[0];
    coverage.push({
      instanceId: m.id,
      label: m.name,
      kind: 'queue',
      libraryKey: '',
      complete: c?.status === 'complete' && c.revision === m.updated_at,
      checked: c?.completed_at ?? null,
      reason: c
        ? 'The last queue walk did not finish or the connection changed.'
        : 'Queue has not been checked.',
    });
  }
  for (const [instance, library] of tvLibraries) {
    if (library === null) continue;
    if (
      !rows(
        db,
        `SELECT 1 FROM missing_queue_incidents WHERE instance_id=? AND ${trackedPack} LIMIT 1`,
        instance,
      ).length
    ) continue;
    const label = instances.find((i) => i.id === instance)!.name;
    const c =
      rows<{ checked: number | null; complete: number; reason: string; fingerprint: string }>(
        db,
        'SELECT * FROM missing_tv_scopes WHERE instance=? AND library=?',
        instance,
        library,
      )[0];
    const current = c?.fingerprint === tvHash ? c : undefined;
    coverage.push({
      instanceId: instance,
      label,
      kind: 'catalog',
      libraryKey: library,
      complete: !!current?.complete,
      checked: current?.checked ?? null,
      ...seriesCoverage(
        current?.complete ? '' : current?.reason || 'Run a library sync for episode verification.',
      ),
    });
  }
  for (const map of config.mappings) {
    const c =
      rows<{ status: string; completed_at: number | null; reason: string; fingerprint: string }>(
        db,
        'SELECT * FROM missing_audit_scopes WHERE server_id=? AND instance_id=? AND library_key=?',
        server,
        map.instance_id,
        map.library_key,
      )[0];
    coverage.push({
      instanceId: map.instance_id,
      label: instances.find((i) => i.id === map.instance_id)!.name,
      libraryKey: map.library_key,
      kind: 'catalog',
      complete: c?.status === 'complete' && c.fingerprint === config.fingerprint,
      checked: c?.completed_at ?? null,
      reason: c?.reason || 'Run a library sync to refresh catalog evidence.',
    });
  }
  const limitations = instances.filter((m) =>
    !rows(
      db,
      'SELECT 1 FROM arr_library_mappings WHERE server_id=? AND arr_instance_id=? LIMIT 1',
      server,
      m.id,
    ).length
  ).map((m) => m.name + ' has no assigned Plex library. Its queue can still be checked.');
  return {
    server,
    limitations,
    rows: result,
    total,
    ...counts,
    coverage,
    instances: instances.map(({ id, name }) => ({ id, name })),
    libraries: rows(db, 'SELECT key,title FROM libraries WHERE server_id=? ORDER BY title', server),
  };
}
const router = new Hono<{ Variables: ActiveServerVariables }>();
router.get('/', (c) => {
  const server = c.get('activeServerId');
  const { type = '', library = '', instance = '', offset = '0', dismissed } = c.req.query();
  if (
    type && type !== 'queue' && type !== 'unverified' && type !== 'mismatch' &&
      !Object.hasOwn(missingFindingLabels, type) ||
    instance && !/^\d+$/.test(instance) || !/^\d+$/.test(offset) || Number(offset) > 10000000
  ) return c.json({ error: 'Invalid filters' }, 400);
  const memberCounts = c.req.query('memberCounts') !== 'false';
  if (server === null) {
    return c.json({
      server: null,
      rows: [],
      total: 0,
      ...(memberCounts ? { episodes: 0, movies: 0 } : {}),
      coverage: [],
      instances: [],
      libraries: [],
    });
  }
  return c.json(
    withTransaction((db) =>
      listIssues(db, server, {
        type,
        library,
        instance,
        offset: Number(offset),
        dismissed: dismissed === 'true',
      }, memberCounts)
    ),
  );
});
const running = new Map<string, ReturnType<typeof checkQueue>>();
router.post('/check', async (c) => {
  const server = c.get('activeServerId');
  const body = await c.req.json().catch(() => null);
  if (server === null || body?.server !== server) {
    return c.json({ error: 'Server changed. Refresh this page.' }, 409);
  }
  const m = withTransaction((db) => managers(db, server).find((m) => m.id === body.instanceId));
  if (!m) return c.notFound();
  const library = body.library;
  const movieLibraries = m.type === 'radarr'
    ? withTransaction((db) =>
      configuration(db, server).mappings
        .filter((mapping) => mapping.instance_id === m.id).map((mapping) => mapping.library_key)
    )
    : [];
  const fullMovieCheck = !library && movieLibraries.length > 1;
  const checkLibrary = library || (movieLibraries.length === 1 ? movieLibraries[0] : null);
  if (
    library &&
    (typeof library !== 'string' ||
      !withTransaction((db) =>
        managers(db, server, library).some((instance) => instance.id === m.id)
      ))
  ) {
    return c.json({ complete: false, message: 'Library assignment changed. Refresh the list.' });
  }
  // Both global and mapped-library syncs already own a queue walk for this manager.
  // Starting another generation while they run invalidates the evidence they will publish.
  const pending = withTransaction((db) =>
    rows<{ id: number; library_key: string | null }>(
      db,
      `SELECT s.id,s.library_key FROM sync_log s WHERE s.server_id=? AND s.status='pending'
      AND (s.library_key IS NULL OR EXISTS (SELECT 1 FROM arr_library_mappings map
        WHERE map.server_id=s.server_id AND map.arr_instance_id=? AND map.library_key=s.library_key))
      AND (? IS NULL OR s.library_key IS NULL OR s.library_key=?) LIMIT 1`,
      server,
      m.id,
      library || null,
      library || null,
    )[0]
  );
  if (pending) {
    if (fullMovieCheck && pending.library_key !== null) {
      return c.json({
        complete: false,
        message:
          'A library sync is running. Check again after it finishes to verify all mapped movie libraries.',
      });
    }
    return c.json({ complete: false, syncId: pending.id });
  }
  if (!checkLibrary && !fullMovieCheck) {
    const key = JSON.stringify([server, m.id, m.updated_at]);
    let task = running.get(key);
    if (!task) {
      task = checkQueue(server, m, new AbortController().signal).finally(() => running.delete(key));
      running.set(key, task);
    }
    return c.json(await task);
  }
  try {
    const { resolveActiveServer } = await import('../../integrations/plex/index.ts');
    const { triggerLibrarySync, triggerFullSync } = await import('../sync/manager.ts');
    const active = await resolveActiveServer();
    if (active.serverId !== server) return c.json({ error: 'Server changed' }, 409);
    const result = fullMovieCheck
      ? triggerFullSync(active)
      : triggerLibrarySync(active, checkLibrary);
    if ('syncId' in result) return c.json({ complete: false, syncId: result.syncId });
    const joins = withTransaction((db) =>
      rows(
        db,
        "SELECT 1 FROM sync_log WHERE server_id=? AND id=? AND status='pending' AND (library_key IS NULL OR library_key=?)",
        server,
        result.conflict,
        checkLibrary,
      ).length > 0
    );
    return c.json(
      joins ? { complete: false, syncId: result.conflict } : {
        complete: false,
        message: 'Another operation is busy. Check this library again when it finishes.',
      },
    );
  } catch {
    return c.json({ complete: false, message: 'The library check could not start.' });
  }
});
router.get('/outcome', (c) => {
  const server = c.get('activeServerId');
  const id = incidentKey(c.req.query('id'), server);
  if (!id || server === null) return c.notFound();
  return c.json(withTransaction((db) => {
    if (id[2] === 'movie') {
      const [, instance, , library, ref] = id;
      const config = configuration(db, server);
      const complete = rows(
        db,
        "SELECT 1 FROM missing_audit_scopes WHERE server_id=? AND instance_id=? AND library_key=? AND status='complete' AND fingerprint=?",
        server,
        instance,
        library,
        config.fingerprint,
      );
      if (!complete.length) {
        return { message: 'Catalog check incomplete. Earlier results may be stale.' };
      }
      const finding = rows(
        db,
        'SELECT 1 FROM missing_findings WHERE server_id=? AND instance_id=? AND library_key=? AND movie_id=? AND resolved_at IS NULL',
        server,
        instance,
        library,
        ref,
      );
      return {
        message: finding.length
          ? 'Catalog checked. The issue is still present.'
          : 'Catalog checked. The audit no longer reports this issue.',
      };
    }
    const config = configuration(db, server);
    const row = rows<
      {
        cleared_at: number | null;
        verification: string | null;
        members: string;
        availability: 'available' | 'missing' | 'unverified';
        managerType: string;
        queueCurrent: number;
        lib: string | null;
      }
    >(
      db,
      'WITH ' + queueCoverage +
        ' SELECT cleared_at,verification,members,availability,managerType,queueCurrent,lib FROM queueState WHERE instance_id=? AND group_key=?',
      server,
      config.fingerprint,
      tvFingerprint(db, server, config.fingerprint),
      id[1],
      id[4],
    )[0];
    if (!row?.queueCurrent) return { message: 'Queue coverage is incomplete.' };
    const v = row.verification ? JSON.parse(row.verification) : null;
    const memberCount = (JSON.parse(row.members) as number[]).length;
    const prefix = row.cleared_at !== null
      ? 'Warning cleared.'
      : 'The queue warning is still active.';
    if (row.managerType === 'radarr') {
      const detail = row.availability === 'available'
        ? 'The movie is available in Plex.'
        : row.availability === 'missing'
        ? 'The movie is missing from the checked Plex libraries.'
        : 'Plex availability has not been verified for this download.';
      return { message: prefix + ' ' + detail };
    }
    if (!v || row.lib !== id[3] || row.availability === 'unverified') {
      return { message: prefix + ' Plex availability has not been verified for this download.' };
    }
    const available: string[] = v.catalogAvailable ?? v.available;
    if (memberCount && available.length === memberCount) {
      return {
        message: `${prefix} Available in Plex · ${memberCount} ${
          memberCount === 1 ? 'episode' : 'episodes'
        } verified. ${available.slice(0, 50).join(', ')}${available.length > 50 ? '…' : ''}`,
      };
    }
    const missing: string[] = v.catalogMissing ?? [];
    return {
      message: `${prefix} ${available.length} of ${memberCount} episodes verified in Plex. ` +
        (missing.length
          ? `Missing from the matched show: ${missing.slice(0, 50).join(', ')}${
            missing.length > 50 ? '…' : ''
          }.`
          : 'Plex availability is unverified for the remaining episodes.'),
    };
  }));
});
router.post('/dismiss', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parts = incidentKey(body?.id, c.get('activeServerId'));
  if (!parts || typeof body?.dismissed !== 'boolean') {
    return c.json({ error: 'Invalid incident' }, 400);
  }
  const [server, id, kind, lib, ref] = parts;
  if (!withTransaction((db) => managers(db, server).some((m) => m.id === id))) return c.notFound();
  withTransaction((db) => {
    if (kind === 'queue') {
      execute(
        db,
        'UPDATE missing_queue_incidents SET dismissed=? WHERE instance_id=? AND group_key=?',
        Number(body.dismissed),
        id,
        ref,
      );
    } else {
      execute(
        db,
        'UPDATE missing_findings SET dismissed=? WHERE server_id=? AND instance_id=? AND library_key=? AND movie_id=?',
        Number(body.dismissed),
        server,
        id,
        lib,
        ref,
      );
    }
  });
  return c.json({ ok: true });
});
export default router;
