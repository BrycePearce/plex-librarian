import { Database } from '@db/sqlite';
import { assertEquals } from '@std/assert';
import { resolve } from '@std/path';
import { runMigrations } from '../../db/migrate.ts';

Deno.test('upgrade preserves saved movie findings, ignores and dismissal state', async () => {
  const temp = await Deno.makeTempDir(),
    path = resolve(temp, 'prior.db'),
    root = resolve(import.meta.dirname!, '../../../drizzle');
  const journal = JSON.parse(await Deno.readTextFile(resolve(root, 'meta/_journal.json')));
  journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= 63);
  await Deno.mkdir(resolve(temp, 'meta'));
  await Deno.writeTextFile(resolve(temp, 'meta/_journal.json'), JSON.stringify(journal));
  for (const { tag } of journal.entries) {
    await Deno.copyFile(resolve(root, tag + '.sql'), resolve(temp, tag + '.sql'));
  }
  await runMigrations(path, temp);
  const old = new Database(path);
  old.exec(
    `INSERT INTO servers(id,machine_identifier,name,url,access_token,last_connected_at) VALUES(1,'fixture','Fixture','http://plex.invalid','fixture',1);
 INSERT INTO libraries(server_id,key,title,type,synced_at) VALUES(1,'hd','Movies','movie',1);
 INSERT INTO arr_instances(id,server_id,type,name,url,api_key,created_at,updated_at) VALUES(1,1,'radarr','Movies','http://radarr.invalid','fixture',1,1);
 INSERT INTO missing_findings(server_id,instance_id,library_key,movie_id,type,title,evidence,first_seen,last_seen,dismissed) VALUES(1,1,'hd',1,'missing','Old finding','{"reason":"Earlier audit"}',123,456,1);
 INSERT INTO items(server_id,rating_key,library_key,title,type,updated_at) VALUES(1,'12','hd','Movie','movie',1);
 INSERT INTO ignored_content(server_id,rating_key,created_at) VALUES(1,'12',321);`,
  );
  old.close();
  await runMigrations(path, root);
  const db = new Database(path);
  try {
    assertEquals(
      db.prepare('SELECT first_seen,last_seen,dismissed,evidence FROM missing_findings').value(),
      [123, 456, 1, '{"reason":"Earlier audit"}'],
    );
    assertEquals(db.prepare('SELECT rating_key,created_at FROM ignored_content').value(), [
      '12',
      321,
    ]);
    assertEquals(db.prepare('SELECT count(*) FROM missing_queue_incidents').value(), [0]);
  } finally {
    db.close();
    await Deno.remove(temp, { recursive: true });
  }
});
