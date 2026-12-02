import type { HistoricalDiscovery } from '../../mediaDeletion/serviceOwnedDiscovery.ts';
import { withTransaction } from '../../../db/index.ts';
import { HistoricalUnlinkNotAttempted } from '../../mediaDeletion/historicalDownloadErrors.ts';
import type { DeletionWorkTarget } from '../core/types.ts';
import { activeServerMatches } from '../core/coordination.ts';
import { resolveActiveServer } from '../../../integrations/plex/index.ts';
import { HistoricalDownloadCheckpoint } from '../../mediaDeletion/historicalDownloadCheckpoint.ts';
import {
  type AcceptedHistoricalDownload,
  collectHistoricalDownloads,
  historicalConnectionRevision,
  type HistoricalHistoryCache,
  historicalJobClaims,
  historicalOwnerContexts,
} from '../../mediaDeletion/historicalDownloadPlanning.ts';
import { historicalAppDataRoot, listHistoricalAccess } from '../../arr/historicalDownloadAccess.ts';
import {
  historicalRootUnchanged,
  unlinkHistoricalFile,
  verifiedHistoricalAbsence,
} from '../../mediaDeletion/historicalDownloadIdentity.ts';
import { lstatChain } from '../../mediaDeletion/pathNamespace.ts';
import {
  type HistoricalDownloadAttempt,
  runHistoricalDownloadAttempt,
} from './historicalDownloadJournal.ts';
import { activeWholeItemRatingKeys } from '../../mediaDeletion/activePlayback.ts';
import type { DurableTargetSnapshot } from '../core/validation.ts';
import {
  historicalOwnerId,
  historicalSelectedFilesUnchanged,
  radarrHistoricalDownloadLineage,
} from '../../mediaDeletion/historicalDownloadLineage.ts';
import { serviceOwnedFingerprint } from '../../mediaDeletion/serviceOwnedPlanning.ts';
import { historicalDelegation } from './historicalDownloadDelegation.ts';

export async function ensureHistoricalDownloadPhase(
  target: DeletionWorkTarget,
  runtime?: {
    resolveActiveServer: typeof resolveActiveServer;
    prepare: typeof import('../serviceOwnedRoute.ts').prepare;
  },
  verified?: NonNullable<
    Awaited<
      ReturnType<typeof import('./serviceOwnedWorkflow.ts').verifyDiscoveredServiceOperation>
    >['historical']
  >,
) {
  const rows = withTransaction((db) =>
    db.prepare(
      "SELECT id,evidence,entry FROM historical_download_journal WHERE operation_id=? AND status IN ('pending','intent') ORDER BY id",
    ).values<[string, string, string]>(target.operationId)
  );
  if (!rows.length) return;
  const operationTargets = withTransaction((db) =>
    db.prepare('SELECT id,snapshot FROM deletion_targets WHERE operation_id=? ORDER BY ordinal')
      .values<[number, string]>(target.operationId)
  )
    .map(([id, s]) => ({ id, snapshot: JSON.parse(s) as DurableTargetSnapshot }));
  const snapshots = operationTargets.map((t) => t.snapshot);
  const plans = snapshots.map((s) => s.serviceOwnedPlan!);
  const hasPriorServiceAttempt = snapshots.some((s) =>
    Object.keys(s.serviceOwnedAttempts ?? {}).length > 0
  );
  const cancelled = () =>
    withTransaction((db) =>
      !!db.prepare(
        "SELECT 1 FROM deletion_targets WHERE operation_id=? AND status='cancelled' LIMIT 1",
      ).value(target.operationId)
    );
  const historyCache: HistoricalHistoryCache = new Map();
  const prepareOperation = async () => {
    const active = await (runtime?.resolveActiveServer ?? resolveActiveServer)();
    if (active.serverId !== target.serverId) throw new Error('Active server changed');
    const prepare = runtime?.prepare ?? (await import('../serviceOwnedRoute.ts')).prepare;
    const first = plans[0];
    // One execution-time selection/retained-owner inventory for this optional
    // phase. Services have not mutated yet; per-file owners are checked below.
    const prepared = verified ?? await prepare({
      libraryKey: first.libraryKey,
      arrSelected: first.arrSelected,
      qbSelected: first.qbSelected,
      targets: plans.map((p) => ({
        ratingKey: p.selection.ratingKey,
        ...(p.selection.mediaId === undefined ? {} : { mediaId: p.selection.mediaId }),
      })),
    }, active);
    const checked = await collectHistoricalDownloads(
      target.serverId,
      prepared.plans,
      prepared.arrTargets,
      prepared.downloadTargets,
      new Map(),
      true,
      historyCache,
    );
    const keys = new Set(plans.flatMap((p) => [
      p.selection.ratingKey,
      ...(p.selection.showRatingKey ? [p.selection.showRatingKey] : []),
    ]));
    // History uses the Arr source name, which may differ from the local mount path.
    const skippedBySource = new Map<string, Set<string>>();
    for (const { source, reason, details } of checked.preview.skipped) {
      const reasons = skippedBySource.get(source) ?? new Set<string>();
      reasons.add(details ? `${reason} (${details})` : reason);
      skippedBySource.set(source, reasons);
    }
    return {
      active,
      prepared,
      checked,
      keys,
      skippedBySource,
      acceptedIds: new Set(checked.accepted.map((c) => c.id)),
    };
  };
  // Lazy so cancelled, corrupt or interrupted entries never initiate inventory.
  let preparation: ReturnType<typeof prepareOperation> | undefined;
  const operation = () => preparation ??= prepareOperation();
  const delegate = (
    id: string,
    evidence: HistoricalDiscovery | AcceptedHistoricalDownload,
    checked: Awaited<ReturnType<typeof collectHistoricalDownloads>>,
    freshPlans: typeof plans,
  ) => {
    if (hasPriorServiceAttempt || cancelled()) return false;
    const discovery = 'discovery' in evidence;
    const link = historicalDelegation(
      evidence,
      discovery ? evidence.path : evidence.filesystem.path,
      discovery ? evidence.contexts ?? [evidence] : historicalOwnerContexts(evidence),
      checked.preview.handled,
      operationTargets,
      freshPlans,
    );
    if (!link) return false;
    withTransaction((db) => {
      const changed = db.prepare(
        "UPDATE historical_download_journal SET status='skipped',reason=?,validation=?,finished_at=? WHERE id=? AND status='pending'",
      ).run(
        'Covering qBittorrent removal is not confirmed. Check the selected job outcomes; local cleanup will not run as a fallback.',
        JSON.stringify(link),
        Date.now(),
        id,
      );
      if (changed !== 1) throw new Error('Optional journal changed before delegation');
      db.prepare('DELETE FROM historical_download_reservations WHERE journal_id=?').run(id);
    });
    return true;
  };
  const checkpoint = new HistoricalDownloadCheckpoint(async () => {
    const { prepared, checked } = await operation();
    const claims = await historicalJobClaims(
      checked.accepted,
      prepared.downloadTargets,
      listHistoricalAccess(target.serverId),
      prepared.arrTargets,
    );
    return claims;
  });
  // Turn approved names into verified filesystem evidence only in the worker.
  // Reserve canonical entries atomically before any unlink. Failure is optional,
  // and cannot widen a path or replay a journal with persisted intent.
  for (const row of rows) {
    const [id, evidence, entry] = row;
    const discovery = JSON.parse(evidence) as HistoricalDiscovery;
    if (discovery.discovery !== 1) continue;
    try {
      if (cancelled() || hasPriorServiceAttempt) {
        throw new Error('Optional discovery was cancelled or service execution already began');
      }
      const access = listHistoricalAccess(target.serverId).find((a) =>
        a.id === discovery.accessId && a.configuration.enabled &&
        a.revision === discovery.accessRevision
      );
      if (!access) throw new Error('Reviewed historical access changed; optional cleanup skipped');
      const { checked, prepared, skippedBySource } = await operation();
      if (delegate(id, discovery, checked, prepared.plans)) continue;
      const candidate = checked.accepted.find((c) =>
        c.filesystem.path === discovery.path &&
        historicalOwnerContexts(c).some((o) =>
          o.instanceId === discovery.instanceId &&
          (o.service ?? 'sonarr') === (discovery.service ?? 'sonarr') &&
          historicalOwnerId(o) === historicalOwnerId(discovery) &&
          o.accessId === discovery.accessId && o.accessRevision === discovery.accessRevision &&
          serviceOwnedFingerprint(o.lineage) === serviceOwnedFingerprint(discovery.lineage)
        )
      );
      if (!candidate) {
        const missingKey = serviceOwnedFingerprint([
          discovery.path,
          access.id,
          access.revision,
          discovery.service ?? 'sonarr',
          historicalOwnerId(discovery),
          discovery.lineage,
        ]);
        if (
          discovery.absenceStamp && (discovery.contexts?.length ?? 1) === 1 &&
          checked.missing.has(missingKey)
        ) {
          if (
            !await verifiedHistoricalAbsence(
              discovery.path,
              access.configuration.localRoot,
              discovery.absenceStamp,
            )
          ) {
            throw new Error(
              'The path or its downloads mount changed during the absence check. Verify the exact path in the configured download folder.',
            );
          }
          withTransaction((db) => {
            if (
              !activeServerMatches(db, target.serverId) ||
              !db.prepare(
                'SELECT 1 FROM historical_download_access WHERE id=? AND server_id=? AND revision=?',
              ).value(access.id, target.serverId, access.revision)
            ) {
              throw new Error('Download access or active server changed');
            }
            const changed = db.prepare(
              `UPDATE historical_download_journal SET status='already_absent',reason=NULL,finished_at=?
               WHERE id=? AND status='pending' AND evidence=? AND EXISTS
               (SELECT 1 FROM historical_download_reservations WHERE entry=? AND journal_id=?)
               AND NOT EXISTS (SELECT 1 FROM deletion_targets WHERE operation_id=? AND status='cancelled')`,
            ).run(Date.now(), id, evidence, entry, id, target.operationId);
            if (changed !== 1) {
              throw new Error('Optional journal changed before confirming absence');
            }
            db.prepare(
              'DELETE FROM historical_download_reservations WHERE entry=? AND journal_id=?',
            ).run(entry, id);
          });
          continue;
        }
        const reasons = skippedBySource.get(discovery.lineage.source);
        throw new Error(
          reasons
            ? [...reasons].join(' · ')
            : 'Verification found no matching file with the reviewed import history and ownership. Check the exact download path and its download-client ownership.',
        );
      }
      // Every owner of a merged physical entry must have been explicitly reviewed.
      if (
        !historicalOwnerContexts(candidate).every((o) =>
          rows.some(([, raw]) => {
            const d = JSON.parse(raw) as HistoricalDiscovery;
            return d.discovery === 1 && (d.contexts ?? [d]).some((owner) =>
              owner.path === candidate.filesystem.path && owner.instanceId === o.instanceId &&
              (owner.service ?? 'sonarr') === (o.service ?? 'sonarr') &&
              historicalOwnerId(owner) === historicalOwnerId(o) && owner.accessId === o.accessId &&
              owner.accessRevision === o.accessRevision &&
              serviceOwnedFingerprint(owner.lineage) === serviceOwnedFingerprint(o.lineage)
            );
          })
        )
      ) throw new Error('New historical ownership requires fresh review');
      withTransaction((db) => {
        if (
          !db.prepare(
            "SELECT 1 FROM historical_download_journal WHERE id=? AND status='pending' AND evidence=?",
          ).value(id, evidence)
        ) throw new Error('Optional journal changed');
        db.prepare('INSERT INTO historical_download_reservations(entry,journal_id) VALUES(?,?)')
          .run(candidate.filesystem.entry, id);
        db.prepare('DELETE FROM historical_download_reservations WHERE entry=? AND journal_id=?')
          .run(entry, id);
        db.prepare('UPDATE historical_download_journal SET entry=?,evidence=? WHERE id=?').run(
          candidate.filesystem.entry,
          JSON.stringify(candidate),
          id,
        );
      });
      row[1] = JSON.stringify(candidate);
      row[2] = candidate.filesystem.entry;
    } catch (error) {
      withTransaction((db) => {
        db.prepare(
          "UPDATE historical_download_journal SET status='skipped',reason=?,finished_at=? WHERE id=? AND status='pending'",
        ).run(
          error instanceof Error ? error.message : 'Optional verification unavailable',
          Date.now(),
          id,
        );
        db.prepare('DELETE FROM historical_download_reservations WHERE entry=? AND journal_id=?')
          .run(entry, id);
      });
    }
  }
  for (const [id, evidence, entry] of rows) {
    if ((JSON.parse(evidence) as HistoricalDiscovery).discovery === 1) continue;
    const store = historicalDownloadJournalStore(id, entry);
    try {
      const accepted = JSON.parse(evidence) as AcceptedHistoricalDownload;
      if (accepted?.version !== 1 || accepted.filesystem?.entry !== entry) {
        throw new Error('Unsupported or inconsistent optional cleanup evidence');
      }
      const { id: acceptedId, ...acceptedEvidence } = accepted;
      if (acceptedId !== serviceOwnedFingerprint(acceptedEvidence)) {
        throw new Error('Accepted optional cleanup evidence is corrupt');
      }
      const accessUnchanged = () => {
        const access = listHistoricalAccess(target.serverId);
        return historicalOwnerContexts(accepted).every((owner) => {
          const config = access.find((s) => s.id === owner.accessId);
          return config?.configuration.enabled && config.revision === owner.accessRevision;
        });
      };
      // Older verified evidence can gain a link only while still pending and
      // before service execution, with fresh coverage of its exact reviewed path.
      // Interrupted unlink intents must proceed to the existing non-replay guard.
      if (
        accepted.filesystem.version === 2 && store.get().status === 'pending' &&
        !hasPriorServiceAttempt && !cancelled()
      ) {
        const { checked, prepared } = await operation();
        if (accessUnchanged() && delegate(id, accepted, checked, prepared.plans)) continue;
      }
      await runHistoricalDownloadAttempt(store, id, {
        cancelled,
        validate: async () => {
          if (accepted.filesystem.version !== 2) {
            throw new Error('Older filesystem evidence requires a fresh preview and consent');
          }
          const reserved = withTransaction((db) =>
            db.prepare(
              'SELECT 1 FROM historical_download_reservations WHERE entry=? AND journal_id=?',
            )
              .value(accepted.filesystem.entry, id)
          );
          if (!reserved) {
            return {
              status: 'skipped',
              reason: 'The exact-file cleanup reservation is no longer held',
            };
          }
          if (
            accepted.version !== 1 || hasPriorServiceAttempt ||
            snapshots.some((s) => s.upgradeHold !== undefined)
          ) {
            return {
              status: 'skipped',
              reason: 'Service execution already began or an upgrade hold prevents local cleanup',
            };
          }
          const { active, prepared, checked, keys, acceptedIds } = await operation();
          if (
            historicalConnectionRevision(prepared.arrTargets, prepared.downloadTargets) !==
              accepted.connectionRevision
          ) {
            return {
              status: 'changed',
              reason: 'Service connection configuration changed after verification',
            };
          }
          if (!accessUnchanged()) {
            return {
              status: 'changed',
              reason: 'Download folder access or mapping changed after verification',
            };
          }
          if (!acceptedIds.has(accepted.id)) {
            if (!await historicalRootUnchanged(accepted.filesystem)) {
              return {
                status: 'changed',
                reason: 'Download root filesystem identity changed after verification',
              };
            }
            try {
              await lstatChain(accepted.filesystem.path);
            } catch (error) {
              if (error instanceof Deno.errors.NotFound) return 'already_absent';
              throw error;
            }
            return {
              status: 'changed',
              reason:
                'The file still exists, but its identity, import lineage, or ownership eligibility could not be re-established',
            };
          }
          const claims = await checkpoint.fresh();
          if (claims.has(accepted.id)) {
            return {
              status: 'changed',
              reason: prepared.downloadTargets.length
                ? 'Current download ownership could not be cleared; local cleanup was not attempted. Check the qBittorrent service outcomes for selected jobs.'
                : 'Download ownership is not established; confirm folder ownership in Media connections',
            };
          }
          for (const owner of historicalOwnerContexts(accepted)) {
            const latestArr = prepared.arrTargets.find((a) => a.instanceId === owner.instanceId);
            if (
              !latestArr || latestArr.instanceType !== (owner.service ?? 'sonarr') ||
              !(owner.service === 'radarr'
                ? radarrHistoricalDownloadLineage(
                  { records: owner.lineage.imports, problems: [] },
                  await latestArr.client.radarrMovieSnapshot(owner.movieId),
                  new Set(owner.lineage.fileIds),
                ).candidates.length === 1
                : await historicalSelectedFilesUnchanged(
                  latestArr.client,
                  owner.seriesId,
                  owner.lineage,
                ))
            ) {
              return {
                status: 'changed',
                reason:
                  'The current Sonarr or Radarr file no longer matches the approved import lineage',
              };
            }
          }
          if (activeWholeItemRatingKeys(keys, await active.client.activeSessions()).size) {
            return { status: 'skipped', reason: 'Selected media is currently playing' };
          }
          if (
            !checkpoint.isFresh() || !accessUnchanged() ||
            !withTransaction((db) => activeServerMatches(db, target.serverId))
          ) {
            return {
              status: 'skipped',
              reason:
                'Ownership verification expired, folder access changed, or the active server changed',
            };
          }
          // Separate mutable execution evidence preserves the accepted fingerprint.
          // This durable write must succeed before the journal can persist unlink intent.
          withTransaction((db) =>
            db.prepare(
              'UPDATE historical_download_journal SET validation=? WHERE id=?',
            ).run(
              JSON.stringify({
                version: 1,
                ...checkpoint.observation(),
                validatedAt: Date.now(),
                connectionRevision: accepted.connectionRevision,
                checkpointFingerprint: serviceOwnedFingerprint([
                  checked.preview.fingerprint,
                  [...claims].sort(),
                ]),
                acceptedCandidateId: accepted.id,
              }),
              id,
            )
          );
          return 'ready';
        },
        unlink: async () => {
          if (cancelled() || !withTransaction((db) => activeServerMatches(db, target.serverId))) {
            throw new HistoricalUnlinkNotAttempted(
              'skipped',
              'Cancelled or active server changed before unlink',
            );
          }
          await unlinkHistoricalFile(accepted.filesystem, historicalAppDataRoot(), () => {
            if (
              !checkpoint.isFresh() || !accessUnchanged() || cancelled() ||
              !withTransaction((db) => activeServerMatches(db, target.serverId))
            ) {
              throw new HistoricalUnlinkNotAttempted(
                'skipped',
                'Ownership batch unavailable or scope changed during final inspection',
              );
            }
          });
        },
      });
    } catch {
      // A failed completion write retains intent. Persist uncertainty before services
      // continue; if this write also fails the worker must stop with the DB failure.
      const state = store.get();
      store.save({
        ...state,
        status: state.status === 'intent' ? 'uncertain' : 'skipped',
        reason: 'Optional cleanup could not finish; it will not be replayed',
      });
    } finally {
      // Skipped and changed candidates advance the shared job-inventory batch too.
      checkpoint.evaluated();
    }
  }
}

/** The production journal adapter, also exercised against disposable SQLite. */
export function historicalDownloadJournalStore(id: string, entry: string) {
  return {
    get: (): HistoricalDownloadAttempt =>
      withTransaction((db) => {
        const row = db.prepare('SELECT status,reason FROM historical_download_journal WHERE id=?')
          .value<[HistoricalDownloadAttempt['status'], string | null]>(id)!;
        return {
          version: 1,
          id,
          entry,
          status: row[0],
          reason: row[1] ?? undefined,
        };
      }),
    save: (attempt: HistoricalDownloadAttempt) =>
      withTransaction((db) => {
        const now = Date.now();
        db.prepare(
          "UPDATE historical_download_journal SET status=?,reason=?,intent_at=CASE WHEN ?='intent' THEN ? ELSE intent_at END,finished_at=CASE WHEN ? NOT IN ('pending','intent') THEN ? ELSE finished_at END WHERE id=?",
        )
          .run(
            attempt.status,
            attempt.reason ?? null,
            attempt.status,
            now,
            attempt.status,
            now,
            id,
          );
        if (!['pending', 'intent', 'uncertain'].includes(attempt.status)) {
          db.prepare('DELETE FROM historical_download_reservations WHERE journal_id=?').run(id);
        }
      }),
  };
}
