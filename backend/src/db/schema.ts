import {
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

// One row per distinct Plex Media Server ever connected, keyed by Plex's stable
// per-install machineIdentifier. All synced data is scoped to a server row via
// serverId so switching servers can never merge or overwrite another server's data —
// see settings.activeServerId.
export const servers = sqliteTable('servers', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  machineIdentifier: text('machine_identifier').notNull().unique(),
  name: text('name').notNull(),
  url: text('url').notNull(),
  accessToken: text('access_token').notNull(),
  lastConnectedAt: integer('last_connected_at').notNull(),
  // Set only when the current roster-sync attempt (syncUsers) has completed for this
  // server — reset to null the moment a new attempt starts, same contract as
  // libraries.historySyncedAt. Null means the `users` table cannot yet be trusted to
  // reflect who currently has access.
  usersSyncedAt: integer('users_synced_at'),
});

export const libraries = sqliteTable(
  'libraries',
  {
    serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    title: text('title').notNull(),
    type: text('type').notNull(),
    syncedAt: integer('synced_at').notNull(),
    // Set only when this library's cross-user play-history backfill (syncLibraryHistory)
    // has completed for the CURRENT sync attempt — reset to null the moment a new attempt
    // starts, so an interrupted sync can never be mistaken for complete data. Null means
    // lastViewedAt for this library's items cannot yet be trusted to mean "never watched";
    // it may just mean "history hasn't finished syncing." See CLAUDE.md.
    historySyncedAt: integer('history_synced_at'),
    // Confidence marker for the season-level episode-gap projection. Findings remain
    // persisted when null so interrupted refreshes can be shown honestly as stale.
    episodeAuditSyncedAt: integer('episode_audit_synced_at'),
    // Earliest plausible item.addedAt ever observed for this library. This is a
    // monotonic watermark (it may move earlier, never later), so removing old media
    // cannot make the library appear younger and lower its automatic stale threshold.
    oldestItemAddedAt: integer('oldest_item_added_at'),
    staleMinAgeDays: integer('stale_min_age_days'), // null = use settings.staleMinAgeDays
  },
  (table) => ({
    pk: primaryKey({ columns: [table.serverId, table.key] }),
  }),
);

export const items = sqliteTable(
  'items',
  {
    serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
    ratingKey: text('rating_key').notNull(),
    libraryKey: text('library_key').notNull(),
    title: text('title').notNull(),
    editionTitle: text('edition_title'),
    type: text('type').notNull(),
    thumb: text('thumb'),
    addedAt: integer('added_at'),
    lastViewedAt: integer('last_viewed_at'),
    viewCount: integer('view_count').default(0),
    fileSize: integer('file_size'),
    duration: integer('duration'),
    year: integer('year'),
    tmdbId: integer('tmdb_id'),
    tvdbId: integer('tvdb_id'),
    seasonFirstIndex: integer('season_first_index'),
    seasonLastIndex: integer('season_last_index'),
    seasonPresentCount: integer('season_present_count'),
    seasonGapCount: integer('season_gap_count'),
    seasonGapRangesJson: text('season_gap_ranges_json'),
    seasonAuditStatus: text('season_audit_status'),
    seasonAuditReason: text('season_audit_reason'),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.serverId, table.ratingKey] }),
    libraryFk: foreignKey({
      columns: [table.serverId, table.libraryKey],
      foreignColumns: [libraries.serverId, libraries.key],
    }).onDelete('cascade'),
    lastViewedAtIdx: index('items_last_viewed_at_idx').on(table.serverId, table.lastViewedAt),
    libraryStaleIdx: index('items_library_stale_idx').on(
      table.serverId,
      table.libraryKey,
      table.lastViewedAt,
    ),
    libraryFileSizeIdx: index('items_library_file_size_idx').on(
      table.serverId,
      table.libraryKey,
      table.fileSize,
    ),
    tmdbIdIdx: index('items_server_tmdb_id_idx').on(table.serverId, table.tmdbId).where(
      sql`${table.tmdbId} IS NOT NULL`,
    ),
    tvdbIdIdx: index('items_server_tvdb_id_idx').on(table.serverId, table.tvdbId).where(
      sql`${table.tvdbId} IS NOT NULL`,
    ),
    seasonGapIdx: index('items_season_gaps_idx')
      .on(table.serverId, table.seasonGapCount)
      .where(sql`${table.seasonAuditStatus} = 'gaps'`),
    librarySeasonGapIdx: index('items_season_gaps_library_idx')
      .on(table.serverId, table.libraryKey, table.seasonGapCount)
      .where(sql`${table.seasonAuditStatus} = 'gaps'`),
  }),
);

// User-managed exclusions for analysis and cleanup surfaces. Ignored content remains in
// `items` and continues to sync normally so removing an exclusion takes effect
// immediately without requiring another Plex sync.
export const ignoredContent = sqliteTable(
  'ignored_content',
  {
    serverId: integer('server_id').notNull().references(() => servers.id, {
      onDelete: 'cascade',
    }),
    ratingKey: text('rating_key').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.serverId, table.ratingKey] }),
    itemFk: foreignKey({
      columns: [table.serverId, table.ratingKey],
      foreignColumns: [items.serverId, items.ratingKey],
    }).onDelete('cascade'),
  }),
);

export const arrInstances = sqliteTable(
  'arr_instances',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
    type: text('type', { enum: ['radarr', 'sonarr'] }).notNull(),
    name: text('name').notNull(),
    url: text('url').notNull(),
    apiKey: text('api_key').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    serverIdx: index('arr_instances_server_idx').on(table.serverId),
    serverTypeUrlUnique: uniqueIndex('arr_instances_server_type_url_unique').on(
      table.serverId,
      table.type,
      table.url,
    ),
  }),
);

export const arrLibraryMappings = sqliteTable(
  'arr_library_mappings',
  {
    serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
    libraryKey: text('library_key').notNull(),
    arrInstanceId: integer('arr_instance_id').notNull().references(() => arrInstances.id, {
      onDelete: 'cascade',
    }),
    addImportExclusion: integer('add_import_exclusion', { mode: 'boolean' }).notNull().default(
      true,
    ),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.serverId, table.libraryKey, table.arrInstanceId] }),
    libraryFk: foreignKey({
      columns: [table.serverId, table.libraryKey],
      foreignColumns: [libraries.serverId, libraries.key],
    }).onDelete('cascade'),
    libraryIdx: index('arr_library_mappings_library_idx').on(table.serverId, table.libraryKey),
  }),
);

// Explicit container path translations for direct orphan-download cleanup. Library
// mappings are read-only evidence locations; download mappings define the only roots
// beneath which Plex Librarian may unlink verified hardlinks.
// Ordinary API deletion uses servicePathRoots below. These local mappings remain
// Advanced evidence for duplicate adoption; they never silently configure storage.
export const servicePathRoots = sqliteTable('service_path_roots', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
  serviceKey: text('service_key').notNull(),
  configurationIdentity: text('configuration_identity').notNull(),
  serviceRoot: text('service_root').notNull(),
  storageRoot: text('storage_root').notNull(),
  caseSensitive: integer('case_sensitive', { mode: 'boolean' }).notNull().default(true),
  hasAliases: integer('has_aliases', { mode: 'boolean' }).notNull().default(false),
  revision: integer('revision').notNull().default(1),
}, (table) => ({
  scope: uniqueIndex('service_path_roots_scope').on(
    table.serverId,
    table.serviceKey,
    table.serviceRoot,
  ),
}));

// Freshness is separate from accepted root snapshots. Existing roots remain manual.
export const hostDiscovery = sqliteTable('host_discovery', {
  serverId: integer('server_id').primaryKey().references(() => servers.id, { onDelete: 'cascade' }),
  pairingId: text('pairing_id').notNull(),
  daemonId: text('daemon_id').notNull(),
  keyHash: text('key_hash').notNull(),
  generation: integer('generation').notNull().default(1),
  configuration: text('configuration'),
  reportRevision: text('report_revision'),
  scannedAt: integer('scanned_at').notNull().default(0),
  checkedAt: integer('checked_at').notNull().default(0),
  status: text('status').notNull().default('[]'),
  reason: text('reason'),
});
export const hostDiscoveryRoots = sqliteTable('host_discovery_roots', {
  rootId: integer('root_id').primaryKey().references(() => servicePathRoots.id, {
    onDelete: 'cascade',
  }),
  evidenceIdentity: text('evidence_identity').notNull(),
  checkedAt: integer('checked_at').notNull(),
});

export const arrPathMappings = sqliteTable(
  'arr_path_mappings',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    arrInstanceId: integer('arr_instance_id').notNull().references(() => arrInstances.id, {
      onDelete: 'cascade',
    }),
    kind: text('kind', { enum: ['library', 'download'] }).notNull(),
    arrPath: text('arr_path').notNull(),
    localPath: text('local_path').notNull(),
  },
  (table) => ({
    instanceIdx: index('arr_path_mappings_instance_idx').on(table.arrInstanceId),
    uniqueMapping: uniqueIndex('arr_path_mappings_unique').on(
      table.arrInstanceId,
      table.kind,
      table.arrPath,
    ),
  }),
);

// Explicit Plex-container -> Plex Librarian-container namespace translations.
// These are scoped to one PMS and exact library section; equal-looking path text
// never creates an implicit mapping. Revision changes invalidate destructive plans.
export const plexPathMappings = sqliteTable(
  'plex_path_mappings',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    serverId: integer('server_id').notNull().references(() => servers.id, {
      onDelete: 'cascade',
    }),
    libraryKey: text('library_key').notNull(),
    plexPath: text('plex_path').notNull(),
    localPath: text('local_path').notNull(),
    caseSensitive: integer('case_sensitive', { mode: 'boolean' }).notNull().default(true),
    revision: integer('revision').notNull().default(1),
    validationPlexPath: text('validation_plex_path').notNull(),
    validationLocalPath: text('validation_local_path').notNull(),
    validationSize: integer('validation_size').notNull(),
    validatedAt: integer('validated_at').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    libraryFk: foreignKey({
      columns: [table.serverId, table.libraryKey],
      foreignColumns: [libraries.serverId, libraries.key],
    }).onDelete('cascade'),
    libraryIdx: index('plex_path_mappings_library_idx').on(table.serverId, table.libraryKey),
    uniquePrefix: uniqueIndex('plex_path_mappings_unique_prefix').on(
      table.serverId,
      table.libraryKey,
      table.plexPath,
    ),
  }),
);

// Durable marker written after every Arr lookup succeeds but immediately before the
// first destructive request. If the response is lost after Arr commits the deletion,
// a later retry can distinguish "already absent after our attempt" from "never found".
// Deleting the local item removes the marker through the composite FK.
export const arrDeleteAttempts = sqliteTable(
  'arr_delete_attempts',
  {
    serverId: integer('server_id').notNull(),
    ratingKey: text('rating_key').notNull(),
    libraryKey: text('library_key').notNull(),
    arrInstanceId: integer('arr_instance_id').notNull(),
    externalId: integer('external_id').notNull(),
    startedAt: integer('started_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.serverId, table.ratingKey, table.arrInstanceId] }),
    itemFk: foreignKey({
      columns: [table.serverId, table.ratingKey],
      foreignColumns: [items.serverId, items.ratingKey],
    }).onDelete('cascade'),
    libraryFk: foreignKey({
      columns: [table.serverId, table.libraryKey],
      foreignColumns: [libraries.serverId, libraries.key],
    }).onDelete('cascade'),
    instanceFk: foreignKey({
      columns: [table.arrInstanceId],
      foreignColumns: [arrInstances.id],
    }).onDelete('cascade'),
  }),
);

export const qbittorrentInstances = sqliteTable(
  'qbittorrent_instances',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    url: text('url').notNull(),
    username: text('username').notNull(),
    password: text('password').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    serverIdx: index('qbittorrent_instances_server_idx').on(table.serverId),
    serverUrlUnique: uniqueIndex('qbittorrent_instances_server_url_unique').on(
      table.serverId,
      table.url,
    ),
  }),
);

export const qbittorrentPathMappings = sqliteTable(
  'qbittorrent_path_mappings',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
    instanceKey: text('instance_key').notNull(),
    qbittorrentPath: text('qbittorrent_path').notNull(),
    localPath: text('local_path').notNull(),
    caseSensitive: integer('case_sensitive', { mode: 'boolean' }).notNull().default(true),
    revision: integer('revision').notNull().default(1),
    validationQbittorrentPath: text('validation_qbittorrent_path').notNull(),
    validationLocalPath: text('validation_local_path').notNull(),
    validationSize: integer('validation_size').notNull(),
    validatedAt: integer('validated_at').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    instanceIdx: index('qbittorrent_path_mappings_instance_idx').on(
      table.serverId,
      table.instanceKey,
    ),
    uniquePrefix: uniqueIndex('qbittorrent_path_mappings_unique_prefix').on(
      table.serverId,
      table.instanceKey,
      table.qbittorrentPath,
    ),
  }),
);

// Request-manager connections are server-scoped because one Plex Librarian install
// can switch between unrelated Plex servers. The API key is intentionally never
// returned by the public integration route; only a configured boolean crosses the API.
export const seerrInstances = sqliteTable(
  'seerr_instances',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    serverId: integer('server_id').notNull().references(() => servers.id, {
      onDelete: 'cascade',
    }),
    name: text('name').notNull(),
    url: text('url').notNull(),
    apiKey: text('api_key').notNull(),
    requestsSyncedAt: integer('requests_synced_at'),
    requestsSyncError: text('requests_sync_error'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    serverIdx: index('seerr_instances_server_idx').on(table.serverId),
    serverUrlUnique: uniqueIndex('seerr_instances_server_url_unique').on(
      table.serverId,
      table.url,
    ),
  }),
);

// Written immediately before asking qBittorrent to remove a torrent. Its instance key
// supports both DB-backed connections (db:<id>) and the env override (env:<url>).
// If the API response is lost, a retry can safely treat an absent hash as completed.
export const torrentDeleteAttempts = sqliteTable(
  'torrent_delete_attempts',
  {
    serverId: integer('server_id').notNull(),
    ratingKey: text('rating_key').notNull(),
    instanceKey: text('instance_key').notNull(),
    torrentHash: text('torrent_hash').notNull(),
    startedAt: integer('started_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({
      columns: [table.serverId, table.ratingKey, table.instanceKey, table.torrentHash],
    }),
    itemFk: foreignKey({
      columns: [table.serverId, table.ratingKey],
      foreignColumns: [items.serverId, items.ratingKey],
    }).onDelete('cascade'),
  }),
);

// Intent recorded immediately before directly unlinking a verified download hardlink.
// A retry only considers the unlink complete when the configured root is still mounted
// and the exact path is absent; an existing or unreadable path is never assumed safe.
export const downloadFileDeleteAttempts = sqliteTable(
  'download_file_delete_attempts',
  {
    serverId: integer('server_id').notNull(),
    ratingKey: text('rating_key').notNull(),
    localPath: text('local_path').notNull(),
    rootPath: text('root_path').notNull(),
    rootDevice: text('root_device').notNull(),
    rootInode: text('root_inode').notNull(),
    startedAt: integer('started_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.serverId, table.ratingKey, table.localPath] }),
    itemFk: foreignKey({
      columns: [table.serverId, table.ratingKey],
      foreignColumns: [items.serverId, items.ratingKey],
    }).onDelete('cascade'),
  }),
);

// Singleton row (id = 1): app-wide behavior settings and installation identity.
// Per-server Plex credentials live on `servers`; activeServerId points at the one
// currently synced/displayed. Env vars PLEX_URL + PLEX_TOKEN take precedence over
// the active server's stored credentials at runtime.
export const settings = sqliteTable('settings', {
  id: integer('id').primaryKey(),
  clientId: text('client_id').notNull(),
  publicJwk: text('public_jwk'),
  privateJwk: text('private_jwk'),
  activeServerId: integer('active_server_id').references(() => servers.id),
  autoSyncEnabled: integer('auto_sync_enabled', { mode: 'boolean' }).notNull().default(true),
  autoSyncHour: integer('auto_sync_hour').notNull().default(3), // 0–23 in autoSyncTimeZone
  // The migration temporarily uses NULL to identify rows that need the legacy TZ value
  // copied into this app-managed setting; committed rows are always backfilled.
  autoSyncTimeZone: text('auto_sync_time_zone').default('UTC'),
  autoSyncCatchUp: integer('auto_sync_catch_up', { mode: 'boolean' }).notNull().default(true),
  staleMinAgeDays: integer('stale_min_age_days').notNull().default(90),
  // Deliberately a separate column from staleMinAgeDays rather than reused — media
  // staleness and user inactivity are different concepts that happen to share a "days"
  // shape. Used by GET /api/users' default `filter=inactive` threshold.
  // SQLite's historical column default remains 30; migration 0027 promotes the
  // singleton setting to the application default of 90 without rebuilding the table.
  inactiveUserDays: integer('inactive_user_days').notNull().default(30),
  // Request follow-through is measured only after both the availability grace and
  // minimum eligible sample have been met. These are app-managed UI settings.
  requestFollowThroughGraceDays: integer('request_follow_through_grace_days').notNull().default(30),
  requestFollowThroughMinRequests: integer('request_follow_through_min_requests').notNull().default(
    5,
  ),
  // Pending server invitations older than this are highlighted on the Users page.
  pendingInviteStaleDays: integer('pending_invite_stale_days').notNull().default(30),
  pendingInviteCriticalDays: integer('pending_invite_critical_days').notNull().default(90),
  // Global retention for per-user IP transitions and playback observations. Zero
  // disables automatic pruning.
  ipHistoryRetentionDays: integer('ip_history_retention_days').notNull().default(365),
});

// Durable, idempotent per-user/per-title watch facts built from Plex's cross-user
// history stream. This is deliberately compact (one row per pair), unlike retaining
// every play, and survives roster removal/re-addition until its server is removed.
export const userItemActivity = sqliteTable(
  'user_item_activity',
  {
    serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
    accountId: integer('account_id').notNull(),
    ratingKey: text('rating_key').notNull(),
    firstViewedAt: integer('first_viewed_at').notNull(),
    lastViewedAt: integer('last_viewed_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.serverId, table.accountId, table.ratingKey] }),
    accountIdx: index('user_item_activity_account_idx').on(table.serverId, table.accountId),
  }),
);

// Compact season-level companion to userItemActivity used only where a request targets
// specific TV seasons. This deliberately stops at one row per user/show/season rather
// than retaining episodes or individual plays, preserving the app's bounded-history
// model while avoiding show-wide follow-through false positives.
export const userSeasonActivity = sqliteTable(
  'user_season_activity',
  {
    serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
    accountId: integer('account_id').notNull(),
    showRatingKey: text('show_rating_key').notNull(),
    seasonNumber: integer('season_number').notNull(),
    firstViewedAt: integer('first_viewed_at').notNull(),
    lastViewedAt: integer('last_viewed_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({
      columns: [table.serverId, table.accountId, table.showRatingKey, table.seasonNumber],
    }),
    accountShowIdx: index('user_season_activity_account_show_idx').on(
      table.serverId,
      table.accountId,
      table.showRatingKey,
    ),
  }),
);

// One row per request-provider request. External identities and media IDs are resolved
// during sync; unresolved rows remain stored so later roster/library syncs can heal them.
export const seerrRequests = sqliteTable(
  'seerr_requests',
  {
    serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
    seerrInstanceId: integer('seerr_instance_id').notNull().references(() => seerrInstances.id, {
      onDelete: 'cascade',
    }),
    requestId: integer('request_id').notNull(),
    accountId: integer('account_id'),
    requesterUsername: text('requester_username'),
    requesterEmail: text('requester_email'),
    ratingKey: text('rating_key'),
    mediaType: text('media_type', { enum: ['movie', 'tv'] }),
    requestStatus: integer('request_status').notNull(),
    mediaStatus: integer('media_status').notNull(),
    requestedAt: integer('requested_at').notNull(),
    availableAt: integer('available_at'),
    // First unconfirmed AVAILABLE observation. A second consecutive successful sync
    // promotes it to availableAt; any intervening unavailable state clears it.
    availabilityObservedAt: integer('availability_observed_at'),
    availabilityObservedSyncAt: integer('availability_observed_sync_at'),
    availabilityEstimated: integer('availability_estimated', { mode: 'boolean' }).notNull()
      .default(false),
    syncedAt: integer('synced_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.seerrInstanceId, table.requestId] }),
    accountAvailableIdx: index('seerr_requests_account_available_idx').on(
      table.serverId,
      table.accountId,
      table.availableAt,
    ),
    instanceSyncIdx: index('seerr_requests_instance_sync_idx').on(
      table.seerrInstanceId,
      table.syncedAt,
    ),
    cleanupProtectionIdx: index('seerr_requests_cleanup_protection_idx').on(
      table.serverId,
      table.ratingKey,
      table.requestStatus,
      table.requestedAt,
    ),
  }),
);

// Requested TV scope is normalized instead of stored as JSON so follow-through can be
// evaluated with an indexed EXISTS join. Movies have no rows here. A TV request with no
// rows has unknown scope and is excluded rather than falling back to any show episode.
export const seerrRequestSeasons = sqliteTable(
  'seerr_request_seasons',
  {
    seerrInstanceId: integer('seerr_instance_id').notNull(),
    requestId: integer('request_id').notNull(),
    seasonNumber: integer('season_number').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.seerrInstanceId, table.requestId, table.seasonNumber] }),
    requestFk: foreignKey({
      columns: [table.seerrInstanceId, table.requestId],
      foreignColumns: [seerrRequests.seerrInstanceId, seerrRequests.requestId],
    }).onDelete('cascade'),
  }),
);

// One row per Plex account with access to a server (owner + friends/Home members
// actually shared to that server, per plex.tv's shared_servers listing) — the roster,
// refreshed by syncUsers() on every full sync. Deliberately keyed by the stable plex.tv/
// Home account id (`accountId`), which exists even before a user has connected or
// watched anything. PMS SystemAccount/history ids use that same value for non-owners.
// The server owner is the deliberate exception: PMS always represents the owner as id 1.
//
// Webhook payloads (Account.id) and /status/sessions/history/all entries (accountID)
// both report that PMS SystemAccount id. `localAccountId` records the confirmed value
// and bridges the owner's id=1 exception. It's nullable and starts out unset for a user
// who has access but has never actually connected to the PMS
// (Plex doesn't allocate them a local id until they do). Activity remains unattributed
// until a later authoritative /accounts snapshot confirms the numeric identity.
export const users = sqliteTable(
  'users',
  {
    serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
    accountId: integer('account_id').notNull(),
    localAccountId: integer('local_account_id'),
    username: text('username').notNull(),
    email: text('email'),
    thumb: text('thumb'),
    isOwner: integer('is_owner', { mode: 'boolean' }).notNull().default(false),
    // null = never watched anything on this server, or roster/reconciliation hasn't
    // run yet for this account. Maintained as a running max (like items.lastViewedAt)
    // rather than derived at query time from the bounded userPlayObservations table.
    lastViewedAt: integer('last_viewed_at'),
    // Webhook-only (Player.publicAddress) — never backfilled by history sync, which
    // doesn't carry IP. Unavailable entirely on non-Plex-Pass installs.
    lastIp: text('last_ip'),
    // Webhook-only (Player.title — the device/player name, e.g. "LG 50UN6950ZUF" or
    // "Chrome") — same availability caveat as lastIp. Written unconditionally on every
    // matched event, not scrobble-gated, matching lastViewedAt/lastIp's "most recent"
    // semantics rather than totalPlays/totalDuration's "count of real plays" semantics.
    lastPlayer: text('last_player'),
    // Both bumped ONLY on media.scrobble (Plex's own "this counts as a real play"
    // signal, fired at 90% watched), not media.play — mirrors items.viewCount's
    // existing scrobble-only gating in webhook.ts, so a play that's started but
    // abandoned doesn't inflate either counter. totalDuration is stored in
    // milliseconds, matching items.duration's raw-from-Plex convention (frontend
    // divides by 1000 before formatting) — summed from Metadata.duration per scrobble,
    // an approximation ("this play counted as one full watch-through") rather than
    // actual elapsed playback time, which Plex doesn't report.
    totalPlays: integer('total_plays').notNull().default(0),
    totalDuration: integer('total_duration').notNull().default(0),
    // Plex includes the authoritative lastViewedAt value on scrobble payloads. Keep
    // the latest value so duplicate/retried webhook deliveries cannot increment the
    // aggregate counters more than once.
    lastScrobbledAt: integer('last_scrobbled_at'),
    // Plex's own id for this specific friend/server share — NOT accountId (global
    // plex.tv id), NOT servers.id (this app's row), NOT machineIdentifier. It's the
    // `id` attribute on the per-user <Server> element nested inside the /api/users
    // friends XML (see plexUsers.ts's parseFriendsXml). Required to revoke just this
    // server's access via DELETE /api/servers/{machineIdentifier}/shared_servers/{id}
    // — the per-server-scoped removal endpoint, not the "unfriend everywhere" one.
    // Always null for the owner row (nothing to revoke); should be non-null for every
    // other row once a roster sync has run, since roster membership itself already
    // requires a matching <Server> entry to exist.
    sharedServerId: integer('shared_server_id'),
    // Bumped ONLY by syncUsers()' roster upsert — webhook/history writes to
    // lastViewedAt/lastIp/lastPlayer/totalPlays/totalDuration/localAccountId must never
    // touch this column. It's what the
    // post-sync prune (`WHERE updated_at < now`) uses to drop users no longer in the
    // roster; letting activity writes refresh it would let a departed user's stray
    // in-flight webhook event keep them from ever being pruned.
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.serverId, table.accountId] }),
    lastViewedAtIdx: index('users_last_viewed_at_idx').on(table.serverId, table.lastViewedAt),
    usernameIdx: index('users_username_idx').on(table.serverId, table.username),
    localAccountIdx: index('users_local_account_idx').on(table.serverId, table.localAccountId),
  }),
);

// One row per IP transition for an account, not one row per play event. `viewedAt`
// records when the transition began and `lastSeenAt` is refreshed while the same IP
// remains current. That preserves the recency needed by a future account-sharing
// detector without growing this table for every play. The hourly scheduler applies the
// administrator's retention setting. There is deliberately no FK to
// users: roster membership is mutable, but the collected history must survive access
// removal and re-addition. The server FK still removes all history with its server.
export const userIpHistory = sqliteTable(
  'user_ip_history',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
    accountId: integer('account_id').notNull(),
    ip: text('ip').notNull(),
    viewedAt: integer('viewed_at').notNull(),
    lastSeenAt: integer('last_seen_at').notNull(),
  },
  (table) => ({
    accountIdx: index('user_ip_history_account_idx').on(
      table.serverId,
      table.accountId,
      table.viewedAt,
    ),
    lastSeenIdx: index('user_ip_history_last_seen_idx').on(table.lastSeenAt),
  }),
);

// One bounded row per accepted user playback webhook. Unlike userIpHistory, this
// deliberately preserves repeated observations from the same IP so a future
// account-sharing detector can correlate simultaneous activity, device churn, and
// local/remote playback. It contains only the player/network fields needed for that
// analysis—no media titles or library metadata. There is deliberately no FK to users:
// observations survive roster removal/re-addition until the retention window expires.
export const userPlayObservations = sqliteTable(
  'user_play_observations',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
    accountId: integer('account_id').notNull(),
    observedAt: integer('observed_at').notNull(),
    event: text('event').notNull(),
    ip: text('ip'),
    // Normalized /24 (IPv4) or /64 (IPv6) used for diversity scoring.
    networkKey: text('network_key'),
    playerUuid: text('player_uuid'),
    playerTitle: text('player_title'),
    isLocal: integer('is_local', { mode: 'boolean' }),
    // Webhooks remain an optional enrichment path alongside the automatic PMS session
    // monitor. Source/session identity make their overlapping lifecycle events
    // explainable and allow ingestion to merge them instead of inflating confidence.
    source: text('source').notNull().default('webhook'),
    sessionKey: text('session_key'),
    // Present in both webhook metadata and active-session snapshots. Including it in
    // merge identity prevents rapid episode/item changes on one player being collapsed.
    ratingKey: text('rating_key'),
  },
  (table) => ({
    accountObservedIdx: index('user_play_observations_account_observed_idx').on(
      table.serverId,
      table.accountId,
      table.observedAt,
    ),
    accountEventObservedIdx: index('user_play_observations_account_event_observed_idx').on(
      table.serverId,
      table.accountId,
      table.event,
      table.observedAt,
    ),
    observedAtIdx: index('user_play_observations_observed_at_idx').on(table.observedAt),
    playerIdx: index('user_play_observations_player_idx').on(
      table.serverId,
      table.accountId,
      table.playerUuid,
    ),
    sessionIdx: index('user_play_observations_session_idx').on(
      table.serverId,
      table.sessionKey,
      table.observedAt,
    ),
  }),
);

export const seasons = sqliteTable(
  'seasons',
  {
    serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
    ratingKey: text('rating_key').notNull(),
    showRatingKey: text('show_rating_key').notNull(),
    libraryKey: text('library_key').notNull(),
    seasonIndex: integer('season_index').notNull(),
    title: text('title').notNull(),
    // Conservative season-level inactivity evidence. addedAt is the newest episode
    // addition; lastViewedAt is the latest episode play, including history backfill.
    addedAt: integer('added_at'),
    lastViewedAt: integer('last_viewed_at'),
    fileSize: integer('file_size'),
    duration: integer('duration'),
    leafCount: integer('leaf_count'),
    viewCount: integer('view_count').default(0),
    episodeFirstIndex: integer('episode_first_index'),
    episodeLastIndex: integer('episode_last_index'),
    episodePresentCount: integer('episode_present_count'),
    episodeGapCount: integer('episode_gap_count'),
    episodeGapRangesJson: text('episode_gap_ranges_json'),
    episodeAuditStatus: text('episode_audit_status'),
    episodeAuditReason: text('episode_audit_reason'),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.serverId, table.ratingKey] }),
    showFk: foreignKey({
      columns: [table.serverId, table.showRatingKey],
      foreignColumns: [items.serverId, items.ratingKey],
    }).onDelete('cascade'),
    libraryFk: foreignKey({
      columns: [table.serverId, table.libraryKey],
      foreignColumns: [libraries.serverId, libraries.key],
    }).onDelete('cascade'),
    showIdx: index('seasons_show_idx').on(table.serverId, table.showRatingKey),
    libraryIdx: index('seasons_library_idx').on(table.serverId, table.libraryKey),
    libraryStaleIdx: index('seasons_library_stale_idx').on(
      table.serverId,
      table.libraryKey,
      table.lastViewedAt,
    ),
    libraryFileSizeIdx: index('seasons_library_file_size_idx').on(
      table.serverId,
      table.libraryKey,
      table.fileSize,
    ),
    gapIdx: index('seasons_episode_gaps_idx')
      .on(table.serverId, table.episodeGapCount)
      .where(sql`${table.episodeAuditStatus} = 'gaps'`),
    libraryGapIdx: index('seasons_episode_gaps_library_idx')
      .on(table.serverId, table.libraryKey, table.episodeGapCount)
      .where(sql`${table.episodeAuditStatus} = 'gaps'`),
  }),
);

// One row per file-backed Plex `Media` entry on a movie item — captures the individual file
// versions Plex groups under one ratingKey (e.g. a 1080p rip and a 4K remux of the
// same movie) so they can be surfaced as a "duplicate" group and deleted individually.
// Keyed by Plex's own per-Media `id`, which — like ratingKey — is already unique per
// server, so this mirrors `seasons`' PK shape (own Plex id, not a compound key through
// the parent). TV/artist libraries never populate this table: TV syncs at show
// granularity (see CLAUDE.md) and per-episode multi-version detection is out of scope.
export const itemMediaVersions = sqliteTable(
  'item_media_versions',
  {
    serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
    mediaId: integer('media_id').notNull(),
    itemRatingKey: text('item_rating_key').notNull(),
    libraryKey: text('library_key').notNull(),
    videoResolution: text('video_resolution'),
    width: integer('width'),
    height: integer('height'),
    duration: integer('duration'),
    bitrate: integer('bitrate'),
    videoCodec: text('video_codec'),
    videoProfile: text('video_profile'),
    videoBitDepth: integer('video_bit_depth'),
    videoDynamicRange: text('video_dynamic_range'),
    videoFrameRate: text('video_frame_rate'),
    videoScanType: text('video_scan_type'),
    container: text('container'),
    audioCodec: text('audio_codec'),
    audioChannels: integer('audio_channels'),
    audioProfile: text('audio_profile'),
    audioStreamsJson: text('audio_streams_json'),
    subtitleStreamsJson: text('subtitle_streams_json'),
    streamDetailsAvailable: integer('stream_details_available', { mode: 'boolean' })
      .notNull().default(false),
    fileSize: integer('file_size'), // decimal KB, same convention as items.fileSize
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.serverId, table.mediaId] }),
    itemFk: foreignKey({
      columns: [table.serverId, table.itemRatingKey],
      foreignColumns: [items.serverId, items.ratingKey],
    }).onDelete('cascade'),
    libraryFk: foreignKey({
      columns: [table.serverId, table.libraryKey],
      foreignColumns: [libraries.serverId, libraries.key],
    }).onDelete('cascade'),
    itemIdx: index('item_media_versions_item_idx').on(table.serverId, table.itemRatingKey),
    libraryIdx: index('item_media_versions_library_idx').on(table.serverId, table.libraryKey),
  }),
);

// One row per file-backed Plex `Media` entry on an episode — but ONLY for episodes that
// already have 2+ such entries. Deliberately asymmetric with itemMediaVersions, which
// stores every file-backed movie version unconditionally: movies already
// get exactly 1 row per movie in `items` regardless of duplicate status, so 1 row per
// movie there is proportional to what's already stored. Episodes have no such
// baseline — they are never stored as individual rows anywhere (see CLAUDE.md's Scale
// assumptions) — so storing one row per episode unconditionally would scale with total
// episode count across every TV library on the server, which is exactly what this app
// avoids elsewhere. Filtering to genuine duplicates only at WRITE time
// (mapEpisodeMediaVersions in integrations/plex) keeps this table's size bounded by actual
// duplicate-episode count, not library size. episodeRatingKey is NOT FK'd (no episodes
// table exists to reference); seasonRatingKey and showRatingKey are FK'd since those
// parent rows do exist. episodeTitle/episodeIndex/seasonIndex are denormalized here
// since there's nowhere else per-episode metadata is ever stored for TV libraries.
export const episodeMediaVersions = sqliteTable(
  'episode_media_versions',
  {
    serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
    mediaId: integer('media_id').notNull(),
    episodeRatingKey: text('episode_rating_key').notNull(),
    seasonRatingKey: text('season_rating_key').notNull(),
    showRatingKey: text('show_rating_key').notNull(),
    libraryKey: text('library_key').notNull(),
    episodeTitle: text('episode_title').notNull(),
    episodeIndex: integer('episode_index').notNull(),
    seasonIndex: integer('season_index').notNull(),
    videoResolution: text('video_resolution'),
    width: integer('width'),
    height: integer('height'),
    duration: integer('duration'),
    bitrate: integer('bitrate'),
    videoCodec: text('video_codec'),
    videoProfile: text('video_profile'),
    videoBitDepth: integer('video_bit_depth'),
    videoDynamicRange: text('video_dynamic_range'),
    videoFrameRate: text('video_frame_rate'),
    videoScanType: text('video_scan_type'),
    container: text('container'),
    audioCodec: text('audio_codec'),
    audioChannels: integer('audio_channels'),
    audioProfile: text('audio_profile'),
    audioStreamsJson: text('audio_streams_json'),
    subtitleStreamsJson: text('subtitle_streams_json'),
    streamDetailsAvailable: integer('stream_details_available', { mode: 'boolean' })
      .notNull().default(false),
    fileSize: integer('file_size'), // decimal KB, same convention as itemMediaVersions
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.serverId, table.mediaId] }),
    seasonFk: foreignKey({
      columns: [table.serverId, table.seasonRatingKey],
      foreignColumns: [seasons.serverId, seasons.ratingKey],
    }).onDelete('cascade'),
    showFk: foreignKey({
      columns: [table.serverId, table.showRatingKey],
      foreignColumns: [items.serverId, items.ratingKey],
    }).onDelete('cascade'),
    libraryFk: foreignKey({
      columns: [table.serverId, table.libraryKey],
      foreignColumns: [libraries.serverId, libraries.key],
    }).onDelete('cascade'),
    episodeIdx: index('episode_media_versions_episode_idx').on(
      table.serverId,
      table.episodeRatingKey,
    ),
    seasonIdx: index('episode_media_versions_season_idx').on(
      table.serverId,
      table.seasonRatingKey,
    ),
    libraryIdx: index('episode_media_versions_library_idx').on(table.serverId, table.libraryKey),
    showIdx: index('episode_media_versions_show_idx').on(table.serverId, table.showRatingKey),
  }),
);

export const syncLog = sqliteTable(
  'sync_log',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    serverId: integer('server_id').references(() => servers.id),
    libraryKey: text('library_key'),
    startedAt: integer('started_at').notNull(),
    finishedAt: integer('finished_at'),
    status: text('status', { enum: ['pending', 'success', 'error'] }).notNull(),
    itemsProcessed: integer('items_processed').default(0),
    error: text('error'),
  },
  (table) => ({
    // Backs pruneOldSyncLogs' `WHERE finished_at < cutoff` — without this, that query
    // (run hourly, and at startup) is a full table scan for the life of the container.
    finishedAtIdx: index('sync_log_finished_at_idx').on(table.finishedAt),
  }),
);

export const deletionOperations = sqliteTable(
  'deletion_operations',
  {
    id: text('id').primaryKey(),
    clientRequestId: text('client_request_id').notNull(),
    requestHash: text('request_hash').notNull(),
    serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
    libraryKey: text('library_key').notNull(),
    kind: text('kind', { enum: ['whole_item', 'movie_version', 'episode_version'] }).notNull(),
    status: text('status', {
      enum: [
        'queued',
        'running',
        'waiting_retry',
        'completed',
        'completed_with_warning',
        'needs_attention',
        'cancelled',
      ],
    }).notNull().default('queued'),
    targetCount: integer('target_count').notNull(),
    completedCount: integer('completed_count').notNull().default(0),
    warningCount: integer('warning_count').notNull().default(0),
    removalConfirmedCount: integer('removal_confirmed_count').notNull().default(0),
    failedCount: integer('failed_count').notNull().default(0),
    logicalSizeRemoved: integer('logical_size_removed').notNull().default(0),
    nextRetryAt: integer('next_retry_at'),
    createdAt: integer('created_at').notNull(),
    startedAt: integer('started_at'),
    finishedAt: integer('finished_at'),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    requestUnique: uniqueIndex('deletion_operations_request_unique').on(
      table.serverId,
      table.clientRequestId,
    ),
    workIdx: index('deletion_operations_work_idx').on(
      table.status,
      table.nextRetryAt,
      table.createdAt,
    ),
    libraryFk: foreignKey({
      columns: [table.serverId, table.libraryKey],
      foreignColumns: [libraries.serverId, libraries.key],
    }).onDelete('cascade'),
  }),
);

export const deletionTargets = sqliteTable(
  'deletion_targets',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    operationId: text('operation_id').notNull().references(() => deletionOperations.id, {
      onDelete: 'cascade',
    }),
    ordinal: integer('ordinal').notNull(),
    targetKind: text('target_kind', { enum: ['whole_item', 'movie_version', 'episode_version'] })
      .notNull(),
    targetKey: text('target_key').notNull(),
    title: text('title').notNull(),
    snapshot: text('snapshot').notNull(),
    status: text('status', {
      enum: [
        'queued',
        'running',
        'waiting_retry',
        'completed',
        'completed_with_warning',
        'needs_attention',
        'cancelled',
      ],
    }).notNull().default('queued'),
    phase: text('phase', {
      enum: [
        'validating',
        'download_cleanup',
        'arr_coordination',
        'plex_reconciliation',
        'finalizing',
      ],
    }).notNull().default('validating'),
    removalConfirmedAt: integer('removal_confirmed_at'),
    plexReconciledAt: integer('plex_reconciled_at'),
    plexAttemptCount: integer('plex_attempt_count').notNull().default(0),
    warning: text('warning'),
    attemptCount: integer('attempt_count').notNull().default(0),
    nextRetryAt: integer('next_retry_at'),
    error: text('error'),
    logicalSize: integer('logical_size'),
    storageOutcome: text('storage_outcome', { enum: ['verified', 'unknown', 'mixed'] }),
    verifiedHardlinkDataSize: integer('verified_hardlink_data_size'),
    verifiedFileCount: integer('verified_file_count'),
    unknownFileCount: integer('unknown_file_count'),
    storageOutcomeReasons: text('storage_outcome_reasons'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    ordinalUnique: uniqueIndex('deletion_targets_operation_ordinal_unique').on(
      table.operationId,
      table.ordinal,
    ),
    workIdx: index('deletion_targets_work_idx').on(
      table.status,
      table.nextRetryAt,
      table.operationId,
      table.ordinal,
    ),
  }),
);

export const mediaVersionReservations = sqliteTable(
  'media_version_reservations',
  {
    serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
    mediaKind: text('media_kind', { enum: ['movie', 'episode'] }).notNull(),
    mediaId: integer('media_id').notNull(),
    ratingKey: text('rating_key').notNull(),
    operationId: text('operation_id').notNull().references(() => deletionOperations.id, {
      onDelete: 'cascade',
    }),
    targetId: integer('target_id').notNull().references(() => deletionTargets.id, {
      onDelete: 'cascade',
    }),
    createdAt: integer('created_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.serverId, table.mediaKind, table.mediaId] }),
    ratingIdx: index('media_version_reservations_rating_idx').on(
      table.serverId,
      table.mediaKind,
      table.ratingKey,
    ),
  }),
);

// Serializes every coordinated operation that can mutate one Radarr movie. A
// management hold is the same identity reservation with a different state, so
// recovery never creates an unlock/reacquire gap.
export const radarrMovieReservations = sqliteTable(
  'radarr_movie_reservations',
  {
    serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
    arrInstanceId: integer('arr_instance_id').notNull().references(() => arrInstances.id, {
      onDelete: 'cascade',
    }),
    movieId: integer('movie_id').notNull(),
    operationId: text('operation_id').notNull().references(() => deletionOperations.id, {
      onDelete: 'cascade',
    }),
    targetId: integer('target_id').notNull().references(() => deletionTargets.id, {
      onDelete: 'cascade',
    }),
    planFingerprint: text('plan_fingerprint').notNull(),
    state: text('state', { enum: ['reserved', 'management_hold'] }).notNull().default('reserved'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.serverId, table.arrInstanceId, table.movieId] }),
    operationIdx: index('radarr_movie_reservations_operation_idx').on(table.operationId),
  }),
);

// General admin activity log — one row per meaningful action (a completed sync, a
// batch deletion, etc.), not per underlying DB write. Deliberately separate from
// sync_log: sync_log has typed columns and in-flight progress plumbing for the
// sync-only view, while this table is a generic, append-only feed for everything
// else. A sync still gets a row here too (referencing its sync_log id via payload)
// so it shows up in the unified feed without this table needing to know sync_log's
// schema. No `summary` column: the human-readable line is rendered from `type` +
// `payload` at display time (frontend), not persisted, so wording can still be
// changed/localized for events that already happened.
export const events = sqliteTable(
  'events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    serverId: integer('server_id').references(() => servers.id),
    type: text('type', {
      enum: [
        'sync.completed',
        'sync.failed',
        'items.deleted',
        'media.deleted',
        'deletion.completed',
        'user.removed',
      ],
    })
      .notNull(),
    payload: text('payload'), // JSON: event-specific detail, see EventType in shared/types.ts
    createdAt: integer('created_at').notNull(),
  },
  (table) => ({
    // Matches the activity feed's actual query shape (WHERE server_id = ? ORDER BY id DESC).
    serverIdIdx: index('events_server_id_idx').on(table.serverId, table.id),
    // Backs pruneOldEvents' `WHERE created_at < cutoff`, filtered independently of id/serverId.
    createdAtIdx: index('events_created_at_idx').on(table.createdAt),
  }),
);

export const historicalDownloadAccess = sqliteTable('historical_download_access', {
  id: text('id').primaryKey(),
  serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
  arrInstanceId: integer('arr_instance_id').notNull().references(() => arrInstances.id, {
    onDelete: 'cascade',
  }),
  configuration: text('configuration').notNull(),
  revision: text('revision').notNull(),
  status: text('status').notNull(),
  sample: text('sample'),
  reason: text('reason'),
  checkedAt: integer('checked_at'),
  succeededAt: integer('succeeded_at'),
  problemRevision: text('problem_revision'),
  dismissedRevision: text('dismissed_revision'),
});

export const historicalDownloadJournal = sqliteTable(
  'historical_download_journal',
  {
    id: text('id').primaryKey(),
    operationId: text('operation_id').notNull().references(() => deletionOperations.id),
    entry: text('entry').notNull(),
    evidence: text('evidence').notNull(),
    validation: text('validation'),
    status: text('status').notNull().default('pending'),
    reason: text('reason'),
    intentAt: integer('intent_at'),
    finishedAt: integer('finished_at'),
  },
  (table) => ({
    operationIdx: index('historical_download_journal_operation_idx').on(table.operationId),
  }),
);

// Global physical-entry key intentionally has no server prefix and is not an inode key.
export const historicalDownloadReservations = sqliteTable('historical_download_reservations', {
  entry: text('entry').primaryKey(),
  journalId: text('journal_id').notNull().references(() => historicalDownloadJournal.id),
});

// Permanent accounting for logical Plex media removed through this app. Unlike the
// activity feed, these rows are never pruned: their aggregate is the lifetime
// "Media removed" metric. This deliberately measures the synced media payload, not
// filesystem blocks freed (which hardlinks, snapshots, and remote Plex hosts make
// impossible to determine reliably from the container).
export const mediaRemovals = sqliteTable(
  'media_removals',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    serverId: integer('server_id').notNull().references(() => servers.id, {
      onDelete: 'cascade',
    }),
    operationId: text('operation_id').notNull(),
    targetKind: text('target_kind', {
      enum: ['item', 'movie_version', 'episode_version'],
    }).notNull(),
    targetKey: text('target_key').notNull(),
    // Decimal KB, matching items.fileSize. Null preserves the distinction between a
    // genuinely zero-byte payload and a removal whose size Plex did not report.
    mediaSize: integer('media_size'),
    // Legacy rows are logically attributable. A verified-storage checkpoint may create
    // the row before Plex finalization and flips this to true only when logical removal
    // is attributable under the existing audit rules.
    logicalAttributable: integer('logical_attributable', { mode: 'boolean' }).notNull().default(
      true,
    ),
    verifiedHardlinkDataSize: integer('verified_hardlink_data_size').notNull().default(0),
    verifiedFileCount: integer('verified_file_count'),
    unknownFileCount: integer('unknown_file_count'),
    storageOutcome: text('storage_outcome', { enum: ['verified', 'unknown', 'mixed'] }),
    createdAt: integer('created_at').notNull(),
  },
  (table) => ({
    serverIdIdx: index('media_removals_server_id_idx').on(table.serverId, table.id),
    operationTargetUnique: uniqueIndex('media_removals_operation_target_unique').on(
      table.serverId,
      table.operationId,
      table.targetKind,
      table.targetKey,
    ),
  }),
);

// Saved Missing Content audits and bounded per-sync staging.
export const missingAuditScopes = sqliteTable(
  'missing_audit_scopes',
  {
    serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
    instanceId: integer('instance_id').notNull().references(() => arrInstances.id, {
      onDelete: 'cascade',
    }),
    libraryKey: text('library_key').notNull(),
    syncId: integer('sync_id').notNull(),
    fingerprint: text('fingerprint').notNull(),
    attemptedAt: integer('attempted_at').notNull(),
    completedAt: integer('completed_at'),
    status: text('status').notNull(),
    reason: text('reason'),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.serverId, table.instanceId, table.libraryKey] }),
  }),
);
export const missingFindings = sqliteTable('missing_findings', {
  serverId: integer('server_id').notNull().references(() => servers.id, { onDelete: 'cascade' }),
  instanceId: integer('instance_id').notNull().references(() => arrInstances.id, {
    onDelete: 'cascade',
  }),
  libraryKey: text('library_key').notNull(),
  movieId: integer('movie_id').notNull(),
  type: text('type').notNull(),
  title: text('title').notNull(),
  evidence: text('evidence').notNull(),
  firstSeen: integer('first_seen').notNull(),
  lastSeen: integer('last_seen').notNull(),
  resolvedAt: integer('resolved_at'),
  dismissed: integer('dismissed').notNull().default(0),
}, (table) => ({
  pk: primaryKey({ columns: [table.serverId, table.instanceId, table.libraryKey, table.movieId] }),
  titlePage: index('missing_findings_title_page').on(
    table.serverId,
    table.resolvedAt,
    table.title,
    table.instanceId,
    table.libraryKey,
    table.movieId,
    table.type,
    table.dismissed,
  ),
  page: index('missing_findings_page').on(
    table.serverId,
    table.resolvedAt,
    table.type,
    table.instanceId,
    table.libraryKey,
    table.title,
    table.movieId,
  ),
}));
export const missingStagePlex = sqliteTable('missing_stage_plex', {
  syncId: integer('sync_id').notNull(),
  libraryKey: text('library_key').notNull(),
  ratingKey: text('rating_key').notNull(),
  evidence: text('evidence').notNull(),
  completePaths: integer('complete_paths').notNull(),
}, (table) => ({ pk: primaryKey({ columns: [table.syncId, table.libraryKey, table.ratingKey] }) }));
export const missingStageKeys = sqliteTable(
  'missing_stage_keys',
  {
    syncId: integer('sync_id').notNull(),
    libraryKey: text('library_key').notNull(),
    kind: text('kind').notNull(),
    value: text('value').notNull(),
    ratingKey: text('rating_key').notNull(),
  },
  (table) => ({
    pk: primaryKey({
      columns: [table.syncId, table.libraryKey, table.kind, table.value, table.ratingKey],
    }),
  }),
);
export const missingStageMovies = sqliteTable('missing_stage_movies', {
  syncId: integer('sync_id').notNull(),
  instanceId: integer('instance_id').notNull(),
  movieId: integer('movie_id').notNull(),
  evidence: text('evidence'),
  queueStatus: text('queue_status'),
}, (table) => ({ pk: primaryKey({ columns: [table.syncId, table.instanceId, table.movieId] }) }));
export const missingStageQueue = sqliteTable(
  'missing_stage_queue',
  {
    syncId: integer('sync_id').notNull(),
    instanceId: integer('instance_id').notNull(),
    queueId: integer('queue_id').notNull(),
    movieId: integer('movie_id').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.syncId, table.instanceId, table.queueId] }),
    movie: index('missing_queue_movie').on(table.syncId, table.instanceId, table.movieId),
  }),
);
export const missingStageFindings = sqliteTable(
  'missing_stage_findings',
  {
    syncId: integer('sync_id').notNull(),
    instanceId: integer('instance_id').notNull(),
    libraryKey: text('library_key').notNull(),
    movieId: integer('movie_id').notNull(),
    type: text('type').notNull(),
    title: text('title').notNull(),
    evidence: text('evidence').notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.syncId, table.instanceId, table.libraryKey, table.movieId] }),
  }),
);
export const missingQueueChecks = sqliteTable('missing_queue_checks', {
  instanceId: integer('instance_id').primaryKey().references(() => arrInstances.id, {
    onDelete: 'cascade',
  }),
  generation: text('generation').notNull(),
  revision: integer('revision').notNull(),
  attemptedAt: integer('attempted_at').notNull(),
  completedAt: integer('completed_at'),
  status: text('status').notNull(),
});

export const missingQueueStage = sqliteTable(
  'missing_queue_stage',
  {
    instanceId: integer('instance_id').notNull().references(() => arrInstances.id, {
      onDelete: 'cascade',
    }),
    rowId: integer('row_id').notNull(),
    groupKey: text('group_key'),
    title: text('title'),
    warning: text('warning'),
    owner: integer('owner'),
    series: integer('series'),
    download: text('download'),
  },
  (t) => [
    primaryKey({ columns: [t.instanceId, t.rowId] }),
    index('missing_queue_stage_group').on(t.instanceId, t.groupKey),
  ],
);

export const missingQueueIncidents = sqliteTable(
  'missing_queue_incidents',
  {
    instanceId: integer('instance_id').notNull().references(() => arrInstances.id, {
      onDelete: 'cascade',
    }),
    groupKey: text('group_key').notNull(),
    title: text('title').notNull(),
    warning: text('warning').notNull(),
    members: text('members').notNull(),
    series: integer('series'),
    download: text('download'),
    verification: text('verification'),
    movieAvailability: text('movie_availability'),
    showLookup: text('show_lookup'),
    importGeneration: text('import_generation'),

    firstSeen: integer('first_seen').notNull(),
    lastSeen: integer('last_seen').notNull(),
    dismissed: integer('dismissed').notNull().default(0),
    clearedAt: integer('cleared_at'),
  },
  (t) => [
    primaryKey({ columns: [t.instanceId, t.groupKey] }),
    index('missing_queue_active').on(t.instanceId, t.clearedAt, t.title),
  ],
);
export const missingTvStage = sqliteTable(
  'missing_tv_stage',
  {
    sync: integer('sync').notNull(),
    library: text('library').notNull(),
    rating: text('rating').notNull(),
    parent: text('parent'),
    tvdb: integer('tvdb'),
    season: integer('season'),
    episode: integer('episode'),
    fileBacked: integer('file_backed').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sync, t.library, t.rating] }),
    index('missing_tv_identity').on(t.sync, t.library, t.tvdb, t.parent),
    index('missing_tv_episode_slot').on(t.sync, t.library, t.parent, t.season, t.episode),
  ],
);
export const missingTvScopes = sqliteTable('missing_tv_scopes', {
  instance: integer('instance').notNull().references(() => arrInstances.id, {
    onDelete: 'cascade',
  }),
  library: text('library').notNull(),
  sync: integer('sync').notNull(),
  fingerprint: text('fingerprint').notNull(),
  complete: integer('complete').notNull(),
  checked: integer('checked'),
  reason: text('reason').notNull(),
}, (t) => [primaryKey({ columns: [t.instance, t.library] })]);
