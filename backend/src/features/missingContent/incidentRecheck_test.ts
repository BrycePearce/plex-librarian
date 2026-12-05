import { assertEquals } from '@std/assert';
import { resolve } from '@std/path';

const directory = await Deno.makeTempDir();
const path = resolve(directory, 'incident-checks.db');
Deno.env.set('DB_PATH', path);
Deno.env.delete('PLEX_URL');
Deno.env.delete('PLEX_TOKEN');
const { runMigrations } = await import('../../db/migrate.ts');
await runMigrations(path, resolve(import.meta.dirname!, '../../../drizzle'));
const { withTransaction } = await import('../../db/index.ts');
const { configuration, execute, rows } = await import('./store.ts');
const { default: router } = await import('./route.ts');

function setup() {
  withTransaction((db) => {
    db.exec(`UPDATE settings SET active_server_id=NULL; DELETE FROM sync_log; DELETE FROM servers;
      INSERT INTO servers(id,machine_identifier,name,url,access_token,last_connected_at) VALUES(1,'active','Test','http://plex.invalid','secret',1);
      INSERT INTO settings(id,client_id,active_server_id) VALUES(1,'test',1) ON CONFLICT(id) DO UPDATE SET active_server_id=1;
      INSERT INTO libraries(server_id,key,title,type,synced_at) VALUES(1,'hd','HD','movie',1);
      INSERT INTO arr_instances(id,server_id,type,name,url,api_key,created_at,updated_at) VALUES(1,1,'radarr','HD','http://radarr.invalid','secret',1,1);
      INSERT INTO arr_library_mappings(server_id,library_key,arr_instance_id) VALUES(1,'hd',1);
      INSERT INTO missing_queue_checks(instance_id,generation,revision,attempted_at,status) VALUES(1,'original',1,1,'complete');`);
  });
}

Deno.test('catalog and queue retries join an ongoing scoped sync without superseding its queue coverage', async () => {
  setup();
  withTransaction((db) => {
    db.exec(
      "INSERT INTO sync_log(id,server_id,library_key,started_at,status,items_processed) VALUES(71,1,'hd',1,'pending',0)",
    );
  });
  async function check(library?: string) {
    const res = await router.request('/incidents/check', {
      method: 'POST',
      body: JSON.stringify({ server: 1, instanceId: 1, library }),
      headers: { 'Content-Type': 'application/json' },
    });
    assertEquals(res.status, 200);
    return await res.json();
  }
  assertEquals(await check('hd'), { complete: false, syncId: 71 });
  assertEquals(await check(), { complete: false, syncId: 71 });
  assertEquals((await check('unmapped')).syncId, undefined);
  assertEquals(
    withTransaction((db) => rows(db, 'SELECT generation,status FROM missing_queue_checks')),
    [{ generation: 'original', status: 'complete' }],
  );
});

Deno.test('movie outcome follows resolution immediately and count-free pages preserve filtered totals', async () => {
  setup();
  withTransaction((db) => {
    execute(
      db,
      "INSERT INTO missing_audit_scopes(server_id,instance_id,library_key,sync_id,fingerprint,attempted_at,status) VALUES(1,1,'hd',12,?,1,'complete')",
      configuration(db, 1).fingerprint,
    );
    db.exec(
      "INSERT INTO missing_findings(server_id,instance_id,library_key,movie_id,type,title,evidence,first_seen,last_seen) VALUES(1,1,'hd',7,'missing','Test','{}',1,1)",
    );
  });
  const id = encodeURIComponent(JSON.stringify([1, 1, 'movie', 'hd', '7']));
  const outcome = async () =>
    (await (await router.request('/incidents/outcome?id=' + id)).json()).message;
  const page = async (query: string) => await (await router.request('/incidents?' + query)).json();
  assertEquals(await outcome(), 'Catalog checked. The issue is still present.');
  assertEquals((await page('')).movies, 1);
  const light = await page('memberCounts=false&type=missing');
  assertEquals([light.total, light.rows.length, 'movies' in light, 'episodes' in light], [
    1,
    1,
    false,
    false,
  ]);
  const beyond = await page('memberCounts=false&offset=50');
  assertEquals([beyond.total, beyond.rows.length], [1, 0]);
  withTransaction((db) => db.exec('UPDATE missing_findings SET resolved_at=12'));
  assertEquals((await page('memberCounts=false')).total, 0);
  assertEquals(await outcome(), 'Catalog checked. The audit no longer reports this issue.');
});

Deno.test('clearing an ownerless queue release does not imply it reached Plex', async () => {
  setup();
  withTransaction((db) => {
    db.exec(
      "INSERT INTO missing_queue_incidents(instance_id,group_key,title,warning,members,first_seen,last_seen,cleared_at) VALUES(1,'release','Unidentified','Needs a match','[]',1,1,2)",
    );
  });
  const id = encodeURIComponent(JSON.stringify([1, 1, 'queue', '', 'release']));
  const res = await router.request('/incidents/outcome?id=' + id);
  assertEquals(
    (await res.json()).message,
    'Warning cleared. Plex availability has not been verified for this download.',
  );
});

Deno.test('a growing pack cannot reuse earlier episode verification or a single-episode search', async () => {
  setup();
  const { tvFingerprint } = await import('./tv.ts');
  withTransaction((db) => {
    db.exec(
      "UPDATE arr_instances SET type='sonarr' WHERE id=1; UPDATE libraries SET type='show' WHERE key='hd'; INSERT INTO sync_log(id,server_id,started_at,status,items_processed) VALUES(42,1,1,'success',0)",
    );
    const fingerprint = tvFingerprint(db, 1, configuration(db, 1).fingerprint);
    execute(
      db,
      "INSERT INTO missing_tv_scopes(instance,library,sync,fingerprint,complete,reason) VALUES(1,'hd',42,?,1,'')",
      fingerprint,
    );
    const verification = JSON.stringify({
      library: 'hd',
      sync: 42,
      generation: 'original',
      catalogMissingIds: [2],
      members: [1, 2],
      series: 'Matched show',
      available: ['S01E01'],
      waiting: ['S01E02'],
      outstanding: ['S01E02'],
      catalogAvailable: ['S01E01'],
      catalogMissing: ['S01E02'],
    });
    execute(
      db,
      "INSERT INTO missing_queue_incidents(instance_id,group_key,title,warning,series,members,verification,first_seen,last_seen,cleared_at) VALUES(1,'pack','Series.S01','Manual import',5,'[1,2]',?,1,1,2)",
      verification,
    );
  });
  const id = encodeURIComponent(JSON.stringify([1, 1, 'queue', 'hd', 'pack']));
  const outcome = async () =>
    (await (await router.request('/incidents/outcome?id=' + id)).json()).message;
  assertEquals(
    await outcome(),
    'Warning cleared. 1 of 2 episodes verified in Plex. Missing from the matched show: S01E02.',
  );
  withTransaction((db) =>
    db.exec("UPDATE missing_queue_incidents SET members='[1,2,3]',cleared_at=NULL")
  );
  assertEquals((await (await router.request('/incidents')).json()).total, 0);
  const [issue] = (await (await router.request('/incidents?type=unverified')).json()).rows;
  assertEquals([issue.members, issue.stale, issue.progress, issue.catalog, issue.searchEpisode], [
    3,
    true,
    undefined,
    undefined,
    false,
  ]);
  assertEquals(
    await outcome(),
    'The queue warning is still active. Plex availability has not been verified for this download.',
  );
  withTransaction((db) => db.exec('UPDATE missing_queue_incidents SET cleared_at=3'));
  assertEquals(
    await outcome(),
    'Warning cleared. Plex availability has not been verified for this download.',
  );
});

Deno.test('explicit Plex repair rechecks file and candidate, rejects an old preview, and verifies the result', async () => {
  setup();
  const { clearPlexClientCache } = await import('../../integrations/plex/index.ts');
  const movie = {
    id: 7,
    title: 'Right Movie',
    year: 2023,
    tmdb: '123',
    imdb: 'tt123',
    path: '/arr/movie.mkv',
    fileId: 9,
  };
  const match = {
    ratingKey: '22',
    title: 'Wrong Movie',
    tmdb: ['456'],
    imdb: ['tt456'],
    exact: true,
  };
  withTransaction((db) => {
    db.exec(
      `INSERT INTO arr_path_mappings(arr_instance_id,kind,arr_path,local_path) VALUES(1,'library','/arr','/store');
      INSERT INTO plex_path_mappings(server_id,library_key,plex_path,local_path,validation_plex_path,validation_local_path,validation_size,validated_at,created_at,updated_at) VALUES(1,'hd','/plex','/store','/plex/a','/store/a',1,1,1,1)`,
    );
    execute(
      db,
      "INSERT INTO missing_audit_scopes(server_id,instance_id,library_key,sync_id,fingerprint,attempted_at,status) VALUES(1,1,'hd',12,?,1,'complete')",
      configuration(db, 1).fingerprint,
    );
    execute(
      db,
      "INSERT INTO missing_findings(server_id,instance_id,library_key,movie_id,type,title,evidence,first_seen,last_seen) VALUES(1,1,'hd',7,'metadata','Right Movie',?,1,1)",
      JSON.stringify({ movie, matches: [match], auditedAt: 1 }),
    );
  });
  const original = globalThis.fetch;
  let writes = 0,
    path = '/plex/movie.mkv',
    applied = false,
    candidateCount = 1,
    radarrImdb = movie.imdb;
  const candidate = {
    type: 'movie',
    year: 2023,
    title: movie.title,
    guid: 'plex://movie/right',
    Guid: [{ id: 'imdb://tt123' }, { id: 'tmdb://123' }],
  };
  globalThis.fetch = (request, init) => {
    const url = new URL(String(request));
    const json = (value: unknown) => Promise.resolve(Response.json(value));
    if (url.pathname === '/api/v3/movie/7') {
      return json({
        ...movie,
        hasFile: true,
        imdbId: radarrImdb,
        tmdbId: 123,
        movieFileId: 9,
        movieFile: { id: 9, movieId: 7, path: movie.path },
      });
    }
    if (url.pathname === '/identity') {
      return json({ MediaContainer: { machineIdentifier: 'active' } });
    }
    if (url.pathname === '/library/matches') {
      return json({
        MediaContainer: { Metadata: Array.from({ length: candidateCount }, () => candidate) },
      });
    }
    if (url.pathname === '/library/metadata/22/match' && init?.method === 'PUT') {
      assertEquals(url.searchParams.get('guid'), candidate.guid);
      writes++;
      applied = true;
      return json({});
    }
    if (url.pathname === '/library/metadata/22') {
      return json({
        MediaContainer: {
          Metadata: [{
            ...candidate,
            ...(applied ? {} : {
              title: match.title,
              guid: 'plex://movie/wrong',
              Guid: [{ id: 'imdb://tt456' }, { id: 'tmdb://456' }],
            }),
            librarySectionID: 'hd',
            ratingKey: '22',
            Media: [{ Part: [{ file: path }] }],
          }],
        },
      });
    }
    throw Error('Unexpected mock request ' + url.pathname);
  };
  clearPlexClientCache();
  try {
    const call = async (operation: string, fingerprint?: string) =>
      (await router.request('/movie-match/' + operation, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          server: 1,
          library: 'hd',
          instance: 1,
          movie: 7,
          auditedAt: 1,
          fingerprint,
        }),
      })).json();
    const plan = await call('review');
    assertEquals(plan.status, 'ready');
    assertEquals(writes, 0);
    candidateCount = 0;
    assertEquals((await call('review')).status, 'manual');
    assertEquals((await call('apply', plan.fingerprint)).status, 'manual');
    candidateCount = 2;
    assertEquals((await call('apply', plan.fingerprint)).status, 'manual');
    candidateCount = 1;
    radarrImdb = '';
    assertEquals((await call('apply', plan.fingerprint)).status, 'manual');
    radarrImdb = movie.imdb;
    path = '/plex/other.mkv';
    const handoff = await call('apply', plan.fingerprint);
    assertEquals(handoff.status, 'manual');
    assertEquals(handoff.reason, 'file_unverified');
    path = '/plex/movie.mkv';
    assertEquals((await call('apply', 'old')).status, 'manual');
    assertEquals(writes, 0);
    assertEquals((await call('apply', plan.fingerprint)).status, 'matched');
    assertEquals((await call('apply', plan.fingerprint)).status, 'matched');
    assertEquals(writes, 1);
    withTransaction((db) =>
      execute(
        db,
        'UPDATE missing_findings SET evidence=? WHERE movie_id=7',
        JSON.stringify({ movie, matches: [{ ...match, tmdb: ['123'] }], auditedAt: 1 }),
      )
    );
    assertEquals((await call('review')).status, 'manual');
    assertEquals((await call('apply', plan.fingerprint)).status, 'manual');
    assertEquals(writes, 1);
  } finally {
    globalThis.fetch = original;
    clearPlexClientCache();
  }
});

Deno.test('queue import revalidates the reviewed assignment and dispatches it only once', async () => {
  setup();
  const { decodeQueue } = await import('./queue.ts');
  const record = {
    id: 9,
    movieId: 17,
    downloadId: 'abc',
    title: 'Example.2025',
    status: 'completed',
    trackedDownloadState: 'importBlocked',
    trackedDownloadStatus: 'warning',
  };
  const key = decodeQueue(record, 'radarr').key!;
  withTransaction((db) =>
    execute(
      db,
      "INSERT INTO missing_queue_incidents(instance_id,group_key,title,warning,members,download,first_seen,last_seen) VALUES(1,?,?,'title mismatch','[17]','abc',1,1)",
      key,
      record.title,
    )
  );
  const candidate = {
    path: '/downloads/example.mkv',
    size: 1500,
    movie: { id: 17, title: 'Example', year: 2025, movieFileId: 0 },
    downloadId: 'abc',
    quality: { quality: { id: 3 } },
    languages: [],
    rejections: [{ reason: 'Movie title mismatch' }],
  };
  const previous = globalThis.fetch;
  const commands: unknown[] = [];
  globalThis.fetch = (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/queue')) {
      return Promise.resolve(Response.json({ totalRecords: 1, records: [record] }));
    }
    if (url.pathname === '/api/v3/mediacover/17/poster-250.jpg') {
      assertEquals(new Headers(init?.headers).get('X-Api-Key'), 'secret');
      return Promise.resolve(new Response('poster', { headers: { 'Content-Type': 'image/jpeg' } }));
    }
    if (url.pathname.endsWith('/manualimport') && url.searchParams.get('downloadId') === 'abc') {
      return Promise.resolve(Response.json([candidate]));
    }
    if (url.pathname.endsWith('/command')) {
      commands.push(JSON.parse(String(init?.body)));
      return Promise.resolve(Response.json({ id: 12 }));
    }
    throw Error('Unexpected provider request');
  };
  const request = (op: string, fingerprint?: string) =>
    router.request('/queue-import/' + op, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        server: 1,
        instance: 1,
        id: JSON.stringify([1, 1, 'queue', 'hd', key]),
        fingerprint,
      }),
    });
  const setAvailability = (status: 'missing' | 'available') =>
    withTransaction((db) => {
      const fingerprint = configuration(db, 1).fingerprint;
      execute(
        db,
        'UPDATE missing_queue_incidents SET movie_availability=? WHERE group_key=?',
        JSON.stringify({ status, generation: 'original', fingerprint, sync: 12, checked: 1 }),
        key,
      );
    });
  try {
    const unknown = await request('review');
    assertEquals((await unknown.json()).files, []);
    assertEquals((await request('apply', 'old-preview')).status, 409);
    withTransaction((db) => {
      execute(
        db,
        "INSERT INTO sync_log(id,server_id,started_at,finished_at,status,items_processed) VALUES(12,1,1,2,'success',0)",
      );
      execute(
        db,
        "INSERT INTO missing_audit_scopes(server_id,instance_id,library_key,sync_id,fingerprint,attempted_at,status,completed_at) VALUES(1,1,'hd',12,?,1,'complete',2)",
        configuration(db, 1).fingerprint,
      );
    });
    setAvailability('missing');
    const review = await request('review');
    assertEquals(review.status, 200);
    const { files } = await review.json();
    assertEquals(files[0].target, 'Example (2025)');
    const poster = files[0].posterUrl.replace('/api/tools/missing-content', '');
    assertEquals(poster, '/queue-poster/1/1/' + key + '/17');
    assertEquals(await (await router.request(poster)).text(), 'poster');
    assertEquals((await router.request(poster.replace(/17$/, '18'))).status, 404);
    const fingerprint = files[0].fingerprint;
    setAvailability('available');
    assertEquals((await (await request('review')).json()).files, []);
    assertEquals((await request('apply', fingerprint)).status, 409);
    assertEquals(commands.length, 0);
    setAvailability('missing');
    candidate.movie.movieFileId = 42;
    assertEquals((await request('apply', fingerprint)).status, 409);
    assertEquals(commands.length, 0);
    candidate.movie.movieFileId = 0;
    assertEquals((await request('apply', fingerprint)).status, 200);
    assertEquals((await request('apply', fingerprint)).status, 409);
    assertEquals(commands, [{
      name: 'ManualImport',
      importMode: 'auto',
      files: [{
        path: candidate.path,
        quality: candidate.quality,
        languages: [],
        downloadId: 'abc',
        movieId: 17,
      }],
    }]);
  } finally {
    globalThis.fetch = previous;
  }
});

Deno.test('Sonarr import offers only files whose assigned episodes are all missing from Plex', async () => {
  setup();
  const { decodeQueue } = await import('./queue.ts');
  const { tvFingerprint } = await import('./tv.ts');
  const records = [1, 2].map((id) => ({
    id,
    episodeId: id,
    seriesId: 7,
    downloadId: 'pack',
    title: 'Example S01',
    status: 'completed',
    trackedDownloadState: 'importBlocked',
    trackedDownloadStatus: 'warning',
  }));
  const key = decodeQueue(records[0], 'sonarr').key!;
  withTransaction((db) => {
    db.exec(`UPDATE arr_instances SET type='sonarr';
      UPDATE libraries SET type='show';
      INSERT INTO sync_log(id,server_id,started_at,finished_at,status,items_processed) VALUES(12,1,1,2,'success',0);`);
    execute(
      db,
      "INSERT INTO missing_tv_scopes(instance,library,sync,fingerprint,complete,checked,reason) VALUES(1,'hd',12,?,1,2,'')",
      tvFingerprint(db, 1, configuration(db, 1).fingerprint),
    );
    execute(
      db,
      "INSERT INTO missing_queue_incidents(instance_id,group_key,title,warning,members,series,download,first_seen,last_seen,verification) VALUES(1,?,?,'Title mismatch','[1,2]',7,'pack',1,1,?)",
      key,
      records[0].title,
      JSON.stringify({
        generation: 'original',
        sync: 12,
        library: 'hd',
        members: [1, 2],
        catalogAvailable: ['S01E01'],
        catalogMissing: ['S01E02'],
        catalogMissingIds: [2],
      }),
    );
  });
  const candidates = [[1], [2], [1, 2]].map((episodeIds) => ({
    path: '/downloads/' + episodeIds.join('-') + '.mkv',
    size: 1500,
    downloadId: 'pack',
    series: { id: 7, title: 'Example' },
    episodes: episodeIds.map((id) => ({
      id,
      seriesId: 7,
      seasonNumber: 1,
      episodeNumber: id,
      hasFile: false,
    })),
    quality: { quality: { id: 3 } },
    languages: [],
    rejections: [],
  }));
  const previous = globalThis.fetch;
  globalThis.fetch = (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/queue')) {
      return Promise.resolve(Response.json({ totalRecords: 2, records }));
    }
    if (url.pathname.endsWith('/manualimport')) return Promise.resolve(Response.json(candidates));
    throw Error('Unexpected provider request');
  };
  try {
    const res = await router.request('/queue-import/review', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        server: 1,
        instance: 1,
        id: JSON.stringify([1, 1, 'queue', 'hd', key]),
      }),
    });
    assertEquals(res.status, 200);
    const { files } = await res.json();
    assertEquals(files.map((file: { fingerprint?: string }) => Boolean(file.fingerprint)), [
      false,
      true,
      false,
    ]);
  } finally {
    globalThis.fetch = previous;
  }
});
