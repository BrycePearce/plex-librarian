import { normalizeArrUrl } from '../../integrations/arr/client.ts';
export async function* queuePages(
  url: string,
  key: string,
  type: 'radarr' | 'sonarr',
  deadline: AbortSignal,
  fetcher: typeof fetch,
) {
  let expected: number | undefined;
  for (let page = 1;; page++) {
    const include = type === 'sonarr' ? 'includeUnknownSeriesItems' : 'includeUnknownMovieItems';
    const response = await fetcher(
      `${
        normalizeArrUrl(url)
      }/api/v3/queue?page=${page}&pageSize=200&sortKey=title&sortDirection=ascending&${include}=true`,
      { headers: { 'X-Api-Key': key }, redirect: 'error', signal: deadline },
    );
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw Error('Queue unavailable');
    }
    const reader = response.body.getReader();
    let bytes = 0, body = '';
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
        if (bytes > 2097152) throw Error('Queue page exceeds budget');
        body += decoder.decode(value, { stream: true });
      }
      body += decoder.decode();
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    const { records, totalRecords, page: reportedPage, pageSize } = JSON.parse(body);
    expected ??= totalRecords;
    if (
      reportedPage !== undefined && reportedPage !== page ||
      pageSize !== undefined && pageSize !== 200 || !Number.isSafeInteger(totalRecords) ||
      totalRecords < 0 || totalRecords > 20000 ||
      totalRecords !== expected || !Array.isArray(records) ||
      records.length !== Math.min(200, totalRecords - (page - 1) * 200)
    ) throw Error('Incomplete queue');
    yield records as Record<string, unknown>[];
    if (page * 200 >= totalRecords) break;
  }
}
