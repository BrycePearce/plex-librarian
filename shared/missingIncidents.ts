import type { MissingContentResponse } from './missingContent.ts';
export type MovieFinding = MissingContentResponse['rows'][number];
export type IssueType = MovieFinding['type'] | 'queue';
export type IssueFilters = {
  type: string;
  library: string;
  instance: string;
  dismissed: boolean;
  offset: number;
};
interface Base {
  id: string;
  title: string;
  instanceId: number;
  libraryKey: string;
  stale: boolean;
  dismissed: boolean;
  lastSeen: number;
}
export interface QueueIssue extends Base {
  type: 'queue';
  availability: 'available' | 'missing' | 'unverified';
  service: 'Sonarr' | 'Radarr';
  release: string;
  members: number;
  warning: string;
  managerUrl: string;
  seriesUrl?: string;
  instruction: string;
  diagnosis: string;
  sharedTvLibraries?: boolean;
  showLookup?: {
    status: 'found' | 'ambiguous' | 'unmatched';
    stale?: boolean;
    checked: number;
    ratingKey?: string;
  };
  catalog?: { available: string[]; missing: string[]; checked: number };
  progress?: {
    available: string[];
    waiting: string[];
    elsewhere?: string[];
    outstanding?: string[];
    noRecordedImport?: string[];
    checked?: number;
  };
  searchEpisode?: boolean;
  checkOnly?: boolean;
  managerLocation?: string;
}
export interface MovieIssue extends Base {
  type: MovieFinding['type'];
  movie: MovieFinding;
}
export type Issue = MovieIssue | QueueIssue;
export interface SeriesDiagnostic {
  subject: string;
  message: string;
  identifiers: string;
  retained: boolean;
}
export interface Coverage {
  instanceId: number;
  label: string;
  kind: 'queue' | 'catalog';
  libraryKey: string;
  complete: boolean;
  checked: number | null;
  reason: string;
  seriesDiagnostic?: SeriesDiagnostic;
}
export interface IssuePage {
  server: number | null;
  limitations?: string[];
  rows: Issue[];
  total: number;
  coverage: Coverage[];
  instances: { id: number; name: string }[];
  libraries: { key: string; title: string }[];
}

// Existing consumers can request distinct affected-item counts. The page only needs total issues.
export interface IssueList extends IssuePage {
  episodes: number;
  movies: number;
}
export interface QueueImportFile {
  posterUrl?: string;
  path: string;
  size: number;
  target: string;
  reason: string;
  fingerprint?: string;
}

export interface QueueImportReview {
  unassigned?: boolean;
  files: QueueImportFile[];
  message?: string;
}
