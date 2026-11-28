import { createHash } from 'node:crypto';
import { type SqliteClient, withTransaction } from '../../db/index.ts';
import { queuePages } from './queuePages.ts';
import { execute, type Instance, rows } from './store.ts';

export type Manager = Instance & { type: 'sonarr' | 'radarr'; updated_at: number };
export function managers(db: SqliteClient, server: number, library: string | null = null) {
  return rows<Manager>(
    db,
    `SELECT a.* FROM arr_instances a WHERE server_id=? AND
    (? IS NULL OR EXISTS(SELECT 1 FROM arr_library_mappings m WHERE m.server_id=a.server_id AND m.arr_instance_id=a.id AND m.library_key=?)) ORDER BY a.id`,
    server,
    library,
    library,
  );
}
const positive = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
function field(v: unknown) {
  return typeof v === 'string' ? v.trim() : '';
}
export function decodeQueue(r: Record<string, unknown>, type: Manager['type']) {
  if (typeof r.id !== 'number' || !Number.isSafeInteger(r.id) || JSON.stringify(r).length > 65536) {
    throw Error('Invalid queue record');
  }
  const owner = type === 'sonarr' ? r.episodeId : r.movieId;
  const series = type === 'sonarr' && positive(r.seriesId) ? r.seriesId : null;
  const completed = r.status === 'completed';
  const blocked = ['importBlocked', 'importPending'].includes(field(r.trackedDownloadState)) &&
    ['warning', 'error'].includes(field(r.trackedDownloadStatus));
  const title = field(r.title);
  if (completed && blocked && !title) throw Error('Missing release title');
  const download = field(r.downloadId);
  // Separate conflicting series or movie owners within one client download.
  const key = completed && blocked
    ? createHash('sha256').update(JSON.stringify([
      download ? ['download', field(r.downloadClient), download] : ['row', r.id],
      series,
      type === 'radarr' ? owner : null,
    ])).digest('hex')
    : null;
  const warning = Array.isArray(r.statusMessages)
    ? r.statusMessages.flatMap(
      (m) => [field(m?.title), ...(Array.isArray(m?.messages) ? m.messages.map(field) : [])],
    ).filter(Boolean).join(' · ').slice(0, 1200)
    : '';
  return {
    id: r.id,
    owner: positive(owner) ? owner : null,
    series,
    key,
    download,
    title,
    warning,
    validStatus: [
      'queued',
      'paused',
      'downloading',
      'completed',
      'failed',
      'warning',
      'delay',
      'downloadClientUnavailable',
      'fallback',
    ].includes(field(r.status)) &&
      (!completed ||
        [
            'downloading',
            'importBlocked',
            'importPending',
            'importing',
            'imported',
            'failedPending',
            'failed',
            'ignored',
          ].includes(field(r.trackedDownloadState)) &&
          ['ok', 'warning', 'error'].includes(field(r.trackedDownloadStatus))),
  };
}

function active(db: SqliteClient, server: number, m: Manager) {
  return rows(
    db,
    `SELECT 1 FROM settings s JOIN arr_instances a ON a.server_id=s.active_server_id WHERE s.id=1 AND a.server_id=? AND a.id=? AND a.updated_at=? AND a.url=? AND a.api_key=?`,
    server,
    m.id,
    m.updated_at,
    m.url,
    m.api_key,
  ).length > 0;
}

export function beginQueue(server: number, m: Manager) {
  const generation = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  withTransaction((db) => {
    if (!active(db, server, m)) throw Error('Manager changed');
    execute(
      db,
      `INSERT INTO missing_queue_checks(instance_id,generation,revision,attempted_at,status) VALUES(?,?,?,?,'incomplete') ON CONFLICT(instance_id) DO UPDATE SET generation=excluded.generation,revision=excluded.revision,attempted_at=excluded.attempted_at,status='incomplete'`,
      m.id,
      generation,
      m.updated_at,
      now,
    );
    execute(db, 'DELETE FROM missing_queue_stage WHERE instance_id=?', m.id);
  });
  return generation;
}
export async function checkQueue(
  server: number,
  m: Manager,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
  syncId?: number,
  generation = beginQueue(server, m),
) {
  const now = Math.floor(Date.now() / 1000);
  const current = (db: SqliteClient) =>
    active(db, server, m) &&
    rows(
        db,
        'SELECT 1 FROM missing_queue_checks WHERE instance_id=? AND generation=?',
        m.id,
        generation,
      ).length > 0;
  let catalogComplete = true, diagnosticComplete = true;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(90000)]);
  try {
    for await (const records of queuePages(m.url, m.api_key, m.type, deadline, fetcher)) {
      withTransaction((db) => {
        deadline.throwIfAborted();
        if (!current(db)) throw Error('Superseded check');
        for (const raw of records) {
          const r = decodeQueue(raw, m.type);
          if (!r.owner) catalogComplete = false;
          if (!r.validStatus) diagnosticComplete = false;
          execute(
            db,
            'INSERT INTO missing_queue_stage VALUES(?,?,?,?,?,?,?,?)',
            m.id,
            r.id,
            r.key,
            r.title,
            r.warning,
            r.owner,
            r.series,
            r.download,
          );
        }
      });
    }
    withTransaction((db) => {
      deadline.throwIfAborted();
      if (
        !current(db) ||
        syncId !== undefined &&
          !rows(
            db,
            "SELECT 1 FROM sync_log WHERE id=? AND server_id=? AND status='pending'",
            syncId,
            server,
          ).length
      ) throw Error('Superseded check');
      if (syncId !== undefined && catalogComplete) {
        execute(
          db,
          'INSERT INTO missing_stage_queue(sync_id,instance_id,queue_id,movie_id) SELECT ?,instance_id,row_id,owner FROM missing_queue_stage WHERE instance_id=?',
          syncId,
          m.id,
        );
      }
      if (!diagnosticComplete) return;
      execute(
        db,
        `UPDATE missing_queue_incidents AS i SET cleared_at=? WHERE instance_id=? AND cleared_at IS NULL AND NOT EXISTS (SELECT 1 FROM missing_queue_stage s WHERE s.instance_id=i.instance_id AND s.group_key=i.group_key)`,
        now,
        m.id,
      );
      execute(
        db,
        `INSERT INTO missing_queue_incidents(instance_id,group_key,title,warning,members,first_seen,last_seen,series,download)
 SELECT instance_id,group_key,min(title),min(warning),json_group_array(DISTINCT owner) FILTER(WHERE owner IS NOT NULL),?,?,min(series),min(download) FROM missing_queue_stage WHERE instance_id=? AND group_key IS NOT NULL GROUP BY instance_id,group_key ON CONFLICT(instance_id,group_key) DO UPDATE SET show_lookup=CASE WHEN excluded.title=missing_queue_incidents.title AND missing_queue_incidents.cleared_at IS NULL AND json_array_length(excluded.members)=0 THEN missing_queue_incidents.show_lookup END,title=excluded.title,warning=excluded.warning,members=(SELECT json_group_array(value) FROM (SELECT value FROM json_each(missing_queue_incidents.members) UNION SELECT value FROM json_each(excluded.members))),last_seen=excluded.last_seen,cleared_at=NULL`,
        now,
        now,
        m.id,
      );
      execute(
        db,
        "UPDATE missing_queue_checks SET completed_at=?,status='complete' WHERE instance_id=?",
        now,
        m.id,
      );
      execute(
        db,
        "DELETE FROM missing_queue_incidents WHERE instance_id=? AND cleared_at<? AND (series IS NULL OR json_array_length(members)=0 OR (verification IS NOT NULL AND (json_array_length(verification,'$.waiting')=0 OR json_array_length(verification,'$.catalogMissing')=0 OR (json_extract(verification,'$.expectedOnly')=1 AND json_array_length(verification,'$.members')=json_array_length(members)))) OR NOT EXISTS(SELECT 1 FROM arr_library_mappings WHERE arr_instance_id=missing_queue_incidents.instance_id))",
        m.id,
        now - 30 * 86400,
      );
    });
    return { catalogComplete, complete: diagnosticComplete };
  } catch {
    return { catalogComplete: false, complete: false };
  } finally {
    withTransaction((db) => {
      if (current(db)) execute(db, 'DELETE FROM missing_queue_stage WHERE instance_id=?', m.id);
    });
  }
}
