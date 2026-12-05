import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { withTransaction } from '../../db/index.ts';
import type { ActiveServerVariables } from '../../middleware/activeServer.ts';
import { ArrClient } from '../../integrations/arr/client.ts';
import { rows } from './store.ts';
import { decodeQueue, type Manager } from './queue.ts';
import { queuePages } from './queuePages.ts';
import { queueAvailability } from './queueAvailability.ts';
import type { QueueImportFile } from '../../../../shared/missingIncidents.ts';

const router = new Hono<{ Variables: ActiveServerVariables }>();
const working = new Set<string>();
type Candidate = {
  path: string;
  size: number;
  downloadId: string;
  movie?: { id: number; title: string; year: number; movieFileId: number; hasFile?: boolean };
  series?: { id: number; title: string };
  episodes?: {
    id: number;
    seriesId: number;
    seasonNumber: number;
    episodeNumber: number;
    hasFile: boolean;
  }[];
  folderName?: string;
  quality: { quality?: { id: number } };
  languages: unknown[];
  releaseGroup?: string;
  indexerFlags?: number;
  releaseType?: string;
  rejections: { reason: string }[];
};
function importFile(
  c: Candidate,
  m: Manager['type'],
  owners: Set<number>,
  series: number | null,
  download: string,
  missingEpisodeIds: Set<number>,
) {
  const movie = m === 'radarr' ? c.movie : undefined;
  const episodes = m === 'sonarr' && Array.isArray(c.episodes) ? c.episodes : [];
  const allEpisodesMissing = episodes.length > 0 &&
    episodes.every((e) => missingEpisodeIds.has(e.id));
  const matched = movie
    ? owners.has(movie.id) && movie.movieFileId === 0 && movie.hasFile !== true
    : allEpisodesMissing && c.series?.id === series &&
      episodes.every((e) => owners.has(e.id) && e.seriesId === series && e.hasFile === false);
  const target = movie
    ? movie.title + ' (' + movie.year + ')'
    : episodes.length
    ? c.series?.title + ' · ' +
      episodes.map((e) => 'S' + e.seasonNumber + 'E' + e.episodeNumber).join(', ')
    : '';
  const reasons = Array.isArray(c.rejections)
    ? c.rejections.map((r) => r.reason)
    : ['File status unavailable'];
  const existing = movie ? movie.movieFileId > 0 || movie.hasFile : episodes.some((e) => e.hasFile);
  const reason = reasons.join(' · ');
  const eligible = matched && c.downloadId === download && c.path && Number.isSafeInteger(c.size) &&
    c.size > 0 &&
    c.quality?.quality?.id && Array.isArray(c.languages) &&
    reasons.every((r) => typeof r === 'string' && /^(series|movie) title mismatch\b/i.test(r));
  const command = eligible
    ? {
      path: c.path,
      downloadId: download,
      folderName: c.folderName,
      quality: c.quality,
      languages: c.languages,
      releaseGroup: c.releaseGroup,
      indexerFlags: c.indexerFlags,
      ...(movie
        ? { movieId: movie.id }
        : { seriesId: series, episodeIds: episodes.map((e) => e.id), releaseType: c.releaseType }),
    }
    : null;
  return {
    command,
    file: {
      path: c.path,
      size: c.size,
      target,
      reason: existing
        ? 'A library file already exists. Review the replacement in the manager queue.'
        : episodes.length && !allEpisodesMissing
        ? 'This file includes episodes that were not verified missing from Plex.'
        : reason || (eligible ? '' : 'Review the file and destination in the manager queue.'),
    },
  };
}
router.post('/:operation', async (c) => {
  const op = c.req.param('operation');
  if (op !== 'review' && op !== 'apply') return c.notFound();
  const body = await c.req.json().catch(() => null);
  const server = c.get('activeServerId');
  if (
    !server || server !== body?.server || !Number.isSafeInteger(body.instance) ||
    typeof body.id !== 'string' ||
    (op === 'apply' && typeof body.fingerprint !== 'string')
  ) return c.json({ error: 'Reopen this release.' }, 400);
  let key: string;
  try {
    const id = JSON.parse(body.id);
    if (
      id[0] !== server || id[1] !== body.instance || id[2] !== 'queue' ||
      !/^[0-9a-f]{64}$/.test(id[4])
    ) throw Error();
    key = String(id[4]);
  } catch {
    return c.json({ error: 'Invalid queue issue.' }, 400);
  }
  const snapshot = () =>
    withTransaction((db) =>
      rows<Manager & { download: string; generation: string; title: string }>(
        db,
        `SELECT a.*, i.download, i.title, q.generation FROM missing_queue_incidents i
     JOIN arr_instances a ON a.id=i.instance_id JOIN settings s ON s.id=1 AND s.active_server_id=a.server_id
     JOIN missing_queue_checks q ON q.instance_id=a.id AND q.status='complete' AND q.revision=a.updated_at
     WHERE a.server_id=? AND a.id=? AND i.group_key=? AND i.cleared_at IS NULL AND i.dismissed=0 AND i.import_generation IS NOT q.generation`,
        server,
        body.instance,
        key,
      )[0]
    );
  const m = snapshot();
  if (!m?.download) {
    return c.json({ error: 'Check the queue again or review this release in its manager.' }, 409);
  }
  const availability = () => withTransaction((db) => queueAvailability(db, server, m.id, key));
  const verified = availability();
  if (verified.status !== 'missing' || verified.sync === null) {
    const message = verified.status === 'available'
      ? 'The last catalog check found this title in Plex. Review the pending import in the manager queue.'
      : 'Plex availability is unverified. Run a catalog sync before importing.';
    return op === 'review' ? c.json({ files: [], message }) : c.json({ error: message }, 409);
  }
  const missingEpisodeIds = new Set(verified.missingEpisodeIds);
  const lock = JSON.stringify([server, m.id, m.download]);
  if (working.has(lock)) return c.json({ error: 'A review or import is already running.' }, 409);
  working.add(lock);
  let sending = false;
  try {
    const owners = new Set<number>();
    let found = false;
    let series: number | null = null;
    for await (
      const page of queuePages(m.url, m.api_key, m.type, AbortSignal.timeout(30000), fetch)
    ) {
      for (const raw of page) {
        const row = decodeQueue(raw, m.type);
        if (row.download !== m.download) continue;
        if (row.key !== key || row.title !== m.title || !row.validStatus) {
          return c.json({ error: 'The queue changed. Check this release again.' }, 409);
        }
        found = true;
        if (row.owner) owners.add(row.owner);
        series = row.series;
      }
    }
    if (!found) {
      return c.json({
        error:
          'This download is no longer blocked in the live queue. Check again to refresh the saved issue.',
      }, 409);
    }
    if (!owners.size) {
      if (op === 'apply') {
        return c.json({ error: 'The queue assignment changed. Check again.' }, 409);
      }
      return c.json({
        files: [],
        unassigned: true,
        message: m.type === 'radarr'
          ? 'Choose the movie in the Radarr queue.'
          : 'Choose the episodes in the Sonarr queue.',
      });
    }
    const client = new ArrClient(m.type, m.url, m.api_key);
    const candidates = await client.queueImportCandidates<Candidate>(m.download);
    const files: QueueImportFile[] = [];
    let selected;
    for (const candidate of candidates) {
      const { file, command } = importFile(
        candidate,
        m.type,
        owners,
        series,
        m.download,
        missingEpisodeIds,
      );
      const fingerprint = command
        ? createHash('sha256').update(
          JSON.stringify([m.id, m.updated_at, m.generation, verified.sync, key, file, command]),
        ).digest('hex')
        : undefined;
      const coverId = m.type === 'radarr' ? candidate.movie?.id : candidate.series?.id;
      const sameOwner = coverId && (m.type === 'radarr' ? owners.has(coverId) : coverId === series);
      const posterUrl = file.target && sameOwner
        ? `/api/tools/missing-content/queue-poster/${server}/${m.id}/${key}/${coverId}`
        : undefined;
      files.push({ ...file, fingerprint, posterUrl });
      if (command && fingerprint === body.fingerprint) selected = command;
    }
    const now = snapshot();
    const latest = availability();
    if (
      !now || m.generation !== now.generation || now.download !== m.download ||
      m.updated_at !== now.updated_at || latest.status !== 'missing' ||
      latest.sync !== verified.sync
    ) return c.json({ error: 'The queue changed. Reopen this release.' }, 409);
    if (op === 'review') {
      return c.json({
        files,
        message: files.length
          ? undefined
          : 'The manager found no importable files for this download.',
      });
    }
    if (!selected || files.filter((f) => f.fingerprint === body.fingerprint).length !== 1) {
      return c.json({ error: 'The file assignment changed. Review the release again.' }, 409);
    }
    // Claim this queue generation before dispatch. A lost response requires a fresh queue check.
    withTransaction((db) => {
      const claimed = rows(
        db,
        'UPDATE missing_queue_incidents SET import_generation=? WHERE instance_id=? AND group_key=? AND import_generation IS NOT ? RETURNING instance_id',
        m.generation,
        m.id,
        key,
        m.generation,
      );
      if (!claimed.length) throw Error('Queue changed');
    });
    sending = true;
    await client.submitQueueImport(selected);
    return c.json({
      files: [],
      message: 'Import submitted. Check again after the manager finishes.',
    });
  } catch {
    return c.json({
      error: sending
        ? 'Import outcome unknown. Check the manager queue before trying again.'
        : 'Could not review the live download. Open the manager queue for details.',
    }, 502);
  } finally {
    working.delete(lock);
  }
});
export default router;
