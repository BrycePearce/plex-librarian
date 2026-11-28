import { type SqliteClient, withTransaction } from '../../db/index.ts';
import type { PlexRawMetadata } from '../../integrations/plex/index.ts';
import { execute, rows } from './store.ts';

function titleKey(title: string, year: number) {
  return JSON.stringify([
    title.normalize('NFC').replace(/[._\s]+/g, ' ').trim().toLowerCase(),
    year,
  ]);
}

// A release title is a search hint only. It cannot establish episode membership.
function releaseKey(title: string) {
  const match = /^(.+?)[ ._]+\(?(\d{4})\)?(?:[ ._-]+S\d{1,2}\b|[ ._-]+S\d{1,2}E\d+\b|$)/i.exec(
    title,
  );
  return match ? titleKey(match[1], Number(match[2])) : null;
}
export function unmatchedTitleKeys(db: SqliteClient, instance: number) {
  const candidates = rows<{ title: string }>(
    db,
    'SELECT title FROM missing_queue_incidents WHERE instance_id=? AND cleared_at IS NULL AND series IS NULL AND json_array_length(members)=0 LIMIT 501',
    instance,
  );
  return candidates.length > 500 ? [] : candidates.flatMap(({ title }) => releaseKey(title) ?? []);
}
export function stageShowTitles(
  db: SqliteClient,
  sync: number,
  library: string,
  page: PlexRawMetadata[] | undefined,
  wanted: Set<string>,
) {
  if (!page) throw Error('Missing show page');
  for (const item of page) {
    if (
      item.type !== 'show' || !item.ratingKey || !item.title ||
      (item.librarySectionID !== undefined && String(item.librarySectionID) !== library)
    ) throw Error('Incomplete show identity');
    if (!item.year) continue;
    const key = titleKey(item.title, item.year);
    if (!wanted.has(key)) continue;
    execute(
      db,
      "INSERT OR IGNORE INTO missing_stage_keys VALUES(?,'','show-title-year',?,?)",
      sync,
      key,
      item.ratingKey,
    );
  }
}
export function publishShowLookups(
  db: SqliteClient,
  server: number,
  sync: number,
  instance: number,
  complete: Set<string>,
) {
  const libraries = rows<{ key: string }>(
    db,
    "SELECT key FROM libraries WHERE server_id=? AND type='show'",
    server,
  );
  if (
    !libraries.length || libraries.length !== complete.size ||
    libraries.some((l) => !complete.has(l.key))
  ) return;
  const candidates = rows<{ group_key: string; title: string }>(
    db,
    'SELECT group_key,title FROM missing_queue_incidents WHERE instance_id=? AND cleared_at IS NULL AND series IS NULL AND json_array_length(members)=0 LIMIT 501',
    instance,
  );
  if (candidates.length > 500) return;
  const checked = Math.floor(Date.now() / 1000);
  for (const candidate of candidates) {
    const key = releaseKey(candidate.title);
    if (!key) continue;
    const found = rows<{ rating_key: string }>(
      db,
      "SELECT rating_key FROM missing_stage_keys WHERE sync_id=? AND library_key='' AND kind='show-title-year' AND value=? LIMIT 2",
      sync,
      key,
    );
    const status = found.length === 1 ? 'found' : found.length ? 'ambiguous' : 'unmatched';
    execute(
      db,
      'UPDATE missing_queue_incidents SET show_lookup=? WHERE instance_id=? AND group_key=?',
      JSON.stringify({
        status,
        checked,
        ratingKey: status === 'found' ? found[0].rating_key : undefined,
      }),
      instance,
      candidate.group_key,
    );
  }
}

// Snapshot at most 4096 local shows before yielding. Playback updates can reorder the
// library index at any time, so OFFSET reads across transactions can skip a show.
export async function stageLocalShowTitles(
  server: number,
  sync: number,
  libraries: Set<string>,
  wanted: Set<string>,
  signal: AbortSignal,
) {
  const snapshot = withTransaction((db) => {
    const shows: Array<{ library: string; items: PlexRawMetadata[] }> = [];
    let remaining = 4096;
    for (const library of libraries) {
      const items = rows<PlexRawMetadata>(
        db,
        'SELECT rating_key AS ratingKey,type,title,year FROM items INDEXED BY items_library_stale_idx WHERE server_id=? AND library_key=? LIMIT ?',
        server,
        library,
        remaining + 1,
      );
      if (items.length > remaining) return null;
      remaining -= items.length;
      shows.push({ library, items });
    }
    return shows;
  });
  if (!snapshot) return false;
  for (const { library, items } of snapshot) {
    for (let start = 0; start < items.length; start += 256) {
      if (signal.aborted) return false;
      try {
        withTransaction((db) =>
          stageShowTitles(db, sync, library, items.slice(start, start + 256), wanted)
        );
      } catch {
        return false;
      }
      if (start + 256 < items.length) await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
  return !signal.aborted;
}
