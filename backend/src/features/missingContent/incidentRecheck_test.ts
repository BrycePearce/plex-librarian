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
      "UPDATE arr_instances SET type='sonarr' WHERE id=1; UPDATE libraries SET type='show' WHERE key='hd'",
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
  const [issue] = (await (await router.request('/incidents')).json()).rows;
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
