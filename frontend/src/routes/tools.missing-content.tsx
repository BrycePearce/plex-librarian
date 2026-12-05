import { createFileRoute } from "@tanstack/react-router";
import { useAnySyncStatus } from "../lib/useLibrarySync.tsx";
import { requireAuth } from "../lib/requireAuth.ts";
import { apiFetch } from "../lib/api/client.ts";
import type { IssueSource } from "./-missing-content/issueSource.ts";
import { MissingContentView } from "./-missing-content/MissingContentView.tsx";
import type { IssuePage } from "../../../shared/missingIncidents.ts";

const base = "/tools/missing-content/incidents";
const post = (path: string, data: unknown) => ({
  path: base + path,
  init: { method: "POST", body: JSON.stringify(data) },
});
const source: IssueSource = {
  queueImport: (server, issue, fingerprint) =>
    apiFetch("/tools/missing-content/queue-import/" + (fingerprint ? "apply" : "review"), {
      method: "POST",
      body: JSON.stringify({ server, instance: issue.instanceId, id: issue.id, fingerprint }),
    }),
  movieMatch: (server, issue, fingerprint) =>
    apiFetch("/tools/missing-content/movie-match/" + (fingerprint ? "apply" : "review"), {
      method: "POST",
      body: JSON.stringify({
        server,
        instance: issue.instanceId,
        library: issue.libraryKey,
        movie: issue.movie.movieId,
        auditedAt: issue.movie.evidence.auditedAt,
        fingerprint,
      }),
    }),
  list: (f, signal) =>
    apiFetch<IssuePage>(
      base + "?" +
        new URLSearchParams({
          ...f,
          memberCounts: "false",
          offset: String(f.offset),
          dismissed: String(f.dismissed),
        }),
      { signal },
    ),
  check: async (server, instanceId, library, id) => {
    const { path, init } = post("/check", { server, instanceId, library });
    const r = await apiFetch<{ complete: boolean; message?: string; syncId?: number }>(path, init);
    const outcome = async (fallback: string) =>
      id
        ? (await apiFetch<{ message: string }>(base + "/outcome?id=" + encodeURIComponent(id)))
          .message
        : fallback;
    if (r.message) return r.message;
    if (r.syncId) {
      for (let i = 0; i < 60; i++) {
        const status = await apiFetch<{ status: string }>("/sync/" + r.syncId);
        if (status.status !== "pending") {
          return status.status === "success"
            ? outcome(
              library
                ? "Sync finished. Review the updated library check."
                : "Sync finished. Review the updated queue check.",
            )
            : "Catalog check incomplete. Earlier evidence is still shown.";
        }
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
      return "Catalog sync is still running. Reopen this page after it finishes.";
    }
    return r.complete
      ? outcome("Queue checked. Cleared warnings have left the active list.")
      : "Queue check incomplete. Earlier findings are still shown.";
  },
  dismiss: async (row) => {
    const { path, init } = post("/dismiss", { id: row.id, dismissed: !row.dismissed });
    await apiFetch(path, init);
  },
};
export const Route = createFileRoute("/tools/missing-content")({
  beforeLoad: ({ context }) => requireAuth(context.queryClient),
  component: MissingContentPage,
});
export function MissingContentPage() {
  const { isSyncing } = useAnySyncStatus();
  return <MissingContentView source={source} syncing={isSyncing} />;
}
