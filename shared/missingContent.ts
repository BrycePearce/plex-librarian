export type MissingEvidenceLimitation =
  | 'path_comparison_unavailable'
  | 'plex_paths_incomplete'
  | 'movie_ids_missing';
export type MissingDiagnosisCode =
  | 'radarr_file_incomplete'
  | 'too_many_matches'
  | 'multiple_matches'
  | 'metadata_conflict'
  | 'metadata_ids_missing'
  | 'copy_unverified'
  | 'import_pending'
  | 'import_recent'
  | 'import_time_unknown'
  | 'evidence_incomplete'
  | 'missing_from_plex';
export interface MissingDiagnosis {
  code: MissingDiagnosisCode;
  limitations?: MissingEvidenceLimitation[];
}

export const missingFindingLabels = {
  missing: 'Missing from expected Plex catalog',
  metadata: 'Metadata disagreement',
  version: 'Expected managed version not verified',
  unable: 'Unable to verify',
} as const;
export interface PossiblePlexMovie {
  conflictingId?: 'tmdb' | 'imdb';
  ratingKey: string;
  title: string;
  year?: number;
  director?: string;
  multipleVersions?: boolean;
}
export interface MissingContentResponse {
  rows: Array<{
    instanceId: number;
    libraryKey: string;
    movieId: number;
    posterUrl?: string;
    type: keyof typeof missingFindingLabels;
    title: string;
    firstSeen: number;
    lastSeen: number;
    stale: boolean;
    dismissed: boolean;
    evidence: {
      reason: string;
      /** Older saved audits predate structured diagnoses. */
      diagnosis?: MissingDiagnosis;
      auditedAt: number;
      possiblePlexMovie?: PossiblePlexMovie;
      comparablePath: string | null;
      pending: boolean;
      movie: {
        id: number;
        title: string;
        year: number | null;
        slug: string;
        tmdb: string | null;
        imdb: string | null;
        fileId: number | null;
        path: string | null;
        importedAt: number | null;
      };
      matches: Array<
        {
          ratingKey: string;
          title: string;
          tmdb: string[];
          imdb: string[];
          paths: string[];
          exact: boolean;
        }
      >;
    };
  }>;
  total: number;
  counts: Record<keyof typeof missingFindingLabels, number>;
  /** Counts across types, retaining library, instance and visibility filters. */
  overviewCounts?: Record<keyof typeof missingFindingLabels, number>;
  setup: {
    plexConnected: boolean;
    unmappedInstances: Array<{ id: number; name: string }>;
    fileComparisonUnavailable: Array<{ instanceId: number; libraryKey: string }>;
  };
  scopes: Array<
    {
      instanceId: number;
      libraryKey: string;
      status: string;
      attemptedAt: number | null;
      completedAt: number | null;
      reason: string | null;
    }
  >;
  instances: Array<{ id: number; name: string }>;
  libraries: Array<{ key: string; title: string }>;
}

/** A conflicting secondary ID or an absent provider ID is insufficient to recommend a rematch. */
export function hasMovieMatchConflict(
  evidence: MissingContentResponse['rows'][number]['evidence'],
) {
  const exact = evidence.matches.filter((match) => match.exact);
  if (exact.length !== 1) return false;
  const match = exact[0];
  const providers = ['tmdb', 'imdb'] as const;
  return !providers.some((k) => evidence.movie[k] && match[k].includes(evidence.movie[k]!)) &&
    providers.some((k) => evidence.movie[k] && match[k].length === 1);
}
export type MovieMatchReview =
  | { status: 'ready'; fingerprint: string }
  | { status: 'manual'; message: string; reason?: 'file_unverified' }
  | { status: 'matched' | 'pending'; message: string };
