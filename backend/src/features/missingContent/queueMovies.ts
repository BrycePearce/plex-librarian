import type { SqliteClient } from '../../db/index.ts';
import { fileHint, type MatchEvidence, type MovieEvidence } from './model.ts';
import { type Mapping, rows } from './store.ts';

export function titleHint(title: string) {
  return title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// Four possible masks per library. To rule out a Plex movie by ID, at least
// one of its unambiguous providers must also identify the queued movie.
export function identityMask(tmdb: boolean, imdb: boolean) {
  return Number(tmdb) + 2 * Number(imdb);
}

export function catalogIdsComparable(masks: Set<number> | undefined, mask: number) {
  if (!mask) return false;
  for (const other of masks ?? []) {
    if (!(mask & other)) return false;
  }
  return true;
}

export function movieCatalogStatus(
  db: SqliteClient,
  sync: number,
  scopes: Mapping[],
  masks: Map<string, Set<number>>,
  identity: Pick<MovieEvidence, 'tmdb' | 'imdb' | 'title'>,
  managed: MovieEvidence | null,
  comparablePath: (path: string | null, library: string) => string | null,
) {
  const ids = { tmdb: identity.tmdb, imdb: identity.imdb };
  const mask = identityMask(!!ids.tmdb, !!ids.imdb);
  if (!mask) return 'unverified';
  let uncertain = false;
  for (const { library_key: library } of scopes) {
    if (!catalogIdsComparable(masks.get(library), mask)) uncertain = true;
    for (const [kind, value] of Object.entries(ids)) {
      if (!value) continue;
      const matches = rows<{ evidence: string }>(
        db,
        `SELECT p.evidence FROM missing_stage_keys k JOIN missing_stage_plex p
         USING(sync_id,library_key,rating_key)
         WHERE k.sync_id=? AND k.library_key=? AND k.kind=? AND k.value=? LIMIT 31`,
        sync,
        library,
        kind,
        value,
      );
      for (const { evidence } of matches) {
        const candidate: MatchEvidence & { fileBacked: boolean } = JSON.parse(evidence);
        const consistent = (['tmdb', 'imdb'] as const).every((provider) => {
          const values = candidate[provider];
          return values.length <= 1 &&
            (!ids[provider] || !values.length || values[0] === ids[provider]);
        });
        if (consistent && candidate.fileBacked) return 'available';
        uncertain = true;
      }
    }
    // Name similarity and file hints can veto absence but cannot establish presence.
    for (
      const [kind, value] of [
        ['title', titleHint(identity.title)],
        ['fileHint', fileHint(managed?.path, managed?.sizeBytes)],
        ['path', managed?.path && comparablePath(managed.path, library)],
      ]
    ) {
      if (
        value &&
        rows(
          db,
          'SELECT 1 FROM missing_stage_keys WHERE sync_id=? AND library_key=? AND kind=? AND value=? LIMIT 1',
          sync,
          library,
          kind,
          value,
        ).length
      ) uncertain = true;
    }
  }
  return uncertain ? 'unverified' : 'missing';
}
