import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { withTransaction } from '../../db/index.ts';
import type { ActiveServerVariables } from '../../middleware/activeServer.ts';
import { ArrClient } from '../../integrations/arr/client.ts';
import { resolveActiveServer } from '../../integrations/plex/index.ts';
import type { PlexRawMetadata } from '../../integrations/plex/types.ts';
import type {
  MissingContentResponse,
  MovieMatchReview,
} from '../../../../shared/missingContent.ts';
import {
  type MovieEvidence,
  movieEvidence,
  type PathMap,
  providerIds,
  trustedPath,
} from './model.ts';
import { configuration, rows } from './store.ts';
import { hasMovieMatchConflict } from '../../../../shared/missingContent.ts';

type Evidence = MissingContentResponse['rows'][number]['evidence'];
const router = new Hono<{ Variables: ActiveServerVariables }>();
const inFlight = new Set<string>();
const manual = (message: string): MovieMatchReview => ({ status: 'manual', message });
function sameMovieFile(
  movie: MovieEvidence,
  plex: PlexRawMetadata,
  arrRoots: PathMap[],
  plexRoots: PathMap[],
) {
  const media = plex.Media;
  if (media?.length !== 1 || media[0].Part?.length !== 1) return false;
  const part = media[0].Part[0];
  if (
    part.exists === false || part.exists === 0 || part.accessible === false || part.accessible === 0
  ) return false;
  const path = trustedPath(
    trustedPath(movie.path, arrRoots),
    plexRoots.map((r) => ({ ...r, source: r.target })),
  );
  return !!path && path === trustedPath(part.file ?? null, plexRoots);
}
function matchesRadarr(item: PlexRawMetadata, movie: MovieEvidence) {
  const ids = providerIds(item);
  return !!movie.imdb && !!movie.tmdb && ids.imdb.length === 1 && ids.imdb[0] === movie.imdb &&
    ids.tmdb.length === 1 && ids.tmdb[0] === movie.tmdb;
}

router.post('/:operation', async (c) => {
  const operation = c.req.param('operation');
  if (operation !== 'review' && operation !== 'apply') return c.notFound();
  const apply = operation === 'apply';
  const body = await c.req.json().catch(() => null);
  const server = c.get('activeServerId');
  if (
    !server || body?.server !== server || !Number.isSafeInteger(body.instance) ||
    !Number.isSafeInteger(body.movie) || typeof body.library !== 'string' ||
    !Number.isSafeInteger(body.auditedAt) || (apply && typeof body.fingerprint !== 'string')
  ) {
    return c.json({ error: 'Reopen this finding on the current server.' }, 400);
  }
  const snapshot = () =>
    withTransaction((db) => {
      const config = configuration(db, server);
      const entry = rows<{ evidence: string }>(
        db,
        `SELECT f.evidence FROM missing_findings f
      JOIN missing_audit_scopes s USING(server_id,instance_id,library_key)
      WHERE f.server_id=? AND f.instance_id=? AND f.library_key=? AND f.movie_id=?
      AND f.type='metadata' AND f.resolved_at IS NULL AND f.dismissed=0 AND s.status='complete' AND s.fingerprint=?`,
        server,
        body.instance,
        body.library,
        body.movie,
        config.fingerprint,
      )[0];
      return { config, entry };
    });
  const { config, entry } = snapshot();
  const evidence: Evidence | undefined = entry && JSON.parse(entry.evidence);
  const expected = evidence?.movie;
  const match = evidence?.matches.length === 1 ? evidence.matches[0] : null;
  const instance = config.instances.find((i) => i.id === body.instance);
  if (
    !entry || !evidence || !expected || !match || !instance || !/^\d+$/.test(match.ratingKey) ||
    evidence.auditedAt !== body.auditedAt ||
    !config.mappings.some((m) => m.instance_id === body.instance && m.library_key === body.library)
  ) {
    return c.json(manual('The finding has changed. Sync Librarian and review it again.'));
  }
  if (!hasMovieMatchConflict(evidence)) {
    return c.json(
      manual('The saved identifiers do not establish that this file needs a new Plex match.'),
    );
  }
  const key = JSON.stringify([server, match.ratingKey]);
  if (inFlight.has(key)) return c.json(manual('A match update is already in progress.'));
  if (apply) inFlight.add(key);
  let sent = false;
  try {
    const active = await resolveActiveServer();
    if (active?.serverId !== server) {
      return c.json(manual('Reopen this finding on the current server.'));
    }
    const plex = active.client;
    const arr = new ArrClient('radarr', instance.url, instance.api_key);
    const [raw, item, machine] = await Promise.all([
      arr.radarrMatchRecord(body.movie),
      plex.movieMatchRecord(match.ratingKey),
      plex.identity(),
    ]);
    if (!machine || machine !== config.server?.machine_identifier) {
      return c.json(manual('The connected Plex server has changed. Reopen the finding.'));
    }
    const movie = movieEvidence(raw);
    const ownsFile = (item: PlexRawMetadata | null) =>
      !!item && !!movie && String(item.librarySectionID) === body.library &&
      sameMovieFile(
        movie,
        item,
        config.arrRoots.filter((r) => r.instance_id === instance.id),
        config.plexRoots.filter((r) => r.library_key === body.library),
      );
    if (
      !movie?.fileId || movie.fileId !== expected.fileId || movie.id !== expected.id ||
      movie.path !== expected.path || movie.year !== expected.year ||
      movie.title !== expected.title || !movie.year || !movie.imdb || !movie.tmdb ||
      movie.imdb !== expected.imdb || movie.tmdb !== expected.tmdb ||
      !item || String(item.librarySectionID) !== body.library
    ) {
      return c.json(
        manual(
          'Librarian couldn’t verify that both entries point to the same movie file. Check the movie and file in Radarr.',
        ),
      );
    }
    const verifiedFile = ownsFile(item);
    if (verifiedFile && matchesRadarr(item, movie)) {
      return c.json(
        {
          status: 'matched',
          message: 'Plex already has the Radarr match. The next audit will update this finding.',
        } satisfies MovieMatchReview,
      );
    }
    if (
      item.title !== match.title ||
      (['imdb', 'tmdb'] as const).some((kind) =>
        JSON.stringify(providerIds(item)[kind].sort()) !== JSON.stringify([...match[kind]].sort())
      )
    ) {
      return c.json(
        manual('The Plex entry changed since the audit. Sync Librarian before correcting it.'),
      );
    }
    if (!verifiedFile) {
      return c.json(
        {
          status: 'manual',
          reason: 'file_unverified',
          message: 'Librarian couldn’t verify that Plex and Radarr point to the same file.',
        } satisfies MovieMatchReview,
      );
    }
    const candidates = (await plex.movieMatchCandidates(movie.imdb, movie.title, movie.year))
      .filter((candidate) =>
        candidate.type === 'movie' && candidate.year === movie.year &&
        matchesRadarr(candidate, movie) &&
        /^plex:\/\/movie\/[a-zA-Z0-9_-]+$/.test(candidate.guid ?? '')
      );
    if (candidates.length !== 1) {
      return c.json(
        manual(
          'Plex couldn’t confirm a unique match for the Radarr movie. Check the movie and file in Radarr.',
        ),
      );
    }
    const guid = candidates[0].guid!;
    if (guid === item.guid) {
      return c.json(
        manual('Plex already uses this match. Check the movie IDs in Radarr.'),
      );
    }
    const fingerprint = createHash('sha256').update(
      JSON.stringify([
        server,
        config.fingerprint,
        entry.evidence,
        item.guid,
        item.Media?.[0].Part?.[0].file,
        movie.path,
        guid,
      ]),
    ).digest('hex');
    if (!apply) return c.json({ status: 'ready', fingerprint } satisfies MovieMatchReview);
    const current = snapshot();
    if (
      body.fingerprint !== fingerprint || current.config.fingerprint !== config.fingerprint ||
      current.entry?.evidence !== entry.evidence ||
      (await resolveActiveServer())?.serverId !== server
    ) return c.json(manual('The match changed during review. Reopen this finding.'));
    sent = true;
    await plex.applyMovieMatch(match.ratingKey, guid, movie.title, movie.year);
    const after = await plex.movieMatchRecord(match.ratingKey);
    if (after && ownsFile(after) && after.guid === guid && matchesRadarr(after, movie)) {
      return c.json(
        {
          status: 'matched',
          message: 'Plex now has the Radarr match. The next audit will update this finding.',
        } satisfies MovieMatchReview,
      );
    }
    return c.json(
      {
        status: 'pending',
        message:
          'Plex accepted the update. Its new match hasn’t been verified yet. Check again after Plex refreshes.',
      } satisfies MovieMatchReview,
    );
  } catch {
    return c.json(
      sent
        ? {
          status: 'pending',
          message: 'Plex’s response couldn’t be verified. Check the entry before trying again.',
        }
        : manual(
          'Librarian couldn’t verify the movie with both services. Check the movie and file in Radarr.',
        ),
    );
  } finally {
    if (apply) inFlight.delete(key);
  }
});
export default router;
