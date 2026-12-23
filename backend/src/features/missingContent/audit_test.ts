import {
  assertEquals,
  assertMatch,
  assertObjectMatch,
  assertRejects,
  assertStringIncludes,
} from '@std/assert';
import { resolve } from '@std/path';
import type { PlexClient, PlexRawMetadata } from '../../integrations/plex/index.ts';
import type { MissingContentResponse } from '../../../../shared/missingContent.ts';
const directory = await Deno.makeTempDir();
const path = resolve(directory, 'audit.db');
Deno.env.set('DB_PATH', path);
Deno.env.delete('PLEX_URL');
Deno.env.delete('PLEX_TOKEN');
const { runMigrations } = await import('../../db/migrate.ts');
await runMigrations(path, resolve(import.meta.dirname!, '../../../drizzle'));
const { withTransaction } = await import('../../db/index.ts');
const { execute, rows } = await import('./store.ts');
const { withMissingAudit: runAudit } = await import('./audit.ts');
// Exercise the same pending-to-success transition as the production sync manager.
async function withMissingAudit(...args: Parameters<typeof runAudit>) {
  const sync = args[2];
  withTransaction((db) =>
    execute(db, "UPDATE sync_log SET status='pending' WHERE id=? AND status='success'", sync)
  );
  const result = await runAudit(...args);
  withTransaction((db) =>
    execute(db, "UPDATE sync_log SET status='success' WHERE id=? AND status='pending'", sync)
  );
  return result;
}
const { default: router } = await import('./route.ts');
const { PlexClient: FixturePlexClient } = await import('../../integrations/plex/index.ts');
const plex = { identity: () => Promise.resolve('active') } as unknown as PlexClient;
function reset() {
  withTransaction((db) => {
    db.exec(`UPDATE settings SET active_server_id=NULL; DELETE FROM sync_log; DELETE FROM servers;
      INSERT INTO servers(id,machine_identifier,name,url,access_token,last_connected_at) VALUES(1,'active','Test','http://plex.invalid','secret',1),(2,'other','Other','http://other.invalid','secret',1);
      INSERT INTO settings(id,client_id,active_server_id) VALUES(1,'test',1) ON CONFLICT(id) DO UPDATE SET active_server_id=1;
      INSERT INTO libraries(server_id,key,title,type,synced_at) VALUES(1,'hd','HD','movie',1),(1,'4k','4K','movie',1);
      INSERT INTO arr_instances(id,server_id,type,name,url,api_key,created_at,updated_at) VALUES(1,1,'radarr','HD','http://radarr.invalid','secret',1,1),(2,1,'radarr','4K','http://radarr4k.invalid','secret',1,1);
      INSERT INTO arr_library_mappings(server_id,library_key,arr_instance_id) VALUES(1,'hd',1),(1,'4k',2);
      INSERT INTO arr_path_mappings(arr_instance_id,kind,arr_path,local_path) VALUES(1,'library','/arr','/store'),(2,'library','/arr','/store');
      INSERT INTO plex_path_mappings(server_id,library_key,plex_path,local_path,validation_plex_path,validation_local_path,validation_size,validated_at,created_at,updated_at) VALUES(1,'hd','/plex','/store','/plex/a','/store/a',1,1,1,1),(1,'4k','/plex','/store','/plex/a','/store/a',1,1,1,1);
      INSERT INTO sync_log(id,server_id,started_at,status,items_processed) VALUES(1,1,1,'pending',0);`);
  });
}
const movie = (id: number) => ({
  id,
  title: `Movie ${id}`,
  year: 2000,
  titleSlug: `movie-${id}`,
  tmdbId: id,
  hasFile: true,
  movieFileId: id,
  movieFile: { id, movieId: id, path: `/arr/${id}.mkv`, dateAdded: '2020-01-01T00:00:00Z' },
  overview: 'x'.repeat(4000),
});
const item = (id: number): PlexRawMetadata => ({
  ratingKey: String(id),
  title: `Movie ${id}`,
  type: 'movie',
  Guid: [{ id: `tmdb://${id}` }],
  Media: [{ id, Part: [{ file: `/plex/${id}.mkv` }] }],
});
async function audit(
  options: {
    movies?: ReturnType<typeof movie>[];
    hd?: PlexRawMetadata[];
    fourK?: PlexRawMetadata[];
    fail?: string;
    incomplete?: boolean;
    change?: () => void;
    signal?: AbortSignal;
    queue?: unknown[];
    scope?: string;
    syncId?: number;
  } = {},
) {
  const calls: string[] = [];
  const fetcher = ((input: RequestInfo | URL) => {
    const url = new URL(String(input));
    calls.push(url.host + url.pathname);
    if (options.fail === url.host) return Promise.resolve(new Response('no', { status: 503 }));
    return Promise.resolve(
      Response.json(
        url.pathname.endsWith('/queue')
          ? { totalRecords: options.queue?.length ?? 0, records: options.queue ?? [] }
          : options.movies ?? [movie(1)],
      ),
    );
  }) as typeof fetch;
  await withMissingAudit(
    plex,
    1,
    options.syncId ?? 1,
    options.scope ?? null,
    options.signal ?? new AbortController().signal,
    (sink) => {
      sink.page('hd', options.hd ?? []);
      sink.page('4k', options.fourK ?? []);
      if (!options.incomplete) {
        sink.complete('hd');
        sink.complete('4k');
      }
      options.change?.();
      return Promise.resolve();
    },
    fetcher,
  );
  return calls;
}
const findings = () =>
  withTransaction((db) =>
    rows<{ type: string; resolved_at: number | null; dismissed: number; library_key: string }>(
      db,
      'SELECT type,resolved_at,dismissed,library_key FROM missing_findings ORDER BY library_key,movie_id',
    )
  );
const blockedMovie = (id: number) => ({
  id,
  movieId: id,
  title: 'Downloaded release',
  status: 'completed',
  trackedDownloadState: 'importBlocked',
  trackedDownloadStatus: 'warning',
});
function queuedMovieStatuses() {
  return withTransaction((db) =>
    rows<{ status: string | null }>(
      db,
      `SELECT json_extract(q.movie_availability,'$.status') status FROM missing_queue_incidents q
     WHERE q.instance_id=1 ORDER BY json_extract(q.members,'$[0]')`,
    ).map((row) => row.status)
  );
}
Deno.test('blocked downloads compare their Radarr movie with file-backed Plex identities even before import', async () => {
  reset();
  const movies = [1, 2, 3, 4, 5].map((id) => ({ ...movie(id), hasFile: false, imdbId: 'tt' + id }));
  const calls = await audit({
    movies,
    queue: movies.map((m) => blockedMovie(m.id)),
    hd: [
      { ...item(1), title: 'A different display title' },
      { ...item(3), Guid: [{ id: 'tmdb://3' }, { id: 'imdb://tt333' }] },
      {
        ...item(4),
        Media: [{
          id: 4,
          Part: [
            { file: '/plex/4-part-1.mkv' },
            { file: '/plex/4-part-2.mkv', exists: false },
          ],
        }],
      },
      { ...item(5), Guid: [{ id: 'tmdb://555' }] },
    ],
  });
  assertEquals(queuedMovieStatuses(), [
    'available',
    'missing',
    'unverified',
    'unverified',
    'unverified',
  ]);
  assertEquals(calls.length, 4);
  const defaults = await issues('?instance=1');
  assertEquals(defaults.rows.map((r) => r.type === 'queue' && r.availability), ['missing']);
  assertEquals(defaults.movies, 1);
  assertEquals((await issues('?instance=1&type=unverified')).total, 3);
  assertEquals((await issues('?instance=1&type=queue')).total, 5);
  for (const status of ['pending', 'error']) {
    withTransaction((db) => execute(db, 'UPDATE sync_log SET status=? WHERE id=1', status));
    assertEquals((await issues('?instance=1')).total, 0);
    assertEquals((await issues('?instance=1&type=unverified')).total, 5);
  }
});
Deno.test('queue movie checks withhold absence for conflicting file evidence and unidentified owners', async () => {
  reset();
  const alternate = { ...item(99), Media: [{ id: 99, Part: [{ file: '/plex/1.mkv' }] }] };
  await audit({
    movies: [movie(1), { ...movie(2), tmdbId: 0 }],
    queue: [1, 2, 3].map(blockedMovie),
    hd: [alternate],
  });
  assertEquals(queuedMovieStatuses(), ['unverified', 'unverified', 'unverified']);
});
Deno.test('queue movie absence needs comparable identities across every mapped library and a complete audit', async () => {
  reset();
  withTransaction((db) =>
    execute(db, "UPDATE arr_library_mappings SET arr_instance_id=1 WHERE library_key='4k'")
  );
  const queue = [blockedMovie(1)];
  await audit({ queue, fourK: [item(1)] });
  assertEquals(queuedMovieStatuses(), ['available']);
  await audit({ queue, hd: [{ ...item(99), Guid: [] }] });
  assertEquals(queuedMovieStatuses(), ['unverified']);
  await audit({ queue });
  assertEquals(queuedMovieStatuses(), ['missing']);
  await audit({ scope: 'hd', queue });
  const current = withTransaction((db) =>
    rows(
      db,
      `SELECT 1 FROM missing_queue_incidents q JOIN missing_queue_checks c USING(instance_id)
     WHERE q.instance_id=1 AND json_extract(q.movie_availability,'$.generation')=c.generation`,
    )
  );
  assertEquals(current.length, 0);
});
async function page(query = '') {
  const res = await router.request('/' + query);
  assertEquals(res.status, 200);
  return res.json() as Promise<MissingContentResponse>;
}
Deno.test('complete independent scopes, metadata evidence and version matching', async () => {
  reset();
  await audit({
    movies: [movie(1), movie(2), movie(3), movie(4)],
    hd: [{ ...item(2), Guid: [{ id: 'tmdb://99' }] }, {
      ...item(3),
      Media: [{ id: 3, Part: [{ file: '/plex/alternate.mkv' }] }],
    }, { ...item(4), Guid: [] }],
  });
  assertEquals(findings().map((f) => f.type), [
    'missing',
    'missing',
    'missing',
    'missing',
    'missing',
    'metadata',
    'version',
    'metadata',
  ]);
  const saved = await page('?library=hd');
  assertEquals(saved.total, 4);
  assertEquals(saved.counts, { missing: 1, metadata: 2, version: 1, unable: 0 });
  assertEquals(saved.rows.map((r) => r.evidence.diagnosis?.code), [
    'missing_from_plex',
    'metadata_conflict',
    'copy_unverified',
    'metadata_ids_missing',
  ]);
  const filtered = await page('?library=hd&type=metadata');
  assertEquals(filtered.counts, { missing: 0, metadata: 2, version: 0, unable: 0 });
  assertEquals(filtered.total, 2);
  assertEquals((await issues('?library=hd')).rows.map((r) => r.type), ['missing']);
  assertEquals((await issues('?library=hd&type=mismatch')).total, 1);
  withTransaction((db) =>
    execute(
      db,
      `UPDATE missing_findings SET evidence=json_set(evidence,
       '$.movie.imdb','tt123','$.matches[0].imdb',json('["tt123"]'))
     WHERE library_key='hd' AND movie_id=2`,
    )
  );
  assertEquals((await issues('?library=hd')).rows.filter((r) => r.type === 'metadata').length, 0);
  assertEquals((await issues('?library=hd&type=metadata')).total, 2);
  assertEquals((await page('?type=review&library=hd')).counts.metadata, 0);
  assertEquals(saved.rows.every((r) => !r.stale), true);
  assertEquals(JSON.stringify(saved).includes('secret'), false);
});
Deno.test('one inventory per instance even with multiple mapped libraries', async () => {
  reset();
  withTransaction((db) =>
    execute(
      db,
      'INSERT INTO arr_library_mappings(server_id,library_key,arr_instance_id) VALUES(1,?,1)',
      '4k',
    )
  );
  const calls = await audit();
  assertEquals(calls.filter((c) => c === 'radarr.invalid/api/v3/movie').length, 1);
  assertEquals(findings().length, 3);
});
Deno.test('failed service retains stale results; another instance succeeds; later resolution', async () => {
  reset();
  await audit();
  await audit({ fail: 'radarr.invalid', fourK: [item(1)] });
  let data = await page();
  assertEquals(data.total, 1);
  assertEquals(data.rows[0].stale, true);
  assertEquals(data.scopes.find((s) => s.instanceId === 2)?.status, 'complete');
  await audit({ hd: [item(1)], fourK: [item(1)] });
  data = await page();
  assertEquals(data.total, 0);
  assertEquals(findings().every((f) => f.resolved_at !== null), true);
});
Deno.test('failed/incomplete Plex coverage never publishes or resolves and duplicates invalidate', async () => {
  reset();
  await audit();
  await audit({ hd: [item(1)], fourK: [item(1)], incomplete: true });
  assertEquals(findings().every((f) => f.resolved_at === null), true);
  await audit({ hd: [item(1), item(1)], fourK: [item(1)] });
  assertEquals((await page()).rows[0].stale, true);
});
Deno.test('configuration changes, server switches, cancellation and obsolete runs cannot publish', async () => {
  for (
    const change of [
      () =>
        withTransaction((db) =>
          execute(db, "UPDATE arr_instances SET url='http://changed.invalid' WHERE id=1")
        ),
      () => withTransaction((db) => execute(db, 'UPDATE settings SET active_server_id=2')),
      () => withTransaction((db) => execute(db, "UPDATE sync_log SET status='error' WHERE id=1")),
    ]
  ) {
    reset();
    await audit({ change });
    assertEquals(findings().length, 0);
  }
  reset();
  const abort = new AbortController();
  await audit({ signal: abort.signal, change: () => abort.abort() });
  assertEquals(findings().length, 0);
});
Deno.test('unknown namespace, title-only match, pending and recent imports are unable to verify', async () => {
  reset();
  withTransaction((db) => execute(db, 'DELETE FROM arr_path_mappings'));
  await audit({ hd: [{ ...item(50), title: 'Movie 1' }] });
  assertEquals(findings().every((f) => f.type === 'unable'), true);
  reset();
  await audit({ queue: [{ id: 1, movieId: 1 }] });
  assertEquals(findings().every((f) => f.type === 'unable'), true);
  reset();
  const m = movie(1);
  m.movieFile.dateAdded = new Date().toISOString();
  await audit({ movies: [m] });
  assertEquals(findings().every((f) => f.type === 'unable'), true);
});
Deno.test('malformed or duplicate Radarr records, incomplete queue and identity mismatch retain findings', async () => {
  reset();
  await audit();
  await audit({ movies: [movie(1), movie(1)] });
  assertEquals((await page()).rows.every((r) => r.stale), true);
  await audit({ queue: [{ id: 1 }] });
  assertEquals((await page()).rows.every((r) => r.stale), true);
  await withMissingAudit(
    { identity: () => Promise.resolve('foreign') } as unknown as PlexClient,
    1,
    1,
    null,
    new AbortController().signal,
    (sink) => {
      sink.page('hd', []);
      sink.complete('hd');
      return Promise.resolve();
    },
  );
  assertEquals((await page()).rows.every((r) => r.stale), true);
});
Deno.test('dismissals work without Plex keys, ignored matches are hidden, results paginate', async () => {
  reset();
  await audit({ movies: Array.from({ length: 60 }, (_, i) => movie(i + 1)) });
  const data = await page('?library=hd');
  assertEquals(data.total, 60);
  assertEquals(data.counts.missing, 60);
  assertEquals((await page('?library=hd&offset=50')).counts.missing, 60);
  assertEquals(data.rows.length, 50);
  assertEquals((await page('?library=hd&offset=50')).rows.length, 10);
  const res = await router.request('/dismiss', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ instanceId: 1, libraryKey: 'hd', movieId: 1, dismissed: true }),
  });
  assertEquals(res.status, 200);
  assertEquals((await page('?library=hd')).total, 59);
  await audit({ movies: Array.from({ length: 60 }, (_, i) => movie(i + 1)) });
  assertEquals((await page('?library=hd')).total, 59);
  withTransaction((db) => {
    execute(
      db,
      "INSERT INTO items(server_id,rating_key,library_key,title,type,updated_at) VALUES(1,'1','hd','Movie 1','movie',1)",
    );
    execute(db, "INSERT INTO ignored_content(server_id,rating_key,created_at) VALUES(1,'1',1)");
  });
  await audit({ hd: [{ ...item(1), Guid: [] }], movies: [movie(1)] });
  assertEquals((await page('?library=hd')).total, 0);
  assertEquals((await page('?library=hd&dismissed=true')).total, 1);
});
Deno.test('task failure leaves completed independent scope eligible and staging always cleared', async () => {
  reset();
  await assertRejects(() =>
    withMissingAudit(
      plex,
      1,
      1,
      null,
      new AbortController().signal,
      () => Promise.reject(new Error('Plex failed')),
    )
  );
  assertEquals(findings().length, 0);
  assertEquals(withTransaction((db) => rows(db, 'SELECT * FROM missing_stage_plex')).length, 0);
});

Deno.test('case-insensitive trusted paths reconcile IDs and mapping revisions invalidate saved results', async () => {
  reset();
  withTransaction((db) =>
    execute(db, "UPDATE plex_path_mappings SET case_sensitive=0 WHERE library_key='hd'")
  );
  const matching = item(1);
  matching.Guid = [{ id: 'tmdb://99' }];
  matching.Media = [{ id: 1, Part: [{ file: '/PLEX/1.MKV' }] }];
  await audit({ hd: [matching] });
  assertEquals((await page('?library=hd')).rows[0].type, 'metadata');
  withTransaction((db) =>
    execute(db, "UPDATE plex_path_mappings SET revision=revision+1 WHERE library_key='hd'")
  );
  assertEquals((await page('?library=hd')).rows[0].stale, true);
});
Deno.test('an overlapping newer audit owns publication; reads never call provider inventories', async () => {
  reset();
  await audit({
    change: () => withTransaction((db) => execute(db, 'UPDATE missing_audit_scopes SET sync_id=2')),
  });
  assertEquals(findings().length, 0);
  const previous = globalThis.fetch;
  globalThis.fetch = () => Promise.reject(new Error('Provider read forbidden'));
  try {
    assertEquals((await page()).total, 0);
  } finally {
    globalThis.fetch = previous;
  }
});

Deno.test('contradictory Plex library ownership cannot establish presence', async () => {
  reset();
  await audit();
  await audit({ hd: [{ ...item(1), librarySectionID: '4k' }], fourK: [item(1)] });
  const data = await page('?library=hd');
  assertEquals(data.rows.length, 1);
  assertEquals(data.rows[0].stale, true);
});

Deno.test('saved finding posters use scoped Radarr artwork without exposing credentials', async () => {
  reset();
  await audit();
  const saved = await page('?library=hd');
  const poster = saved.rows[0].posterUrl!;
  assertEquals(poster, '/api/tools/missing-content/poster/1/1/hd/1');
  withTransaction((db) =>
    execute(db, "UPDATE arr_instances SET url='http://radarr.invalid/radarr/api/v3/' WHERE id=1")
  );
  const originalFetch = globalThis.fetch;
  let calls = 0;
  let status = 200;
  let type = 'image/jpeg';
  globalThis.fetch = ((url, init) => {
    calls++;
    assertEquals(String(url), 'http://radarr.invalid/radarr/api/v3/mediacover/1/poster-250.jpg');
    assertEquals(new Headers(init?.headers).get('X-Api-Key'), 'secret');
    assertEquals(init?.redirect, 'error');
    return Promise.resolve(
      new Response(new Uint8Array([255, 216, 255]), { status, headers: { 'Content-Type': type } }),
    );
  }) as typeof fetch;
  try {
    const local = poster.replace('/api/tools/missing-content', '');
    const response = await router.request(local);
    assertEquals(response.status, 200);
    assertEquals(response.headers.get('content-type'), 'image/jpeg');
    assertEquals(response.headers.get('cache-control'), 'private, max-age=3600');
    assertEquals(response.headers.get('x-api-key'), null);
    assertEquals(new Uint8Array(await response.arrayBuffer()), new Uint8Array([255, 216, 255]));
    for (
      const path of [
        '/poster/2/1/hd/1',
        '/poster/1/1/other/1',
        '/poster/1/1/hd/999',
        '/poster/1/1/hd/NaN',
      ]
    ) {
      assertEquals((await router.request(path)).status, 404);
    }
    assertEquals(calls, 1);
    type = 'text/html';
    assertEquals((await router.request(local)).status, 404);
    type = 'image/jpeg';
    status = 401;
    assertEquals((await router.request(local)).status, 404);
    globalThis.fetch = () => Promise.reject(new Error('unreachable'));
    assertEquals((await router.request(local)).status, 404);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test('review and unverified views filter before pagination and share scoped overview counts', async () => {
  reset();
  await audit({ movies: Array.from({ length: 65 }, (_, index) => movie(index + 1)) });
  withTransaction((db) => {
    execute(
      db,
      `UPDATE missing_findings SET type=CASE WHEN movie_id <= 60 THEN 'unable' ELSE 'metadata' END,
       evidence=json_set(evidence,'$.matches',json('[{"exact":true,"tmdb":["999"],"imdb":[],"ratingKey":"999","paths":[],"title":"Other movie"}]')) WHERE library_key='hd'`,
    );
  });
  const review = await page('?type=review&library=hd');
  assertEquals(review.total, 5);
  assertEquals(review.rows.length, 5);
  assertEquals(review.rows.every((row) => row.type === 'metadata'), true);
  assertEquals(review.counts, { missing: 0, metadata: 5, version: 0, unable: 0 });
  assertEquals(review.overviewCounts, { missing: 0, metadata: 5, version: 0, unable: 60 });
  const unverified = await page('?type=inconclusive&library=hd&offset=50');
  assertEquals(unverified.total, 60);
  assertEquals(unverified.rows.length, 10);
  assertEquals(unverified.rows.every((row) => row.type === 'unable'), true);
  assertEquals(unverified.overviewCounts, review.overviewCounts);
  withTransaction((db) =>
    execute(db, "UPDATE missing_findings SET dismissed=1 WHERE library_key='hd' AND movie_id=1")
  );
  assertEquals((await page('?type=review&library=hd')).overviewCounts?.unable, 59);
  assertEquals((await page('?type=review&library=hd&dismissed=true')).overviewCounts?.unable, 60);
  const otherLibrary = await page('?type=review&library=4k');
  assertEquals(otherLibrary.total, 65);
  assertEquals(otherLibrary.overviewCounts?.unable, 0);
});
import type { IssueList } from '../../../../shared/missingIncidents.ts';
const issues = async (query = ''): Promise<IssueList> => {
  const res = await router.request('/incidents' + query);
  assertEquals(res.status, 200);
  return res.json();
};
function connectSonarr(mapped = false) {
  withTransaction((db) => {
    db.exec(
      "INSERT INTO arr_instances(id,server_id,type,name,url,api_key,created_at,updated_at) VALUES(3,1,'sonarr','TV manager','http://sonarr.invalid/base','test',1,1)",
    );
    if (mapped) {
      db.exec(
        "INSERT INTO libraries(server_id,key,title,type,synced_at) VALUES(1,'tv','Television','show',1);INSERT INTO arr_library_mappings(server_id,library_key,arr_instance_id) VALUES(1,'tv',3)",
      );
    }
  });
}
const warning = (id: number, downloadId: string, title: string, seriesId: number | null = 7) => ({
  id,
  episodeId: seriesId ? id : null,
  seriesId,
  title,
  downloadId,
  downloadClient: 'fixture',
  trackedDownloadState: 'importBlocked',
  trackedDownloadStatus: 'warning',
  status: 'completed',
  statusMessages: [{ title: 'Title mismatch', messages: ['Matched by grab history.'] }],
});
Deno.test('shared Sonarr mapping does not offer library retries after a scoped sync', async () => {
  reset();
  connectSonarr(true);
  const { tvFingerprint } = await import('./tv.ts');
  const { configuration } = await import('./store.ts');
  withTransaction((db) =>
    execute(
      db,
      "INSERT INTO missing_tv_scopes(instance,library,sync,fingerprint,complete,reason) VALUES(3,'tv',1,?,1,'')",
      tvFingerprint(db, 1, configuration(db, 1).fingerprint),
    )
  );
  withTransaction((db) =>
    db.exec(`
    DELETE FROM arr_path_mappings WHERE arr_instance_id=1;
    INSERT INTO libraries(server_id,key,title,type,synced_at) VALUES(1,'anime','Anime','show',1);
    INSERT INTO arr_library_mappings(server_id,library_key,arr_instance_id) VALUES(1,'anime',3);
    INSERT INTO missing_tv_scopes(instance,library,sync,fingerprint,complete,reason)
      VALUES(3,'anime',1,'old',0,'Plex or manager coverage incomplete.');
  `)
  );
  // A manager with no relevant releases needs neither a catalog retry nor a limitation.
  const idle = await issues();
  assertEquals(idle.limitations?.some((note) => note.includes('multiple TV libraries')), false);
  assertEquals(idle.coverage.some((c) => c.instanceId === 3 && c.kind === 'catalog'), false);
  for (const scope of ['tv', 'anime', undefined]) {
    const calls = await audit({ scope, queue: [warning(1, 'pack', 'Example.S01')] });
    assertEquals(calls.filter((call) => call.startsWith('sonarr.invalid')), [
      'sonarr.invalid/base/api/v3/queue',
    ]);
    const page = await issues('?instance=3&type=unverified');
    assertEquals(page.coverage.filter((c) => c.instanceId === 3).map((c) => [c.kind, c.complete]), [
      ['queue', true],
    ]);
    assertEquals(page.limitations, []);
    assertEquals(page.rows[0]?.type === 'queue' && page.rows[0].sharedTvLibraries, true);
    assertEquals(page.rows[0]?.libraryKey, '');
    assertEquals(
      withTransaction((db) => rows(db, 'SELECT DISTINCT fingerprint FROM missing_tv_scopes')),
      [],
    );
  }
  await audit({ scope: 'tv', fail: 'sonarr.invalid' });
  assertEquals(
    (await issues()).coverage.find((c) => c.instanceId === 3 && c.kind === 'queue')?.complete,
    false,
  );
  withTransaction((db) =>
    db.exec("DELETE FROM arr_library_mappings WHERE arr_instance_id=3 AND library_key='anime'")
  );
  const remapped = await issues('?instance=3');
  assertEquals(remapped.limitations?.some((note) => note.includes('multiple TV libraries')), false);
  assertEquals(
    remapped.coverage.find((c) => c.instanceId === 3 && c.libraryKey === 'tv')?.complete,
    false,
  );
});
Deno.test('unified incidents group across pages, count distinct members, isolate generations and retain failed coverage', async () => {
  reset();
  connectSonarr();
  await audit({ movies: Array.from({ length: 53 }, (_, i) => movie(i + 1)) });
  const { checkQueue, beginQueue, managers } = await import('./queue.ts');
  const m = withTransaction((db) => managers(db, 1).find((x) => x.type === 'sonarr')!);
  const records = Array.from(
    { length: 120 },
    (_, i) =>
      warning(
        i + 1,
        'season-' + (i < 34 ? 1 : i < 94 ? 2 : 3),
        'Batman S' + (i < 34 ? 1 : i < 94 ? 2 : 3),
      ),
  );
  records.unshift(
    ...Array.from(
      { length: 100 },
      (_, i) => ({ ...warning(500 + i, 'other', 'Downloading'), status: 'downloading' }),
    ),
  );
  records.push(warning(330, 'mignon', 'MIGNON', null));
  const fetcher: typeof fetch = (input) => {
    const url = new URL(String(input));
    assertEquals(url.searchParams.get('includeUnknownSeriesItems'), 'true');
    const start = (Number(url.searchParams.get('page')) - 1) * 200;
    return Promise.resolve(
      Response.json({ totalRecords: records.length, records: records.slice(start, start + 200) }),
    );
  };
  const signal = new AbortController().signal;
  assertEquals((await checkQueue(1, m, signal, fetcher)).complete, true);
  let page = await issues('?type=queue');
  assertEquals([page.total, page.episodes], [4, 120]);
  assertEquals(page.rows.map((r) => r.type === 'queue' ? r.members : null), [34, 60, 26, 0]);
  assertEquals((await issues('?library=unassigned')).total, 0);
  assertEquals((await issues('?library=unassigned&type=unverified')).total, 4);
  assertEquals((await issues('?offset=50')).rows.length, 50);
  assertEquals(
    page.rows.every((r) =>
      r.type === 'queue' && r.managerUrl === 'http://sonarr.invalid/base/activity/queue'
    ),
    true,
  );
  const generation = beginQueue(1, m);
  records[201] = records[200];
  assertEquals((await checkQueue(1, m, signal, fetcher)).complete, false);
  assertEquals((await issues('?type=queue')).rows.every((r) => r.stale), true);
  records.length = 0;
  assertEquals((await checkQueue(1, m, signal, fetcher, undefined, generation)).complete, false);
  page = await issues('?type=queue');
  assertEquals(page.total, 4);
  assertEquals((await checkQueue(1, m, signal, fetcher)).complete, true);
  assertEquals((await issues('?type=queue')).total, 0);
});
function saveShow(rating: string, title: string, tvdb: number, year = 2020) {
  withTransaction((db) =>
    execute(
      db,
      "INSERT OR REPLACE INTO items(server_id,rating_key,library_key,title,type,tvdb_id,updated_at,year) VALUES(1,?,'tv',?,'show',?,1,?)",
      rating,
      title,
      tvdb,
      year,
    )
  );
}
function trackedPlex(
  title: string,
  episodes: () => PlexRawMetadata[],
  calls: string[],
  truncated = () => false,
  episodeDetails?: () => PlexRawMetadata[],
) {
  return new FixturePlexClient('http://plex.invalid', 'token', 'client', (input) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    if (url.pathname === '/identity') {
      return Promise.resolve(Response.json({ MediaContainer: { machineIdentifier: 'active' } }));
    }
    const show = {
      type: 'show',
      ratingKey: 'b',
      librarySectionID: 'tv',
      title,
      Guid: [{ id: 'tvdb://70' }],
    };
    assertEquals(url.searchParams.get('includeGuids'), '1');
    const leaves = url.pathname === '/library/metadata/b/allLeaves';
    const details = episodeDetails && url.pathname === '/library/metadata/101';
    if (!leaves && !details) assertEquals(url.pathname, '/library/metadata/b');
    const page = leaves ? episodes() : details ? episodeDetails() : [show];
    return Promise.resolve(
      Response.json({
        MediaContainer: {
          size: page.length,
          totalSize: page.length + Number(leaves && truncated()),
          Metadata: page,
        },
      }),
    );
  });
}
Deno.test('mapped Sonarr pack preserves membership across external import, partial Plex indexing, and resolution', async () => {
  reset();
  connectSonarr(true);
  const hash = 'a'.repeat(40);
  let queued = true, indexed = 1, missingTvdb = false, failIdentity = false;
  let recoverId = false;
  const series = { id: 7, tvdbId: 70, title: 'Batman' };
  const episodes = [1, 2, 3].map((i) => ({
    id: i,
    seriesId: 7,
    seasonNumber: 3,
    episodeNumber: i,
    episodeFileId: 100 + i,
    tvdbId: 1000 + i,
    monitored: true,
  }));
  const files = episodes.map((e) => ({
    id: e.episodeFileId,
    seriesId: 7,
    path: '/tv/' + e.id + '.mkv',
    relativePath: e.id + '.mkv',
    size: 100,
    dateAdded: '2020-01-01T00:00:00Z',
  }));
  const calls: string[] = [];
  const fetcher: typeof fetch = (input) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    if (failIdentity && url.pathname.endsWith('/series/7')) {
      throw new Error('https://sonarr.invalid/?apikey=private-key failed on /private/media.mkv');
    }
    const records = queued ? [warning(1, hash, 'Batman.S03'), warning(2, hash, 'Batman.S03')] : [];
    const payload = url.pathname.endsWith('/queue')
      ? { records, totalRecords: records.length }
      : url.pathname.endsWith('/series') && url.pathname.includes('/history/')
      ? episodes.slice(0, 2).map((e) => ({
        eventType: 'downloadFolderImported',
        downloadId: hash,
        episodeId: e.id,
        data: { fileId: String(e.episodeFileId), importedPath: files[e.id - 1].path },
      }))
      : url.pathname.endsWith('/series/7')
      ? series
      : url.pathname.endsWith('/episodefile')
      ? files
      : episodes;
    return Promise.resolve(Response.json(payload));
  };
  const plexCalls: string[] = [];
  let truncated = false, foreign = false, differentTvdb = false, incompleteMedia = false;
  let repeated = false;
  let malformedFields: Record<string, unknown> = {};
  saveShow('b', 'Batman', 70);
  withTransaction((db) =>
    db.exec(
      "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<999) INSERT INTO items(server_id,rating_key,library_key,title,type,tvdb_id,updated_at) SELECT 1,'show'||i,'tv','Unrelated','show',1000+i,1 FROM n",
    )
  );
  const scopedPlex = trackedPlex(
    'Batman',
    () =>
      episodes.slice(0, indexed).map((e) => ({
        type: 'episode',
        ratingKey: repeated ? '123' : String(100 + e.id),
        title: 'Episode',
        index: e.id,
        parentIndex: 3,
        parentRatingKey: 's',
        grandparentRatingKey: foreign ? 'unrelated' : 'b',
        Guid: [{
          id: missingTvdb ? 'imdb://tt55' : 'tvdb://' + (differentTvdb ? 56789 : e.tvdbId),
        }],
        Media: [{
          Part: [
            { file: '/plex/' + e.id + '.mkv' },
            ...(incompleteMedia ? [{ file: '/plex/part2.mkv', accessible: false }] : []),
          ],
        }],
        ...malformedFields,
      })),
    plexCalls,
    () => truncated,
    () => [{
      type: 'episode',
      title: 'Episode',
      ratingKey: '101',
      librarySectionID: 'tv',
      parentRatingKey: 's',
      grandparentRatingKey: 'b',
      parentIndex: 3,
      index: 1,
      Guid: recoverId ? [{ id: 'tvdb://1001' }] : [{ id: 'imdb://tt55' }],
    }],
  );
  let sync = 1;
  const run = () =>
    withMissingAudit(
      scopedPlex,
      1,
      withTransaction((db) => {
        execute(
          db,
          "INSERT INTO sync_log(id,server_id,started_at,status,items_processed) VALUES(?,1,1,'pending',0)",
          ++sync,
        );
        return sync;
      }),
      'tv',
      new AbortController().signal,
      (sink) => {
        if (sync === 2) assertEquals([...calls, ...plexCalls], []);
        sink.tvComplete!('tv');
        return Promise.resolve();
      },
      fetcher,
    );
  const verification = () =>
    withTransaction((db) =>
      rows(db, 'SELECT verification FROM missing_queue_incidents WHERE instance_id=3')
    );
  const expectIncomplete = async (code: string, explanation: RegExp, numbered = false) => {
    const before = verification();
    const warnings: unknown[][] = [];
    const warn = console.warn;
    try {
      console.warn = (...args) => warnings.push(args);
      await run();
    } finally {
      console.warn = warn;
    }
    assertEquals(verification(), before);
    const coverage = (await issues('?instance=3')).coverage.find((c) => c.libraryKey === 'tv')!;
    assertEquals(coverage.complete, false);
    assertStringIncludes(coverage.reason, 'Sonarr Series ID: 7');
    assertStringIncludes(coverage.reason, 'Earlier findings retained.');
    assertMatch(coverage.reason, explanation);
    if (numbered) assertStringIncludes(coverage.reason, 'S03E01');
    assertEquals(warnings.length, 1);
    assertEquals(warnings[0][0], '[Missing Content] Series audit incomplete');
    assertObjectMatch(warnings[0][1] as Record<string, unknown>, {
      code,
      syncId: sync,
      instanceId: 3,
      seriesId: 7,
      ...(numbered ? { season: 3, episode: 1 } : {}),
    });
    // Include Error messages and stacks, which JSON.stringify would silently drop.
    const output = Deno.inspect([warnings, coverage], {
      depth: Infinity,
      strAbbreviateSize: Infinity,
    });
    for (
      const sensitive of ['private-key', 'sonarr.invalid', '/private/', '/plex/', '/tv/', hash]
    ) {
      assertEquals(output.includes(sensitive), false);
    }
  };
  await run();
  assertEquals(plexCalls, ['/identity', '/library/metadata/b', '/library/metadata/b/allLeaves']);
  assertEquals(calls.map((path) => path.replace('/base/api/v3/', '')).sort(), [
    'episode',
    'episodefile',
    'history/series',
    'queue',
    'series/7',
  ]);
  let page = await issues('?instance=3');
  assertEquals(page.coverage.find((c) => c.libraryKey === 'tv')?.complete, true);
  assertEquals(page.rows.map((r) => r.type === 'queue' && r.availability), ['missing']);
  assertEquals(page.episodes, 1);
  differentTvdb = true;
  await expectIncomplete('PLEX_NUMBERING_CONFLICT', /numbering|ordering/i, true);
  assertEquals((await issues('?instance=3')).total, 0);
  assertEquals((await issues('?instance=3&type=unverified')).total, 1);
  differentTvdb = false;
  incompleteMedia = true;
  await expectIncomplete('PLEX_MEDIA_INCOMPLETE', /file|media/i, true);
  assertEquals((await issues('?instance=3')).total, 0);
  assertEquals((await issues('?instance=3&type=unverified')).total, 1);
  incompleteMedia = false;
  malformedFields = { Guid: [null, { id: 'tvdb://1001' }] };
  await expectIncomplete('PLEX_GUID_INVALID', /malformed external ID/i, true);
  for (const Media of [{}, [null], [{ Part: [null] }]]) {
    malformedFields = { Media };
    await expectIncomplete('PLEX_MEDIA_INVALID', /malformed media/i, true);
  }
  malformedFields = {};
  queued = false;
  await run();
  const pack = (await issues('?type=queue')).rows[0];
  assertEquals(pack?.type === 'queue' && pack.progress?.available, ['S03E01']);
  assertEquals(pack?.type === 'queue' && pack.progress?.waiting, ['S03E02']);
  missingTvdb = true;
  await expectIncomplete('PLEX_TVDB_MISSING', /TVDB episode ID/i, true);
  page = await issues('?type=queue');
  assertEquals(
    page.coverage.find((c) => c.libraryKey === 'tv')?.seriesDiagnostic,
    {
      subject: 'Batman · S03E01',
      message:
        'Plex did not provide a valid TVDB episode ID. Check the episode match and refresh metadata in Plex.',
      identifiers: 'Sonarr Series ID: 7 · TVDB Series ID: 70 · Plex ID: 101',
      retained: true,
    },
  );
  assertEquals(page.rows[0].stale, true);
  const outcome = async () =>
    (await (await router.request('/incidents/outcome?id=' + encodeURIComponent(page.rows[0].id)))
      .json()).message;
  assertEquals((await outcome()).includes('Warning cleared'), true);
  withTransaction((db) =>
    execute(db, "UPDATE missing_tv_scopes SET fingerprint='obsolete' WHERE instance=3")
  );
  assertEquals(
    (await issues()).coverage.find((c) => c.libraryKey === 'tv')?.reason,
    'Run a library sync for episode verification.',
  );
  recoverId = true;
  await run();
  assertEquals(plexCalls.at(-1), '/library/metadata/101');
  const recovered = (await issues('?type=queue')).coverage.find((c) => c.libraryKey === 'tv');
  assertEquals([recovered?.complete, recovered?.reason, recovered?.seriesDiagnostic], [
    true,
    '',
    undefined,
  ]);
  missingTvdb = false;
  truncated = true;
  await expectIncomplete('PLEX_PAGE_INCOMPLETE', /page|inventory/i);
  assertEquals((await issues('?type=queue')).rows[0].stale, true);
  truncated = false;
  foreign = true;
  await expectIncomplete('PLEX_EPISODE_UNRELATED', /show|library/i);
  assertEquals((await issues('?type=queue')).rows[0].stale, true);
  foreign = false;
  failIdentity = true;
  await expectIncomplete('SONARR_IDENTITY_READ', /identity|read|retrieve/i);
  assertEquals(
    (await issues()).coverage.find((c) => c.libraryKey === 'tv')?.reason,
    'Could not read the series identity from Sonarr.\nSonarr Series ID: 7\nEarlier findings retained.',
  );
  failIdentity = false;
  episodes[0].episodeFileId = 999;
  await expectIncomplete('SONARR_FILE_MISSING', /file.*Sonarr Episode ID: 1/is);
  episodes[0].episodeFileId = files[0].id;
  indexed = 3;
  repeated = true;
  await expectIncomplete('PLEX_ITEM_REPEATED', /more than once.*Plex ID: 123/is);
  repeated = false;
  await run();
  assertEquals(
    withTransaction((db) =>
      rows(db, 'SELECT complete,reason FROM missing_tv_scopes WHERE instance=3')
    ),
    [{ complete: 1, reason: '' }],
  );
  assertEquals((await outcome()).includes('2 episodes verified'), true);
  assertEquals((await issues('?instance=3')).total, 0);
  plexCalls.length = calls.length = 0;
  await run();
  assertEquals(plexCalls, ['/identity']);
  assertEquals(calls, ['/base/api/v3/queue']);
});
Deno.test('Selling Sunset retains an active import warning and hides a cleared episode gap', async () => {
  reset();
  connectSonarr(true);
  let acquired = false, queued = true, plexOnly = false, missingId = true;
  const source = 'fixture-nzb-77', other = 'different-release';
  const ids = Array.from({ length: 11 }, (_, i) => i + 1);
  const fetcher: typeof fetch = (input) => {
    const path = new URL(String(input)).pathname;
    const files = ids.filter((id) => id !== 11 || acquired).map((id) => ({
      id,
      seriesId: 7,
      path: '/tv/' + id + '.mkv',
      relativePath: id + '.mkv',
      size: 500,
      dateAdded: '2021-01-01T00:00:00Z',
    }));
    if (path.endsWith('/queue')) {
      const records = queued ? [warning(11, source, 'Selling.Sunset.S09.COMPLETE')] : [];
      if (plexOnly) records.push(warning(71, 'mignon', 'MIGNON.2023.S01.COMPLETE', null));
      return Promise.resolve(Response.json({ records, totalRecords: records.length }));
    }
    const payload = path.includes('/history/')
      ? files.map((f) => ({
        seriesId: 7,
        episodeId: f.id,
        downloadId: f.id === 11 ? other : source,
        eventType: 'downloadFolderImported',
        data: { FileId: String(f.id), importedPath: f.path },
      }))
      : path.endsWith('/series/7')
      ? { id: 7, tvdbId: 70, title: 'Selling Sunset', titleSlug: 'selling-sunset' }
      : path.endsWith('/episodefile')
      ? files
      : ids.map((id) => ({
        id,
        seriesId: 7,
        tvdbId: missingId && id === 11 ? undefined : 100 + id,
        seasonNumber: 9,
        episodeNumber: id,
        monitored: true,
        episodeFileId: id === 11 && !acquired ? 0 : id,
      }));
    return Promise.resolve(Response.json(payload));
  };
  saveShow('b', 'Selling Sunset', 70);
  const scopedPlex = trackedPlex(
    'Selling Sunset',
    () =>
      ids.filter((id) => id !== 11 || acquired || plexOnly).map((id) => ({
        type: 'episode',
        title: 'Episode',
        ratingKey: 'e' + id,
        parentRatingKey: 's9',
        grandparentRatingKey: 'b',
        index: id,
        parentIndex: 9,
        Guid: [{ id: 'tvdb://' + (100 + id) }],
        Media: [{ Part: [{ file: '/plex/' + id + '.mkv' }] }],
      })),
    [],
  );
  const run = () =>
    withMissingAudit(scopedPlex, 1, 1, 'tv', new AbortController().signal, (sink) => {
      sink.tvComplete!('tv');
      return Promise.resolve();
    }, fetcher);
  await run();
  const partial = (await issues('?instance=3')).coverage.find((c) => c.libraryKey === 'tv')!;
  assertEquals(partial.complete, false);
  assertEquals(partial.seriesDiagnostic?.subject, 'Selling Sunset');
  assertEquals(partial.seriesDiagnostic?.retained, false);
  assertMatch(partial.reason, /tracked release.*Sonarr Series ID: 7/s);
  missingId = false;
  await run();
  assertEquals((await issues('?type=queue')).total, 1);
  plexOnly = true;
  await run();
  assertEquals((await issues('?instance=3')).total, 0);
  const visible = await issues('?instance=3&type=unverified');
  assertEquals(visible.rows.map((r) => r.type === 'queue' && r.release), [
    'MIGNON.2023.S01.COMPLETE',
  ]);
  assertEquals(visible.coverage.find((c) => c.kind === 'catalog')?.complete, true);
  const verified = (await issues('?type=queue')).rows.find((r) =>
    r.title.startsWith('Selling Sunset')
  )!;
  assertEquals(verified.type === 'queue' && verified.catalog?.available.length, 11);
  plexOnly = false;
  queued = false;
  await run();
  assertEquals((await issues('?type=queue')).total, 0);
  acquired = true;
  await run();
  assertEquals((await issues('?type=queue')).total, 0);
  const outcome = await router.request('/incidents/outcome?id=' + encodeURIComponent(verified.id));
  assertEquals((await outcome.json()).message.includes('Warning cleared'), true);
  // A cleared pack whose only remaining episode was never acquired ages out of history.
  acquired = false;
  await run();
  withTransaction((db) =>
    db.exec(
      "UPDATE missing_queue_incidents SET cleared_at=1 WHERE title='Selling.Sunset.S09.COMPLETE'",
    )
  );
  await run();
  assertEquals(
    withTransaction((db) =>
      db.prepare(
        "SELECT count(*) FROM missing_queue_incidents WHERE title='Selling.Sunset.S09.COMPLETE'",
      ).value()
    ),
    [0],
  );
});
Deno.test('global sync saves title and year candidates for an ownerless queue entry without a provider lookup on page load', async () => {
  reset();
  connectSonarr(true);
  const record = warning(71, 'unknown-series', 'MIGNON.2023.S01.COMPLETE', null);
  const calls: string[] = [];
  const fetcher: typeof fetch = (input) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    const records = url.hostname === 'sonarr.invalid' ? [record] : [];
    return Promise.resolve(Response.json({ records, totalRecords: records.length }));
  };
  const run = (years: number[], complete = true, large = false) =>
    withMissingAudit(plex, 1, 1, null, new AbortController().signal, (sink) => {
      withTransaction((db) =>
        execute(db, "DELETE FROM items WHERE server_id=1 AND library_key='tv'")
      );
      years.forEach((year, i) => saveShow('show' + i, 'Mignon', i + 1, year));
      if (large) {
        withTransaction((db) =>
          db.exec(
            "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<4097) INSERT INTO items(server_id,rating_key,library_key,title,type,updated_at) SELECT 1,'unrelated'||i,'tv','Unrelated','show',1 FROM n",
          )
        );
      }
      if (complete) sink.tvComplete!('tv');
      return Promise.resolve();
    }, fetcher);
  const lookup = async () => {
    const row = (await issues('?type=queue')).rows[0];
    if (row.type !== 'queue') throw Error('Missing warning');
    return row.showLookup;
  };
  await run([2023, 2021]);
  const count = calls.length;
  assertEquals((await lookup())?.ratingKey, 'show0');
  assertEquals((await lookup())?.status, 'found');
  assertEquals(calls.length, count);
  assertEquals(calls.every((path) => path.endsWith('/queue')), true);
  await run([2023, 2023]);
  assertEquals((await lookup())?.status, 'ambiguous');
  await run([2020]);
  assertEquals((await lookup())?.status, 'unmatched');
  await run([2023], true, true);
  assertEquals((await lookup())?.stale, true);
  await run([2023], false);
  assertEquals((await lookup())?.stale, true);
});

Deno.test('playback during an ownerless title check cannot skip a show at a page boundary', async () => {
  reset();
  connectSonarr(true);
  withTransaction((db) =>
    db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<300)
      INSERT INTO items(server_id,rating_key,library_key,title,type,year,last_viewed_at,updated_at)
      SELECT 1,CAST(i AS TEXT),'tv',CASE i WHEN 257 THEN 'Mignon' ELSE 'Other' END,'show',2023,i,1 FROM n`)
  );
  const { stageLocalShowTitles } = await import('./showLookup.ts');
  const playback = new Promise<void>((resolve) =>
    setTimeout(() => {
      withTransaction((db) =>
        execute(db, "UPDATE items SET last_viewed_at=1000 WHERE server_id=1 AND rating_key='1'")
      );
      resolve();
    }, 0)
  );
  const ok = await stageLocalShowTitles(
    1,
    1,
    new Set(['tv']),
    new Set(['["mignon",2023]']),
    new AbortController().signal,
  );
  await playback;
  assertEquals(ok, true);
  assertEquals(
    withTransaction((db) =>
      rows<{ rating_key: string }>(
        db,
        "SELECT rating_key FROM missing_stage_keys WHERE kind='show-title-year'",
      )
    ),
    [{ rating_key: '257' }],
  );
});

Deno.test('unique filename and exact bytes suggest a Plex listing without upgrading identity confidence', async () => {
  reset();
  withTransaction((db) => db.exec('DELETE FROM plex_path_mappings'));
  const raw = movie(1);
  Object.assign(raw.movieFile, { size: 12345 });
  const candidate = item(99);
  candidate.Media = [{ Part: [{ file: '/plex/1.mkv', size: 12345 }] }];
  await audit({ movies: [raw], hd: [candidate] });
  const read = async () => (await page('?library=hd')).rows[0];
  const first = await read();
  assertEquals(first.type, 'unable');
  assertEquals(first.evidence.matches, []);
  assertEquals(first.evidence.possiblePlexMovie?.ratingKey, '99');
  assertEquals(first.evidence.possiblePlexMovie?.conflictingId, 'tmdb');
  assertEquals((await issues('?library=hd')).total, 0);
  assertEquals((await issues('?library=hd&type=mismatch')).total, 1);
  await audit({ movies: [raw], hd: [{ ...candidate, Guid: [] }] });
  assertEquals((await issues('?library=hd&type=mismatch')).total, 0);
  assertEquals((await read()).evidence.possiblePlexMovie?.conflictingId, undefined);
  assertEquals((await issues('?library=hd')).total, 0);
  assertEquals((await issues('?library=hd&type=unable')).total, 1);
  await audit({ movies: [raw], hd: [candidate, { ...candidate, ratingKey: '100' }] });
  assertEquals((await read()).evidence.possiblePlexMovie, undefined);
  candidate.Media[0].Part![0].size = 12346;
  await audit({ movies: [raw], hd: [candidate] });
  assertEquals((await read()).evidence.possiblePlexMovie, undefined);
});

Deno.test('an unrelated unmapped path does not hide an identifiable catalog gap', async () => {
  reset();
  const raw = movie(1);
  Object.assign(raw.movieFile, { size: 12345 });
  const unrelated = item(99);
  unrelated.Media = [{ Part: [{ file: '/other/99.mkv', size: 9876 }] }];
  const count = async () => (await issues('?library=hd')).total;
  await audit({ movies: [raw], hd: [unrelated] });
  assertEquals(await count(), 1);
  for (
    const plausible of [{ ...unrelated, Guid: [] }, { ...unrelated, title: raw.title }, {
      ...unrelated,
      Media: [{ Part: [{ file: '/other/1.mkv', size: 12345 }] }],
    }]
  ) {
    await audit({ movies: [raw], hd: [plausible] });
    assertEquals(await count(), 0);
  }
});
