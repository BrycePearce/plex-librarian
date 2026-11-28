import type { Issue, IssueFilters, IssuePage } from "../../../../shared/missingIncidents.ts";
export interface IssueSource {
  list: (f: IssueFilters, signal: AbortSignal) => Promise<IssuePage>;
  check: (server: number, instance: number, library?: string, id?: string) => Promise<string>;
  dismiss: (row: Issue) => Promise<void>;
}
