import type { MovieMatchReview } from "../../../../shared/missingContent.ts";
import type {
  Issue,
  IssueFilters,
  IssuePage,
  MovieIssue,
  QueueImportReview,
  QueueIssue,
} from "../../../../shared/missingIncidents.ts";
export interface IssueSource {
  queueImport?: (
    server: number,
    issue: QueueIssue,
    fingerprint?: string,
  ) => Promise<QueueImportReview>;
  movieMatch?: (
    server: number,
    issue: MovieIssue,
    fingerprint?: string,
  ) => Promise<MovieMatchReview>;
  list: (f: IssueFilters, signal: AbortSignal) => Promise<IssuePage>;
  check: (server: number, instance: number, library?: string, id?: string) => Promise<string>;
  dismiss: (row: Issue) => Promise<void>;
}
