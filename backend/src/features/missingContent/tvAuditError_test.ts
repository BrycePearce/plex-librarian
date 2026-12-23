import { assertEquals, assertStringIncludes } from '@std/assert';
import { ArrApiError } from '../../integrations/arr/client.ts';
import { PlexSyncReadTimeout } from '../../integrations/plex/client.ts';
import { seriesCoverage, TvAuditError, tvDiagnostic } from './tvAuditError.ts';

Deno.test('TV audit distinguishes sync cancellation, audit deadline and individual Plex timeouts', () => {
  const context = { stage: 'PLEX_INVENTORY_READ' as const };
  const interrupted = AbortSignal.abort();
  const live = new AbortController().signal;
  const error = new PlexSyncReadTimeout('private request');
  assertEquals(tvDiagnostic(error, context, interrupted, true).log.code, 'AUDIT_CANCELLED');
  assertEquals(tvDiagnostic(error, context, interrupted, false).log.code, 'AUDIT_TIMEOUT');
  assertEquals(tvDiagnostic(error, context, live, false).log.code, 'PLEX_READ_TIMEOUT');
});

Deno.test('TV diagnostics expose HTTP status and special episode numbers without provider text', () => {
  const context = { stage: 'SONARR_HISTORY_READ' as const, series: { id: 7 } };
  const live = new AbortController().signal;
  const failure = tvDiagnostic(new ArrApiError('private body', 503), context, live, false);
  assertEquals(failure.log.code, 'SONARR_HISTORY_READ');
  assertStringIncludes(failure.diagnostic.identifiers, 'HTTP 503');
  const special = tvDiagnostic(
    new TvAuditError('PLEX_TVDB_MISSING', {
      season: 0,
      episode: 1,
      ratingKey: 'private path',
      episodeId: Infinity,
    }),
    context,
    live,
    false,
  );
  assertEquals(special.diagnostic.subject, 'S00E01');
  assertEquals(special.log.episodeId, undefined);
  assertEquals(special.log.ratingKey, undefined);
  assertEquals(JSON.stringify([failure, special]).includes('private'), false);
});

Deno.test('series names appear only in the UI and unsafe titles fall back to the Sonarr ID', () => {
  const diagnostic = (title: string) =>
    tvDiagnostic(
      new TvAuditError('PLEX_TVDB_MISSING'),
      { stage: 'AUDIT_INTERNAL', series: { id: 7, title } },
      new AbortController().signal,
      false,
    );
  const named = diagnostic('  Batman  ');
  assertEquals(named.diagnostic.subject, 'Batman');
  assertEquals(named.diagnostic.identifiers, 'Sonarr Series ID: 7');
  assertEquals(JSON.stringify(named.log).includes('Batman'), false);
  for (
    const title of [
      '',
      '/private/show',
      'https://private',
      'foo\nbar',
      'token=private',
      'a'.repeat(201),
    ]
  ) {
    const { subject, identifiers } = diagnostic(title).diagnostic;
    assertEquals(subject, '');
    assertEquals(identifiers, 'Sonarr Series ID: 7');
  }
});

Deno.test('series coverage preserves earlier plain text and handles unreadable records', () => {
  const reason = 'Plex or manager coverage incomplete.';
  assertEquals(seriesCoverage(reason), { reason });
  for (const invalid of ['{', '{}']) {
    assertEquals(seriesCoverage(invalid), {
      reason: 'Run a library sync for episode verification.',
    });
  }
});
