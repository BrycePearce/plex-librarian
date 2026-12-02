import { assertEquals } from '@std/assert';
import { Database } from '@db/sqlite';
import { refreshDeletionOperation } from './state.ts';

Deno.test('operation completion preserves service counts and large totals while surfacing separate optional warnings', () => {
  const sqlite = new Database(':memory:');
  try {
    sqlite.exec(`
      CREATE TABLE deletion_operations (
        id TEXT PRIMARY KEY, server_id INTEGER NOT NULL, library_key TEXT NOT NULL,
        kind TEXT NOT NULL, status TEXT NOT NULL, target_count INTEGER NOT NULL,
        completed_count INTEGER NOT NULL DEFAULT 0, warning_count INTEGER NOT NULL DEFAULT 0,
        removal_confirmed_count INTEGER NOT NULL DEFAULT 0, failed_count INTEGER NOT NULL DEFAULT 0,
        logical_size_removed INTEGER NOT NULL DEFAULT 0, next_retry_at INTEGER,
        finished_at INTEGER, updated_at INTEGER NOT NULL
      );
      CREATE TABLE deletion_targets (
        operation_id TEXT NOT NULL, status TEXT NOT NULL, removal_confirmed_at INTEGER,
        logical_size INTEGER, next_retry_at INTEGER, snapshot TEXT NOT NULL,
        error TEXT, phase TEXT NOT NULL, storage_outcome TEXT,
        verified_hardlink_data_size INTEGER
      );
      CREATE TABLE events (
        server_id INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE historical_download_journal(operation_id TEXT, status TEXT);
      INSERT INTO historical_download_journal VALUES ('operation','failed'),('operation','uncertain'),('operation','success');
      INSERT INTO deletion_operations
        (id, server_id, library_key, kind, status, target_count, updated_at)
      VALUES ('operation', 1, 'shows', 'whole_item', 'running', 1, 0);
      INSERT INTO deletion_targets
        (operation_id, status, removal_confirmed_at, logical_size, snapshot, phase,
         storage_outcome, verified_hardlink_data_size)
      VALUES ('operation', 'completed', 1, 10, '{}', 'finalizing', 'verified', 3000000000);
    `);

    refreshDeletionOperation(sqlite, 'operation');
    const payload = JSON.parse(
      sqlite.prepare("SELECT payload FROM events WHERE type = 'deletion.completed'").value<
        [string]
      >()![0],
    );
    assertEquals(payload.verifiedHardlinkDataRemoved, 3_000_000_000);
    assertEquals(payload.verifiedTargetCount, 1);
    assertEquals(payload.status, 'completed_with_warning');
    assertEquals(payload.completedCount, 1);
    assertEquals(payload.warningCount, 0);
    assertEquals(payload.optionalWarningCount, 2);
    sqlite.exec(`
      UPDATE deletion_operations SET status='running' WHERE id='operation';
      DELETE FROM historical_download_journal WHERE status IN ('failed','uncertain');
      WITH RECURSIVE episodes(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM episodes WHERE n<13)
      INSERT INTO historical_download_journal SELECT 'operation','already_absent' FROM episodes;
    `);
    refreshDeletionOperation(sqlite, 'operation');
    assertEquals(
      sqlite.prepare(
        "SELECT status,logical_size_removed FROM deletion_operations WHERE id='operation'",
      ).value(),
      ['completed', 10],
    );
  } finally {
    sqlite.close();
  }
});
