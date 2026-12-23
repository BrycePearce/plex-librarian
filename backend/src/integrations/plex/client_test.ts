import { assertEquals, assertRejects } from '@std/assert';
import {
  extractExternalIds,
  mapActiveSessions,
  PlexClient,
  PlexInventoryError,
  PlexSyncReadTimeout,
  PlexTrackedShowError,
  trackedTvdbId,
} from './client.ts';

Deno.test('tracked TVDB identities distinguish legacy show IDs from episode IDs', () => {
  const show = {
    ratingKey: '5',
    title: 'Example',
    type: 'show',
    guid: 'com.plexapp.agents.thetvdb://77?lang=en',
  };
  assertEquals(trackedTvdbId(show), 77);
  const episode = { ...show, type: 'episode', guid: 'com.plexapp.agents.thetvdb://77/1/1?lang=en' };
  assertEquals(trackedTvdbId(episode), undefined);
  assertEquals(trackedTvdbId({ ...episode, Guid: [{ id: 'tvdb://901' }] }), 901);
});

Deno.test('tracked shows batch missing TVDB IDs and verify episode ownership before accepting details', async () => {
  const show = { type: 'show', ratingKey: '5', librarySectionID: 1, Guid: [{ id: 'tvdb://77' }] };
  const episodes = [1, 2, 3].map((index) => ({
    type: 'episode',
    ratingKey: String(100 + index),
    librarySectionID: 1,
    grandparentRatingKey: '5',
    parentRatingKey: '6',
    parentIndex: 0,
    index,
    guid: 'plex://episode/' + index,
    Media: [{ Part: [{ file: '/listed/' + index }] }],
    Guid: [{ id: index === 2 ? 'tvdb://902' : 'imdb://tt' + index }],
  }));
  const details = [episodes[2], episodes[0]].map((e) => ({
    ...e,
    Media: [],
    Guid: [{ id: 'tvdb://' + (900 + e.index) }],
  }));
  const calls: string[] = [];
  const read = (records: unknown[], listing: unknown[] = episodes) => {
    calls.length = 0;
    const client = new PlexClient('http://fixture.invalid', 'token', undefined, (input) => {
      const url = new URL(String(input));
      calls.push(url.pathname);
      assertEquals(url.searchParams.get('includeGuids'), '1');
      const Metadata = url.pathname.endsWith('/5')
        ? [show]
        : url.pathname.endsWith('/allLeaves')
        ? listing
        : records;
      return Promise.resolve(
        Response.json({
          MediaContainer: { Metadata, size: Metadata.length, totalSize: Metadata.length },
        }),
      );
    });
    return Array.fromAsync(client.trackedShowPages('1', '5', 77, 10, new AbortController().signal));
  };
  const pages = await read(details);
  assertEquals(calls, [
    '/library/metadata/5',
    '/library/metadata/5/allLeaves',
    '/library/metadata/101,103',
  ]);
  assertEquals(pages[1].page.map(trackedTvdbId), [901, 902, 903]);
  assertEquals(pages[1].page.map((e) => e.Media), episodes.map((e) => e.Media));
  await read([], pages[1].page);
  assertEquals(calls.length, 2);
  for (
    const records of [
      [details[0]],
      [details[0], details[0]],
      ...[
        { ratingKey: '999' },
        { librarySectionID: 2 },
        { grandparentRatingKey: '9' },
        { parentRatingKey: '9' },
        { parentIndex: 1 },
        { index: 9 },
        { guid: 'plex://episode/other' },
        { type: 'show' },
      ].map((change) => [details[0], { ...details[1], ...change }]),
    ]
  ) {
    assertEquals(
      (await assertRejects(() => read(records), PlexTrackedShowError)).code,
      'PLEX_EPISODE_DETAILS',
    );
  }
  const missing = await assertRejects(() => read([details[0], episodes[0]]), PlexTrackedShowError);
  assertEquals([missing.code, missing.ratingKey], ['PLEX_TVDB_MISSING', '101']);
  const conflict = await assertRejects(
    () => read([], [{ ...episodes[0], Guid: [{ id: 'tvdb://901' }, { id: 'tvdb://902' }] }]),
    PlexTrackedShowError,
  );
  assertEquals(conflict.code, 'PLEX_TVDB_CONFLICT');
  assertEquals(calls.length, 2);
});

Deno.test('tracked show validation distinguishes failed checks and exposes only numeric episode context', async () => {
  const show = {
    type: 'show',
    ratingKey: '5',
    librarySectionID: '1',
    Guid: [{ id: 'tvdb://77' }],
  };
  const parent = { size: 1, Metadata: [show] };
  const foreign = {
    type: 'episode',
    ratingKey: '101',
    grandparentRatingKey: '6',
    parentIndex: 0,
    index: 3,
    title: 'private',
  };
  const failure = (episodes: unknown, series: unknown = parent) => {
    const client = new PlexClient(
      'http://fixture.invalid',
      'token',
      undefined,
      (url) =>
        Promise.resolve(Response.json({
          MediaContainer: String(url).includes('/allLeaves') ? episodes : series,
        })),
    );
    return assertRejects(
      () =>
        Array.fromAsync(client.trackedShowPages('1', '5', 77, 10, new AbortController().signal)),
      PlexTrackedShowError,
    );
  };
  assertEquals((await failure({}, { size: 0 })).code, 'PLEX_SHOW_IDENTITY');
  assertEquals((await failure({ totalSize: 11 })).code, 'PLEX_EPISODE_BUDGET');
  assertEquals((await failure({ size: 0, totalSize: 1 })).code, 'PLEX_PAGE_INCOMPLETE');
  const unrelated = await failure({ size: 1, totalSize: 1, Metadata: [foreign] });
  assertEquals([unrelated.code, unrelated.ratingKey, unrelated.season, unrelated.episode], [
    'PLEX_EPISODE_UNRELATED',
    '101',
    0,
    3,
  ]);
  const malformed = await failure({
    size: 1,
    totalSize: 1,
    Metadata: [{ ...foreign, ratingKey: '/private', index: 'private', parentIndex: -1 }],
  });
  assertEquals(malformed.code, 'PLEX_EPISODE_UNRELATED');
  assertEquals([malformed.ratingKey, malformed.season, malformed.episode], [
    undefined,
    undefined,
    undefined,
  ]);
  assertEquals(JSON.stringify(malformed).includes('private'), false);
});

Deno.test('tracked show reads distinguish invalid HTTP 200 bodies without exposing their contents', async () => {
  for (
    const [body, code] of [
      [null, 'PLEX_RESPONSE_EMPTY'],
      ['', 'PLEX_RESPONSE_EMPTY'],
      ['private response', 'PLEX_RESPONSE_INVALID'],
      [new Uint8Array(8 * 1024 * 1024 + 1), 'PLEX_RESPONSE_LIMIT'],
    ] as const
  ) {
    const client = new PlexClient(
      'http://fixture.invalid',
      'token',
      undefined,
      () => Promise.resolve(new Response(body)),
    );
    const error = await assertRejects(
      () => client.trackedShowPages('1', '5', 77, 10, new AbortController().signal).next(),
      PlexInventoryError,
    );
    assertEquals(error.code, code);
    assertEquals(error.message.includes('private'), false);
  }
});

Deno.test('sync retries a timed-out inventory body and yields the recovered page once', async () => {
  const offsets: string[] = [];
  const client = new PlexClient('http://fixture.invalid', 'token', undefined, (_url, init) => {
    offsets.push(new Headers(init?.headers).get('X-Plex-Container-Start')!);
    if (offsets.length === 1) {
      return Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new DOMException('timeout', 'TimeoutError'));
            },
          }),
        ),
      );
    }
    return Promise.resolve(Response.json({ MediaContainer: { totalSize: 0, Metadata: [] } }));
  }).forSync(new AbortController().signal);
  assertEquals(await Array.fromAsync(client.libraryItems('1')), [
    { items: [], mediaVersions: [], auditMetadata: [] },
  ]);
  assertEquals(offsets, ['0', '0']);
});

Deno.test('sync history timeout reports the library, page, deadline and last attempt', async () => {
  let calls = 0;
  const client = new PlexClient('http://fixture.invalid', 'token', undefined, () => {
    calls++;
    return Promise.reject(new DOMException('timeout', 'TimeoutError'));
  }).forSync(new AbortController().signal);
  await assertRejects(
    () => client.libraryHistory('1', 'Movies').next(),
    PlexSyncReadTimeout,
    'Movies watch history at offset 0 (30s deadline, attempt 2)',
  );
  assertEquals(calls, 2);
});

Deno.test('aborting a sync during timeout backoff prevents a second request', async () => {
  const controller = new AbortController();
  let calls = 0;
  const client = new PlexClient('http://fixture.invalid', 'token', undefined, () => {
    calls++;
    setTimeout(() => controller.abort(new Error('sync stopped')), 0);
    return Promise.reject(new DOMException('timeout', 'TimeoutError'));
  }).forSync(controller.signal);
  await assertRejects(() => client.libraries(), Error, 'sync stopped');
  assertEquals(calls, 1);
});

Deno.test('deleteMedia records actual successful and accepted service responses', async () => {
  for (
    const fixture of [
      { status: 202, body: '', expected: 'accepted' },
      { status: 200, body: '', expected: 'succeeded' },
      { status: 204, body: null, expected: 'succeeded' },
      { status: 200, body: '<MediaContainer size="0"/>', expected: 'succeeded' },
      {
        status: 200,
        body: '<?xml version="1.0"?><MediaContainer size="0"></MediaContainer>',
        expected: 'succeeded',
      },
    ]
  ) {
    const requests: Array<{ url: string; method: string | undefined }> = [];
    const responses: unknown[] = [];
    const mockFetch = ((input, init) => {
      requests.push({ url: String(input), method: init?.method });
      return Promise.resolve(new Response(fixture.body, { status: fixture.status }));
    }) as typeof fetch;
    const client = new PlexClient('http://fixture.invalid', 'fixture-token', undefined, mockFetch);
    await client.deleteMedia('123', 456, (response) => responses.push(response));
    assertEquals(requests, [{
      url: 'http://fixture.invalid/library/metadata/123/media/456',
      method: 'DELETE',
    }]);
    assertEquals(responses, [{ status: fixture.expected, httpStatus: fixture.status }]);
  }
});

Deno.test('deleteMedia never records success for invalid bodies or rejected responses', async () => {
  for (
    const fixture of [
      { status: 200, body: '{"success":true}' },
      { status: 200, body: '<html>Login required</html>' },
      { status: 200, body: '<MediaContainer error="permission denied"/>' },
      { status: 202, body: '<MediaContainer status="failed"/>' },
      { status: 200, body: '<MediaContainer><Error/></MediaContainer>' },
      { status: 403, body: 'Forbidden' },
    ]
  ) {
    const responses: unknown[] = [];
    let requests = 0;
    const mockFetch = (() => {
      requests++;
      return Promise.resolve(new Response(fixture.body, { status: fixture.status }));
    }) as typeof fetch;
    const client = new PlexClient('http://fixture.invalid', 'fixture-token', undefined, mockFetch);
    await assertRejects(() =>
      client.deleteMedia('123', 456, (response) => responses.push(response))
    );
    assertEquals(responses, []);
    assertEquals(requests, 1);
  }
});

Deno.test('deleteMedia lost response produces no callback and no automatic replay', async () => {
  let requests = 0;
  const responses: unknown[] = [];
  const mockFetch = (() => {
    requests++;
    return Promise.reject(new TypeError('disposable lost response'));
  }) as typeof fetch;
  const client = new PlexClient('http://fixture.invalid', 'fixture-token', undefined, mockFetch);
  await assertRejects(() => client.deleteMedia('123', 456, (response) => responses.push(response)));
  assertEquals(responses, []);
  assertEquals(requests, 1);
});

Deno.test('libraryLocations reads roots from the section listing, not the navigation endpoint', async () => {
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = ((input) => {
    const path = new URL(String(input)).pathname;
    requests.push(path);
    return Promise.resolve(
      Response.json({
        MediaContainer: {
          Directory: path === '/library/sections'
            ? [
              { key: '1', title: 'Movies', Location: [{ id: 1, path: '/movies' }] },
              {
                key: '2',
                title: 'TV Shows',
                Location: [{ id: 2, path: '/tv' }, { id: 3, path: '/archive/tv' }],
              },
            ]
            : [{ key: 'all', title: 'All' }, { key: 'unwatched', title: 'Unwatched' }],
        },
      }),
    );
  }) as typeof fetch;
  try {
    const client = new PlexClient('http://fixture.invalid', 'fixture-token');
    assertEquals(await client.libraryLocations('2'), {
      libraryKey: '2',
      locations: [{ id: 2, path: '/tv' }, { id: 3, path: '/archive/tv' }],
    });
    assertEquals(requests, ['/library/sections']);
    await assertRejects(
      () => client.libraryLocations('missing'),
      Error,
      'conflicting library section',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test('libraryLocations rejects ambiguous, missing, malformed and duplicate location evidence', async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (
      const Directory of [
        [{ key: '2' }],
        [{ key: '2', Location: [] }],
        [{ key: '2', Location: [{ id: 1, path: '/tv' }] }, {
          key: '2',
          Location: [{ id: 2, path: '/other' }],
        }],
        [{ key: '2', Location: [{ id: -1, path: '/tv' }] }],
        [{ key: '2', Location: [{ id: 1, path: '' }] }],
        [{ key: '2', Location: [{ id: 1, path: '/tv' }, { id: 2, path: '/TV' }] }],
      ]
    ) {
      globalThis.fetch = (() =>
        Promise.resolve(Response.json({ MediaContainer: { Directory } }))) as typeof fetch;
      await assertRejects(() =>
        new PlexClient('http://fixture.invalid', 'fixture-token').libraryLocations('2')
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test('extractExternalIds reads modern Plex GUID arrays', () => {
  assertEquals(
    extractExternalIds({ Guid: [{ id: 'tmdb://550' }, { id: 'tvdb://81189' }] }),
    { tmdbId: 550, tvdbId: 81189 },
  );
});

Deno.test('extractExternalIds reads legacy Plex agent GUIDs', () => {
  assertEquals(
    extractExternalIds({ guid: 'com.plexapp.agents.themoviedb://157336?lang=en' }),
    { tmdbId: 157336, tvdbId: null },
  );
  assertEquals(
    extractExternalIds({ guid: 'com.plexapp.agents.thetvdb://73244?lang=en' }),
    { tmdbId: null, tvdbId: 73244 },
  );
});

Deno.test('extractExternalIds ignores malformed provider IDs', () => {
  assertEquals(extractExternalIds({ Guid: [{ id: 'tmdb://nope' }] }), {
    tmdbId: null,
    tvdbId: null,
  });
});

Deno.test('mapActiveSessions normalizes Plex user, player, and network fields', () => {
  assertEquals(
    mapActiveSessions([{
      sessionKey: '42',
      ratingKey: '9001',
      type: 'episode',
      grandparentRatingKey: '8000',
      User: { id: '7', title: 'friend' },
      Player: {
        address: '203.0.113.12',
        machineIdentifier: 'player-uuid',
        title: 'Living Room TV',
        local: '0',
        state: 'paused',
      },
      Session: { id: 'session-id', location: 'wan' },
    }]),
    [{
      sessionKey: '42',
      ratingKey: '9001',
      type: 'episode',
      grandparentRatingKey: '8000',
      state: 'paused',
      accountId: 7,
      username: 'friend',
      playerUuid: 'player-uuid',
      playerTitle: 'Living Room TV',
      ip: '203.0.113.12',
      isLocal: false,
    }],
  );
});

Deno.test('local accounts expose PMS SystemAccount ids and names', async () => {
  const mockFetch = (() =>
    Promise.resolve(Response.json({
      MediaContainer: {
        size: 5,
        Account: [
          { id: 0, key: '/accounts/0', name: 'System' },
          { id: 1, key: '/accounts/1', name: 'Owner' },
          { id: 7, key: '/accounts/700', name: 'Local display name' },
          { id: 8, name: 'Legacy account' },
          { id: 9, key: '/accounts/not-a-number' },
        ],
      },
    }))) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  assertEquals(await client.localAccounts(), [
    { id: 1, name: 'Owner' },
    { id: 7, name: 'Local display name' },
    { id: 8, name: 'Legacy account' },
    { id: 9, name: null },
  ]);
});

Deno.test('local accounts reject a response without the mandatory owner', async () => {
  const mockFetch = (() =>
    Promise.resolve(Response.json({
      MediaContainer: {
        size: 1,
        Account: [{ id: 700, name: 'Friend' }],
      },
    }))) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  await assertRejects(
    () => client.localAccounts(),
    Error,
    'omitted the server owner',
  );
});

Deno.test('local accounts reject a missing account collection', async () => {
  const mockFetch = (() =>
    Promise.resolve(Response.json({
      MediaContainer: {},
    }))) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  await assertRejects(
    () => client.localAccounts(),
    Error,
    'omitted the account collection',
  );
});

Deno.test('local accounts reject a partially malformed account collection', async () => {
  const mockFetch = (() =>
    Promise.resolve(Response.json({
      MediaContainer: {
        size: 2,
        Account: [
          { id: 1, name: 'Owner' },
          { id: 'not-a-number', name: 'Friend' },
        ],
      },
    }))) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  await assertRejects(
    () => client.localAccounts(),
    Error,
    'contained an invalid account id',
  );
});

Deno.test('local accounts reject a structurally incomplete collection', async () => {
  const mockFetch = (() =>
    Promise.resolve(Response.json({
      MediaContainer: {
        size: 2,
        Account: [{ id: 1, name: 'Owner' }],
      },
    }))) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  await assertRejects(
    () => client.localAccounts(),
    Error,
    'incomplete account collection',
  );
});

Deno.test('local accounts reject duplicate numeric identities', async () => {
  const mockFetch = (() =>
    Promise.resolve(Response.json({
      MediaContainer: {
        size: 3,
        Account: [
          { id: 0, name: 'System' },
          { id: 1, name: 'Owner' },
          { id: 1, name: 'Conflicting owner' },
        ],
      },
    }))) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  await assertRejects(
    () => client.localAccounts(),
    Error,
    'duplicate account id',
  );
});

Deno.test('item sync requests external GUIDs without adding them to episode streams', async () => {
  const urls: string[] = [];
  const mockFetch = ((input: string | URL | Request) => {
    urls.push(String(input));
    return Promise.resolve(Response.json({
      MediaContainer: {
        totalSize: 1,
        Metadata: [{
          ratingKey: '10',
          title: 'Example',
          type: 'show',
          Guid: [{ id: 'tvdb://123' }],
        }],
      },
    }));
  }) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  const itemPage = await client.libraryItems('7', 2).next();
  assertEquals(itemPage.value?.items[0].tvdbId, 123);
  await client.libraryEpisodes('7').next();

  assertEquals(urls, [
    'http://plex:32400/library/sections/7/all?type=2&includeGuids=1',
    'http://plex:32400/library/sections/7/all?type=4',
  ]);
});

Deno.test('history sync rejects a short page instead of publishing partial coverage', async () => {
  const mockFetch = (() =>
    Promise.resolve(Response.json({
      MediaContainer: {
        totalSize: 2,
        Metadata: [{ ratingKey: '1', viewedAt: 100, accountID: 1 }],
      },
    }))) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  await assertRejects(
    () => client.libraryHistory('7').next(),
    Error,
    'received 1 of 2 entries at offset 0',
  );
});

Deno.test('history sync normalizes numeric account ids and rejects malformed identities', async () => {
  const numericStringFetch = (() =>
    Promise.resolve(Response.json({
      MediaContainer: {
        totalSize: 1,
        Metadata: [{ ratingKey: '1', viewedAt: 100, accountID: '700' }],
      },
    }))) as typeof fetch;
  const numericStringClient = new PlexClient(
    'http://plex:32400',
    'token',
    undefined,
    numericStringFetch,
  );
  assertEquals(
    (await numericStringClient.libraryHistory('7').next()).value?.[0].accountID,
    700,
  );

  const malformedFetch = (() =>
    Promise.resolve(Response.json({
      MediaContainer: {
        totalSize: 1,
        Metadata: [{ ratingKey: '1', viewedAt: 100, accountID: 'not-an-id' }],
      },
    }))) as typeof fetch;
  const malformedClient = new PlexClient(
    'http://plex:32400',
    'token',
    undefined,
    malformedFetch,
  );
  await assertRejects(
    () => malformedClient.libraryHistory('7').next(),
    Error,
    'history contained an invalid account id',
  );
});

Deno.test('history sync keeps its stable prefix when new plays arrive between pages', async () => {
  const mockFetch = ((_input: string | URL | Request, init?: RequestInit) => {
    const start = new Headers(init?.headers).get('X-Plex-Container-Start') ?? '0';
    const first = start === '0';
    return Promise.resolve(Response.json({
      MediaContainer: {
        totalSize: first ? 301 : 302,
        Metadata: first
          ? Array.from({ length: 300 }, (_, index) => ({
            ratingKey: String(index + 1),
            viewedAt: 100,
            accountID: 1,
          }))
          : [
            { ratingKey: '300', viewedAt: 100, accountID: 1 },
            { ratingKey: '301', viewedAt: 100, accountID: 1 },
          ],
      },
    }));
  }) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);
  const history = client.libraryHistory('7');

  assertEquals((await history.next()).value?.length, 300);
  assertEquals(
    (await history.next()).value?.map((entry: { ratingKey: string }) => entry.ratingKey),
    ['301'],
  );
});

Deno.test('history sync rejects a same-count delete and append that shifts an offset', async () => {
  const mockFetch = ((_input: string | URL | Request, init?: RequestInit) => {
    const start = new Headers(init?.headers).get('X-Plex-Container-Start') ?? '0';
    const first = start === '0';
    return Promise.resolve(Response.json({
      MediaContainer: {
        totalSize: 301,
        Metadata: first
          ? Array.from({ length: 300 }, (_, index) => ({
            ratingKey: String(index + 1),
            viewedAt: 100,
            accountID: 1,
          }))
          : [
            // Entry 1 disappeared and entry 302 was appended. Offset 299 now starts
            // at 301 instead of the expected overlap entry 300.
            { ratingKey: '301', viewedAt: 100, accountID: 1 },
            { ratingKey: '302', viewedAt: 101, accountID: 1 },
          ],
      },
    }));
  }) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);
  const history = client.libraryHistory('7');

  assertEquals((await history.next()).value?.length, 300);
  await assertRejects(() => history.next(), Error, 'history ordering changed during sync');
});

Deno.test('history sync rejects a count that shrinks between pages', async () => {
  const mockFetch = ((_input: string | URL | Request, init?: RequestInit) => {
    const start = new Headers(init?.headers).get('X-Plex-Container-Start') ?? '0';
    const first = start === '0';
    return Promise.resolve(Response.json({
      MediaContainer: {
        totalSize: first ? 301 : 300,
        Metadata: first
          ? Array.from({ length: 300 }, (_, index) => ({
            ratingKey: String(index + 1),
            viewedAt: 100,
            accountID: 1,
          }))
          : [],
      },
    }));
  }) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);
  const history = client.libraryHistory('7');

  assertEquals((await history.next()).value?.length, 300);
  await assertRejects(() => history.next(), Error, 'history count shrank during sync');
});

Deno.test('movie sync captures technical and stream metadata for version comparison', async () => {
  const mockFetch = (() =>
    Promise.resolve(Response.json({
      MediaContainer: {
        totalSize: 1,
        Metadata: [{
          ratingKey: '10',
          title: 'Example',
          type: 'movie',
          Media: [{
            id: 44,
            videoResolution: '4k',
            width: 3840,
            height: 2160,
            duration: 7_200_000,
            bitrate: 24_000,
            videoCodec: 'hevc',
            videoProfile: 'main 10',
            videoFrameRate: '23.976p',
            audioCodec: 'truehd',
            audioChannels: 8,
            container: 'mkv',
            Part: [{
              file: '/movies/Example.mkv',
              size: 123_000,
              Stream: [
                {
                  streamType: 1,
                  codec: 'hevc',
                  bitDepth: 10,
                  DOVIPresent: 1,
                  scanType: 'progressive',
                },
                {
                  streamType: 2,
                  codec: 'truehd',
                  languageCode: 'eng',
                  channels: 8,
                  channelLayout: '7.1',
                  title: 'Atmos',
                  default: 1,
                },
                { streamType: 3, codec: 'srt', languageCode: 'eng', forced: 1 },
              ],
            }],
          }],
        }],
      },
    }))) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  const page = await client.libraryItems('7', 1).next();
  assertEquals(page.value?.mediaVersions[0], {
    mediaId: 44,
    itemRatingKey: '10',
    videoResolution: '4k',
    width: 3840,
    height: 2160,
    duration: 7_200_000,
    videoProfile: 'main 10',
    videoBitDepth: 10,
    videoDynamicRange: 'Dolby Vision',
    videoFrameRate: '23.976p',
    videoScanType: 'progressive',
    audioCodec: 'truehd',
    audioChannels: 8,
    audioProfile: null,
    audioStreams: [{
      codec: 'truehd',
      language: 'eng',
      channels: 8,
      channelLayout: '7.1',
      title: 'Atmos',
      forced: false,
      default: true,
    }],
    subtitleStreams: [{
      codec: 'srt',
      language: 'eng',
      channels: null,
      channelLayout: null,
      title: null,
      forced: true,
      default: false,
    }],
    streamDetailsAvailable: true,
    bitrate: 24_000,
    videoCodec: 'hevc',
    container: 'mkv',
    fileSize: 123,
  });
});

Deno.test('movie sync keeps only file-backed Media and sizes existing Parts', async () => {
  const mockFetch = (() =>
    Promise.resolve(Response.json({
      MediaContainer: {
        totalSize: 1,
        Metadata: [{
          ratingKey: '10',
          title: 'Example',
          type: 'movie',
          Media: [
            {
              id: 11,
              Part: [
                { file: '/movies/live.mkv', size: 1_000 },
                { file: '/movies/missing-part.mkv', size: 2_000, exists: false },
              ],
            },
            { id: 12, Part: [{ size: 3_000 }] },
            { id: 13, Part: [{ file: '/movies/missing.mkv', size: 4_000, exists: false }] },
            {
              id: 14,
              Part: [{ file: '/movies/offline.mkv', size: 5_000, accessible: false }],
            },
          ],
        }],
      },
    }))) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  const page = await client.libraryItems('7', 1).next();
  assertEquals(
    page.value?.mediaVersions.map((version: { mediaId: number; fileSize: number | null }) => ({
      mediaId: version.mediaId,
      fileSize: version.fileSize,
    })),
    [
      { mediaId: 11, fileSize: 1 },
      { mediaId: 14, fileSize: 5 },
    ],
  );
  assertEquals(page.value?.items[0]?.fileSize, 6);
});

Deno.test('movie sync reconciles bulk duplicate candidates with exact metadata', async () => {
  const requests: string[] = [];
  const mockFetch = ((input: string | URL | Request) => {
    const url = new URL(String(input));
    requests.push(url.pathname);
    if (url.pathname === '/library/metadata/10') {
      return Promise.resolve(Response.json({
        MediaContainer: {
          Metadata: [{
            ratingKey: '10',
            title: 'Example',
            type: 'movie',
            librarySectionID: 7,
            Media: [{ id: 11, Part: [{ file: '/movies/live.mkv', size: 1_000 }] }],
          }],
        },
      }));
    }
    return Promise.resolve(Response.json({
      MediaContainer: {
        totalSize: 1,
        Metadata: [{
          ratingKey: '10',
          title: 'Example',
          type: 'movie',
          Media: [
            { id: 11, Part: [{ file: '/movies/live.mkv', size: 1_000 }] },
            { id: 12, Part: [{ file: '/movies/deleted.mkv', size: 2_000 }] },
          ],
        }],
      },
    }));
  }) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  const page = await client.libraryItems('7', 1).next();

  assertEquals(
    page.value?.mediaVersions.map((version: { mediaId: number }) => version.mediaId),
    [11],
  );
  assertEquals(page.value?.items[0]?.fileSize, 1);
  assertEquals(requests, ['/library/sections/7/all', '/library/metadata/10']);
});

Deno.test('movie sync retries exact metadata and retains a confirmed duplicate', async () => {
  let exactRequests = 0;
  const duplicate = {
    ratingKey: '10',
    title: 'Example',
    type: 'movie',
    librarySectionID: 7,
    Media: [
      { id: 11, Part: [{ file: '/movies/live.mkv', size: 1_000 }] },
      { id: 12, Part: [{ file: '/movies/live-4k.mkv', size: 2_000 }] },
    ],
  };
  const mockFetch = ((input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === '/library/metadata/10') {
      exactRequests++;
      if (exactRequests === 1) return Promise.resolve(new Response(null, { status: 503 }));
      return Promise.resolve(Response.json({ MediaContainer: { Metadata: [duplicate] } }));
    }
    return Promise.resolve(Response.json({
      MediaContainer: { totalSize: 1, Metadata: [duplicate] },
    }));
  }) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  const page = await client.libraryItems('7', 1).next();

  assertEquals(exactRequests, 2);
  assertEquals(
    page.value?.mediaVersions.map((version: { mediaId: number }) => version.mediaId),
    [11, 12],
  );
});

Deno.test('movie sync does not request exact metadata for a single-version item', async () => {
  const requests: string[] = [];
  const mockFetch = ((input: string | URL | Request) => {
    const url = new URL(String(input));
    requests.push(url.pathname);
    return Promise.resolve(Response.json({
      MediaContainer: {
        totalSize: 1,
        Metadata: [{
          ratingKey: '10',
          title: 'Example',
          type: 'movie',
          Media: [{ id: 11, Part: [{ file: '/movies/live.mkv', size: 1_000 }] }],
        }],
      },
    }));
  }) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  const page = await client.libraryItems('7', 1).next();

  assertEquals(
    page.value?.mediaVersions.map((version: { mediaId: number }) => version.mediaId),
    [11],
  );
  assertEquals(requests, ['/library/sections/7/all']);
});

Deno.test('episode duplicate qualification ignores pathless and missing Media', async () => {
  const metadata = [
    {
      ratingKey: 'episode-1',
      title: 'One real copy',
      type: 'episode',
      parentRatingKey: 'season-1',
      grandparentRatingKey: 'show-1',
      parentIndex: 1,
      index: 1,
      Media: [
        { id: 21, Part: [{ file: '/tv/show/e01.mkv', size: 1_000 }] },
        { id: 22, Part: [{ size: 2_000 }] },
      ],
    },
    {
      ratingKey: 'episode-2',
      title: 'Two real copies',
      type: 'episode',
      librarySectionID: 7,
      parentRatingKey: 'season-1',
      grandparentRatingKey: 'show-1',
      parentIndex: 1,
      index: 2,
      Media: [
        { id: 31, Part: [{ file: '/tv/show/e02.mkv', size: 3_000 }] },
        { id: 32, Part: [{ file: '/tv/show/e02-4k.mkv', size: 4_000 }] },
        { id: 33, Part: [{ file: '/tv/show/gone.mkv', size: 5_000, exists: 0 }] },
      ],
    },
  ];
  const mockFetch = ((input: string | URL | Request) => {
    const url = new URL(String(input));
    const responseMetadata = url.pathname === '/library/metadata/episode-2'
      ? [metadata[1]]
      : metadata;
    return Promise.resolve(Response.json({
      MediaContainer: {
        totalSize: 2,
        Metadata: responseMetadata,
      },
    }));
  }) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  const page = await client.libraryEpisodes('7').next();
  assertEquals(
    page.value?.episodeMediaVersions.map((version: { mediaId: number }) => version.mediaId),
    [31, 32],
  );
  assertEquals(
    page.value?.episodes.map((episode: { fileSize: number | null }) => episode.fileSize),
    [1, 7],
  );
});

Deno.test('episode sync preserves missing raw indexes for audit classification', async () => {
  const mockFetch = (() =>
    Promise.resolve(Response.json({
      MediaContainer: {
        totalSize: 1,
        Metadata: [{
          ratingKey: 'episode-no-index',
          title: 'Unknown number',
          type: 'episode',
          parentRatingKey: 'season-1',
          grandparentRatingKey: 'show-1',
          parentIndex: 1,
        }],
      },
    }))) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);
  const page = await client.libraryEpisodes('7').next();
  assertEquals(page.value?.episodes[0]?.episodeIndex, null);
});

Deno.test('episode sync removes a duplicate retained only by bulk metadata', async () => {
  const bulkEpisode = {
    ratingKey: 'episode-1',
    title: 'Pilot',
    type: 'episode',
    librarySectionID: 7,
    parentRatingKey: 'season-1',
    grandparentRatingKey: 'show-1',
    parentIndex: 1,
    index: 1,
    Media: [
      { id: 21, Part: [{ file: '/tv/show/e01.mkv', size: 1_000 }] },
      { id: 22, Part: [{ file: '/tv/show/e01-deleted.mkv', size: 2_000 }] },
    ],
  };
  const exactEpisode = {
    ...bulkEpisode,
    Media: [bulkEpisode.Media[0]],
  };
  const mockFetch = ((input: string | URL | Request) => {
    const url = new URL(String(input));
    return Promise.resolve(Response.json({
      MediaContainer: {
        totalSize: 1,
        Metadata: [url.pathname === '/library/metadata/episode-1' ? exactEpisode : bulkEpisode],
      },
    }));
  }) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  const page = await client.libraryEpisodes('7').next();

  assertEquals(page.value?.episodeMediaVersions, []);
  assertEquals(page.value?.episodes[0]?.fileSize, 1);
});

Deno.test('metadata identity captures immutable item, ancestry, and media fields', async () => {
  const mockFetch = (() =>
    Promise.resolve(Response.json({
      MediaContainer: {
        Metadata: [{
          ratingKey: 'episode-1',
          title: 'Pilot',
          type: 'episode',
          librarySectionID: 7,
          grandparentRatingKey: 'show-1',
          parentRatingKey: 'season-1',
          parentIndex: 1,
          index: 2,
          Guid: [{ id: 'tvdb://1234' }],
          Media: [
            {
              id: 44,
              videoResolution: '1080',
              height: 1080,
              bitrate: 8000,
              videoCodec: 'h264',
              container: 'mkv',
              Part: [{ file: '/tv/Show/Season 01/Pilot.mkv' }],
            },
            { id: 45, Part: [{ size: 10_000 }] },
          ],
        }],
      },
    }))) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  assertEquals(await client.metadataIdentity('episode-1'), {
    ratingKey: 'episode-1',
    title: 'Pilot',
    editionTitle: null,
    type: 'episode',
    librarySectionId: '7',
    tmdbId: null,
    tvdbId: 1234,
    parentRatingKey: 'season-1',
    grandparentRatingKey: 'show-1',
    seasonIndex: 1,
    index: 2,
    media: [{
      mediaId: 44,
      videoResolution: '1080',
      height: 1080,
      bitrate: 8000,
      videoCodec: 'h264',
      container: 'mkv',
      fileSize: null,
    }],
  });
});

Deno.test('metadata identity returns null only when Plex confirms absence', async () => {
  const mockFetch = (() => Promise.resolve(new Response(null, { status: 404 }))) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);
  assertEquals(await client.metadataIdentity('gone'), null);
});

Deno.test('media path preview preserves and deduplicates multi-version movie Part paths', async () => {
  const urls: string[] = [];
  const mockFetch = ((input: string | URL | Request) => {
    urls.push(String(input));
    return Promise.resolve(Response.json({
      MediaContainer: {
        Metadata: [{
          ratingKey: 'movie/key',
          title: 'Example',
          type: 'movie',
          Media: [
            {
              id: 1,
              Part: [{ file: 'C:\\Media\\Movie.mkv' }, { file: '\\\\nas\\Movies\\bonus.mkv' }],
            },
            { id: 2, Part: [{ file: '/movies/Movie-4K.mkv' }, { file: 'C:\\Media\\Movie.mkv' }] },
          ],
        }],
      },
    }));
  }) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  assertEquals(await client.mediaPathPreview('movie/key', 'movie'), {
    paths: ['C:\\Media\\Movie.mkv', '\\\\nas\\Movies\\bonus.mkv', '/movies/Movie-4K.mkv'],
    truncated: false,
  });
  assertEquals(urls, ['http://plex:32400/library/metadata/movie%2Fkey']);
});

Deno.test('media version path preview preserves Media id boundaries', async () => {
  const mockFetch = (() =>
    Promise.resolve(Response.json({
      MediaContainer: {
        Metadata: [{
          ratingKey: '10',
          title: 'Example',
          type: 'movie',
          Media: [
            { id: 11, Part: [{ file: '/movies/Example-1080p.mkv', size: 100_000 }] },
            {
              id: 12,
              Part: [
                { file: '/movies/Example-4k.mkv' },
                { file: '/movies/Example-4k.mkv' },
              ],
            },
            {
              id: 13,
              Part: [{ file: '/movies/Example-gone.mkv', size: 200_000, exists: false }],
            },
          ],
        }],
      },
    }))) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  assertEquals(await client.mediaVersionPathPreviews('10'), [
    {
      mediaId: 11,
      allMediaEntriesRepresented: true,
      paths: ['/movies/Example-1080p.mkv'],
      truncated: false,
      fileSize: 100_000,
      projectedFileSize: 100,
    },
    {
      mediaId: 12,
      allMediaEntriesRepresented: true,
      paths: ['/movies/Example-4k.mkv'],
      truncated: false,
      fileSize: null,
      projectedFileSize: null,
    },
    {
      mediaId: 13,
      allMediaEntriesRepresented: true,
      paths: [],
      truncated: false,
      fileSize: null,
      projectedFileSize: null,
    },
  ]);
});

Deno.test('media version path preview reports an omitted unidentified Media entry', async () => {
  const mockFetch = (() =>
    Promise.resolve(Response.json({
      MediaContainer: {
        Metadata: [{
          Media: [
            { id: 11, Part: [{ file: '/movies/identified.mkv', size: 100 }] },
            { Part: [{ file: '/movies/unidentified.mkv', size: 200 }] },
          ],
        }],
      },
    }))) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  const previews = await client.mediaVersionPathPreviews('10');
  assertEquals(previews.length, 1);
  assertEquals(previews[0]!.allMediaEntriesRepresented, false);
});

Deno.test('season deletion evidence binds every episode and file to one season', async () => {
  const mockFetch = (() =>
    Promise.resolve(Response.json({
      MediaContainer: {
        totalSize: 2,
        Metadata: [
          {
            ratingKey: 'episode-1',
            title: 'One',
            type: 'episode',
            grandparentRatingKey: 'show-1',
            parentRatingKey: 'season-1',
            parentIndex: 1,
            index: 1,
            Media: [{ id: 11, Part: [{ file: '/tv/Show/S01E01.mkv', size: 1000 }] }],
          },
          {
            ratingKey: 'episode-2',
            title: 'Two',
            type: 'episode',
            grandparentRatingKey: 'show-1',
            parentRatingKey: 'season-1',
            parentIndex: 1,
            index: 2,
            Media: [{ id: 12, Part: [{ file: '/tv/Show/S01E02.mkv', size: 2000 }] }],
          },
        ],
      },
    }))) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  assertEquals(await client.seasonDeletionEpisodes('season-1'), [
    {
      ratingKey: 'episode-1',
      title: 'One',
      showRatingKey: 'show-1',
      seasonRatingKey: 'season-1',
      seasonIndex: 1,
      episodeIndex: 1,
      media: [{ mediaId: 11, paths: [{ path: '/tv/Show/S01E01.mkv', byteSize: 1000 }] }],
    },
    {
      ratingKey: 'episode-2',
      title: 'Two',
      showRatingKey: 'show-1',
      seasonRatingKey: 'season-1',
      seasonIndex: 1,
      episodeIndex: 2,
      media: [{ mediaId: 12, paths: [{ path: '/tv/Show/S01E02.mkv', byteSize: 2000 }] }],
    },
  ]);
});

Deno.test('season deletion evidence rejects an episode outside the requested season', async () => {
  const mockFetch = (() =>
    Promise.resolve(Response.json({
      MediaContainer: {
        totalSize: 1,
        Metadata: [{
          ratingKey: 'episode-1',
          title: 'One',
          type: 'episode',
          grandparentRatingKey: 'show-1',
          parentRatingKey: 'season-2',
          parentIndex: 2,
          index: 1,
          Media: [{ id: 11, Part: [{ file: '/tv/Show/S02E01.mkv', size: 1000 }] }],
        }],
      },
    }))) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  await assertRejects(
    () => client.seasonDeletionEpisodes('season-1'),
    Error,
    'conflicting season episode ancestry',
  );
});

Deno.test('season membership survives missing Part evidence for durable reconciliation', async () => {
  const mockFetch = (() =>
    Promise.resolve(Response.json({
      MediaContainer: {
        totalSize: 1,
        Metadata: [{
          ratingKey: 'episode-1',
          title: 'One',
          type: 'episode',
          grandparentRatingKey: 'show-1',
          parentRatingKey: 'season-1',
          parentIndex: 1,
          index: 1,
          Media: [{ id: 11, Part: [{ file: '/tv/Show/S01E01.mkv', size: 1000, exists: false }] }],
        }],
      },
    }))) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  assertEquals(await client.seasonEpisodeMembership('season-1'), [{
    ratingKey: 'episode-1',
    title: 'One',
    showRatingKey: 'show-1',
    seasonRatingKey: 'season-1',
    seasonIndex: 1,
    episodeIndex: 1,
    media: [],
  }]);
  await assertRejects(
    () => client.seasonDeletionEpisodes('season-1'),
    Error,
    'no exact file evidence',
  );
});

Deno.test('exact media path validation rejects a Part Plex marks missing', async () => {
  const mockFetch = (() =>
    Promise.resolve(Response.json({
      MediaContainer: {
        Metadata: [{
          ratingKey: '10',
          title: 'Example',
          type: 'movie',
          librarySectionID: '7',
          Media: [{
            id: 11,
            Part: [{ file: '/movies/Example-gone.mkv', size: 100_000, exists: false }],
          }],
        }],
      },
    }))) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  await assertRejects(
    () => client.exactLibraryMediaPath('7', '10', 11),
    Error,
    'does not have one exact existing Plex Part path',
  );
});

Deno.test('mediaVersionTechnicalDetails keys full per-item Stream detail by Media id', async () => {
  let requestedUrl = '';
  const mockFetch = ((input: string | URL | Request) => {
    requestedUrl = String(input);
    return Promise.resolve(Response.json({
      MediaContainer: {
        Metadata: [{
          ratingKey: '10',
          title: 'Example',
          type: 'movie',
          Media: [
            {
              id: 11,
              audioCodec: 'aac',
              audioChannels: 2,
              Part: [{
                file: '/movies/Example-aac.mkv',
                Stream: [{
                  streamType: 2,
                  codec: 'aac',
                  channels: 2,
                  audioChannelLayout: 'stereo',
                }],
              }],
            },
            { id: 12, audioCodec: 'truehd', audioChannels: 8, Part: [{}] },
            {
              id: 13,
              audioCodec: 'aac',
              audioChannels: 2,
              Part: [
                { file: '/movies/Example-part-1.mkv' },
                { file: '/movies/Example-part-2.mkv' },
              ],
            },
            { id: 14, Part: [{ file: '/movies/Example-gone.mkv', exists: false }] },
          ],
        }],
      },
    }));
  }) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  const details = await client.mediaVersionTechnicalDetails('10');
  assertEquals(
    new URL(requestedUrl).searchParams.get('includeOptionalElements'),
    'Stream',
  );
  assertEquals(details.get(11)?.streamDetailsAvailable, true);
  assertEquals(details.get(11)?.filePath, '/movies/Example-aac.mkv');
  assertEquals(details.get(11)?.audioStreams, [{
    codec: 'aac',
    language: null,
    channels: 2,
    channelLayout: 'stereo',
    title: null,
    forced: false,
    default: false,
  }]);
  // Media 12's Part has no Stream array at all — distinct from "Stream present but
  // empty" — so audio equivalence still can't be verified from this response for it.
  assertEquals(details.has(12), false);
  assertEquals(details.has(14), false);
  assertEquals(details.get(13)?.streamDetailsAvailable, false);
  assertEquals(details.get(13)?.filePath, null);
});

Deno.test('show media path preview pages through live allLeaves metadata', async () => {
  const starts: string[] = [];
  const mockFetch = ((_input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const start = headers.get('X-Plex-Container-Start') ?? '0';
    starts.push(start);
    const second = start === '1';
    return Promise.resolve(Response.json({
      MediaContainer: {
        totalSize: 2,
        Metadata: [{
          ratingKey: second ? 'episode-2' : 'episode-1',
          title: 'Episode',
          type: 'episode',
          Media: [{ Part: [{ file: second ? '/tv/show/e02.mkv' : '/tv/show/e01.mkv' }] }],
        }],
      },
    }));
  }) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  assertEquals(await client.mediaPathPreview('show-1', 'show'), {
    paths: ['/tv/show/e01.mkv', '/tv/show/e02.mkv'],
    truncated: false,
  });
  assertEquals(starts, ['0', '1']);
});

Deno.test('selected show access evidence uses current episode media and stays within the path cap', async () => {
  const mockFetch = (() =>
    Promise.resolve(Response.json({
      MediaContainer: {
        totalSize: 1,
        Metadata: [{
          ratingKey: 'episode-current',
          type: 'episode',
          Media: [
            { id: 71, Part: [{ file: '/tv/current.mkv', size: 123456 }] },
            { id: 72, Part: [{ file: '/tv/other.mkv', size: 654321 }] },
          ],
        }],
      },
    }))) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);
  assertEquals(await client.mediaPathPreview('show-current', 'show', 1, undefined, true), {
    paths: ['/tv/current.mkv'],
    truncated: true,
    fileSizes: { '/tv/current.mkv': 123456 },
    pathAccessSample: {
      ratingKey: 'episode-current',
      mediaId: 71,
      path: '/tv/current.mkv',
      size: 123456,
    },
  });
});

Deno.test(
  'show duplicate check pages live leaves and stops at the first duplicate episode',
  async () => {
    const starts: string[] = [];
    const mockFetch = ((_input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const start = headers.get('X-Plex-Container-Start') ?? '0';
      starts.push(start);
      const duplicate = start === '1';
      return Promise.resolve(Response.json({
        MediaContainer: {
          totalSize: 3,
          Metadata: [{
            ratingKey: duplicate ? 'episode-2' : 'episode-1',
            title: 'Episode',
            type: 'episode',
            Media: duplicate
              ? [
                { id: 21, Part: [{ file: '/tv/show/e02-1080p.mkv' }] },
                { id: 22, Part: [{ file: '/tv/show/e02-4k.mkv' }] },
                {},
              ]
              : [
                { id: 11, Part: [{ file: '/tv/show/e01.mkv' }] },
                { id: 12, Part: [{ size: 100 }] },
              ],
          }],
        },
      }));
    }) as typeof fetch;
    const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

    assertEquals(await client.showHasMultiVersionEpisodes('show-1'), true);
    assertEquals(starts, ['0', '1']);
  },
);

Deno.test('media path preview caps large leaf collections and reports truncation', async () => {
  const mockFetch = (() =>
    Promise.resolve(Response.json({
      MediaContainer: {
        totalSize: 3,
        Metadata: [{
          ratingKey: 'track',
          title: 'Track',
          type: 'track',
          Media: [{
            Part: [{ file: '/music/1.flac' }, { file: '/music/2.flac' }, { file: '/music/3.flac' }],
          }],
        }],
      },
    }))) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  assertEquals(await client.mediaPathPreview('artist-1', 'artist', 2), {
    paths: ['/music/1.flac', '/music/2.flac'],
    truncated: true,
  });
});

Deno.test('media path preview bounds leaf scans when Plex omits every Part path', async () => {
  let requests = 0;
  const mockFetch = (() => {
    requests++;
    return Promise.resolve(Response.json({
      MediaContainer: {
        totalSize: 1_000_000,
        Metadata: Array.from({ length: 300 }, (_, index) => ({
          ratingKey: String(index),
          title: 'Episode',
          type: 'episode',
          Media: [{ Part: [{ size: 100 }] }],
        })),
      },
    }));
  }) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);

  assertEquals(await client.mediaPathPreview('show-1', 'show', 10), {
    paths: [],
    truncated: true,
  });
  assertEquals(requests, 1);
});

Deno.test('media path preview forwards caller cancellation without retrying', async () => {
  let requests = 0;
  const mockFetch = ((_input: string | URL | Request, init?: RequestInit) => {
    requests++;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    });
  }) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);
  const controller = new AbortController();
  const preview = client.mediaPathPreview('movie-1', 'movie', 10, controller.signal);

  controller.abort(new DOMException('preview cancelled', 'AbortError'));

  await assertRejects(() => preview, DOMException, 'preview cancelled');
  assertEquals(requests, 1);
});

Deno.test('media path preview cancellation interrupts retry backoff', async () => {
  let requests = 0;
  let firstRequest!: () => void;
  const requested = new Promise<void>((resolve) => firstRequest = resolve);
  const mockFetch = (() => {
    requests++;
    firstRequest();
    return Promise.reject(new TypeError('connection reset'));
  }) as typeof fetch;
  const client = new PlexClient('http://plex:32400', 'token', undefined, mockFetch);
  const controller = new AbortController();
  const startedAt = performance.now();
  const preview = client.mediaPathPreview('movie-1', 'movie', 10, controller.signal);

  await requested;
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort(new DOMException('preview cancelled in backoff', 'AbortError'));

  await assertRejects(() => preview, DOMException, 'preview cancelled in backoff');
  assertEquals(requests, 1);
  // The first retry delay is at least one second. Cancellation should settle without
  // waiting for that timer, while leaving generous headroom for a busy test runner.
  assertEquals(performance.now() - startedAt < 500, true);
});

Deno.test('version path discovery preserves complete live episode coordinates and exact paths', async () => {
  const base = {
    ratingKey: 'episode',
    type: 'episode',
    title: 'Episode',
    grandparentRatingKey: 'show',
    librarySectionID: 7,
    parentIndex: 0,
    index: 1,
    Media: [{ id: 10, Part: [{ file: '/TV/Exact Name.mkv', size: 100 }] }],
  };
  for (
    const patch of [{}, { parentIndex: undefined }, { index: 0 }, { librarySectionID: undefined }, {
      type: 'movie',
    }]
  ) {
    const raw = { ...base, ...patch };
    const client = new PlexClient(
      'http://fixture.invalid',
      'fixture-token',
      undefined,
      (() =>
        Promise.resolve(
          Response.json({ MediaContainer: { totalSize: 1, Metadata: [raw] } }),
        )) as typeof fetch,
    );
    const preview = await client.mediaPathPreview('show', 'show', 10, undefined, true, true);
    assertEquals(preview.versionFiles![0], {
      ratingKey: 'episode',
      mediaId: 10,
      path: '/TV/Exact Name.mkv',
      size: 100,
      ...(Object.keys(patch).length === 0
        ? {
          episodeIdentity: {
            showRatingKey: 'show',
            librarySectionId: '7',
            seasonIndex: 0,
            episodeIndex: 1,
          },
        }
        : {}),
    });
  }
});

Deno.test('movie inventory rejects truncated pages and changed totals', async () => {
  const row = (id: number) => ({ ratingKey: String(id), title: 'Movie', type: 'movie' });
  for (const mode of ['short-first', 'changed-total', 'short-next']) {
    const fetcher = ((_input: RequestInfo | URL, init?: RequestInit) => {
      const start = Number(new Headers(init?.headers).get('X-Plex-Container-Start'));
      return Promise.resolve(Response.json({
        MediaContainer: {
          totalSize: mode === 'short-first' ? 2 : start && mode === 'changed-total' ? 302 : 301,
          Metadata: mode === 'short-first'
            ? [row(1)]
            : start
            ? mode === 'short-next' ? [] : [row(301)]
            : Array.from({ length: 300 }, (_, i) => row(i + 1)),
        },
      }));
    }) as typeof fetch;
    const client = new PlexClient('http://fixture.invalid', 'fixture', undefined, fetcher);
    await assertRejects(async () => {
      for await (const _page of client.libraryItems('1')) { /* Drain coverage. */ }
    });
  }
});
Deno.test('movie inventory rejects over-budget response pages', async () => {
  const client = new PlexClient(
    'http://fixture.invalid',
    'fixture',
    undefined,
    (() => Promise.resolve(new Response(' '.repeat(8 * 1024 * 1024 + 1)))) as typeof fetch,
  );
  await assertRejects(async () => {
    for await (const _page of client.libraryItems('1')) { /* Drain coverage. */ }
  });
});

Deno.test('Plex editions are preserved without guessing from titles or media filenames', async () => {
  for (const type of ['show', 'movie']) {
    const metadata = [
      { ratingKey: 'bw', title: 'Example', type, editionTitle: 'Black and White' },
      { ratingKey: 'color', title: 'Example', type, editionTitle: 'Color' },
      { ratingKey: 'unknown', title: 'Example.BW', type },
    ];
    const mockFetch = (() =>
      Promise.resolve(Response.json({
        MediaContainer: { totalSize: metadata.length, Metadata: metadata },
      }))) as typeof fetch;
    const client = new PlexClient('http://fixture.invalid', 'token', undefined, mockFetch);
    const page = await client.libraryItems('1', type === 'show' ? 2 : 1).next();
    if (page.done) throw new Error('Expected a library page');
    assertEquals(page.value.items.map((item) => [item.ratingKey, item.title, item.editionTitle]), [
      ['bw', 'Example', 'Black and White'],
      ['color', 'Example', 'Color'],
      ['unknown', 'Example.BW', null],
    ]);
    const liveClient = new PlexClient(
      'http://fixture.invalid',
      'token',
      undefined,
      (() =>
        Promise.resolve(
          Response.json({ MediaContainer: { Metadata: [metadata[0]] } }),
        )) as typeof fetch,
    );
    assertEquals((await liveClient.metadataIdentity('bw'))?.editionTitle, 'Black and White');
  }
});
