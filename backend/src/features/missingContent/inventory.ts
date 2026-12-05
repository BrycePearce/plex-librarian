import { queuePages } from './queuePages.ts';
import { objectArray } from './stream.ts';
import { type MovieEvidence, movieEvidence } from './model.ts';
import { normalizeArrUrl } from '../../integrations/arr/client.ts';

/** One movie GET per instance, consumed one record at a time. No detail fan-out. */
export async function readInventory(
  url: string,
  apiKey: string,
  signal: AbortSignal,
  onMovie: (movie: MovieEvidence | null, id: number) => Promise<void>,
  onQueue: (id: number, movieId: number) => void,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const seen = new Set<number>();
  for await (const page of queuePages(url, apiKey, 'radarr', signal, fetchImpl)) {
    for (const r of page) {
      if (
        typeof r.id !== 'number' || !Number.isSafeInteger(r.id) || seen.has(r.id) ||
        typeof r.movieId !== 'number' || !Number.isSafeInteger(r.movieId) || r.movieId <= 0
      ) {
        throw Error('Incomplete queue ownership');
      }
      seen.add(r.id);
      onQueue(r.id, r.movieId);
    }
  }
  return readMovies(url, apiKey, signal, onMovie, fetchImpl);
}
export async function readMovies(
  url: string,
  apiKey: string,
  signal: AbortSignal,
  onMovie: (movie: MovieEvidence | null, id: number, raw: Record<string, unknown>) => Promise<void>,
  fetchImpl: typeof fetch,
) {
  const base = normalizeArrUrl(url);
  const get = async (path: string) => {
    const response = await fetchImpl(`${base}/api/v3${path}`, {
      redirect: 'error',
      headers: { Accept: 'application/json', 'X-Api-Key': apiKey },
      signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error('Radarr inventory read failed');
    }
    return response;
  };
  const response = await get('/movie');
  let records = 0;
  for await (const raw of objectArray(response.body!)) {
    signal.throwIfAborted();
    if (++records > 1_000_000) throw new Error('Radarr inventory exceeds record budget');
    const movie = movieEvidence(raw);
    await onMovie(movie, raw.id as number, raw);
  }
}
