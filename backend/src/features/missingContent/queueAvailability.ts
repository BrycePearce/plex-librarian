import type { SqliteClient } from '../../db/index.ts';
import { configuration, rows } from './store.ts';
import { tvFingerprint } from './tv.ts';

type Availability = 'available' | 'missing' | 'unverified';

// Aggregate mapped scopes once per manager, including libraries with incomplete coverage.
export const queueCoverage = `context AS (SELECT ? server,? fingerprint,? tvHash),
mapped AS (
 SELECT m.arr_instance_id id,CASE WHEN count(*)=1 THEN min(m.library_key) END lib,
 CASE WHEN count(*)=count(s.sync_id) AND min(s.sync_id)=max(s.sync_id) THEN min(s.sync_id) END movieSync
 FROM context JOIN arr_library_mappings m ON m.server_id=context.server
 LEFT JOIN missing_audit_scopes s ON s.server_id=m.server_id AND s.instance_id=m.arr_instance_id
 AND s.library_key=m.library_key AND s.status='complete' AND s.fingerprint=context.fingerprint
 AND EXISTS (SELECT 1 FROM sync_log l WHERE l.server_id=m.server_id AND l.id=s.sync_id AND l.status='success')
 GROUP BY m.arr_instance_id
),
queueProof AS (
 SELECT q.*,a.type managerType,mapped.lib,c.completed_at,
 CASE WHEN c.status='complete' AND c.revision=a.updated_at THEN 1 ELSE 0 END queueCurrent,
 CASE WHEN a.type='radarr' THEN
   mapped.movieSync=json_extract(q.movie_availability,'$.sync')
   AND context.fingerprint=json_extract(q.movie_availability,'$.fingerprint')
   AND c.generation=json_extract(q.movie_availability,'$.generation')
 ELSE v.sync=json_extract(q.verification,'$.sync') AND v.fingerprint=context.tvHash
   AND v.complete=1 AND EXISTS (SELECT 1 FROM sync_log l WHERE l.server_id=context.server AND l.id=v.sync AND l.status='success')
   AND v.library=json_extract(q.verification,'$.library')
   AND q.members=json_extract(q.verification,'$.members')
   AND c.generation=json_extract(q.verification,'$.generation') END proofCurrent,
 CASE WHEN a.type='radarr' THEN json_extract(q.movie_availability,'$.status')
 WHEN json_array_length(q.members)>0 AND
   json_array_length(q.verification,'$.catalogMissing') + json_array_length(q.verification,'$.catalogAvailable')=json_array_length(q.members)
 THEN CASE WHEN json_array_length(q.verification,'$.catalogMissing')>0 THEN 'missing' ELSE 'available' END END observed,
 v.fingerprint tvFingerprint,context.tvHash
 FROM context JOIN arr_instances a ON a.server_id=context.server JOIN missing_queue_incidents q ON q.instance_id=a.id
 LEFT JOIN mapped ON mapped.id=a.id LEFT JOIN missing_queue_checks c ON c.instance_id=a.id
 LEFT JOIN missing_tv_scopes v ON v.instance=a.id AND v.library=mapped.lib
),
queueState AS (SELECT *, CASE WHEN queueCurrent AND proofCurrent AND observed IN ('available','missing')
 THEN observed ELSE 'unverified' END availability FROM queueProof)`;

export function queueAvailability(db: SqliteClient, server: number, instance: number, key: string) {
  const config = configuration(db, server);
  const row = rows<{ availability: Availability; sync: number; verification: string | null }>(
    db,
    'WITH ' + queueCoverage + ` SELECT availability,
      CASE WHEN managerType='radarr' THEN json_extract(movie_availability,'$.sync') ELSE json_extract(verification,'$.sync') END sync,
      verification FROM queueState WHERE instance_id=? AND group_key=? AND cleared_at IS NULL`,
    server,
    config.fingerprint,
    tvFingerprint(db, server, config.fingerprint),
    instance,
    key,
  )[0];
  return {
    status: row?.availability ?? 'unverified' as Availability,
    sync: row && row.availability !== 'unverified' ? row.sync : null,
    missingEpisodeIds: row?.availability === 'missing' && row.verification
      ? (JSON.parse(row.verification).catalogMissingIds ?? []) as number[]
      : [],
  };
}
