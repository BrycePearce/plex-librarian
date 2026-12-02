import type { MovieMatchReview } from "../../../../shared/missingContent.ts";
import type {
  Issue,
  IssueFilters,
  IssuePage,
  MovieIssue,
} from "../../../../shared/missingIncidents.ts";
export interface IssueSource {
  movieMatch?: (
    server: number,
    issue: MovieIssue,
    fingerprint?: string,
  ) => Promise<MovieMatchReview>;
  list: (f: IssueFilters, signal: AbortSignal) => Promise<IssuePage>;
  check: (server: number, instance: number, library?: string, id?: string) => Promise<string>;
  dismiss: (row: Issue) => Promise<void>;
}
