import { AsyncLocalStorage } from 'node:async_hooks';
import { readBoundedJson } from '../utils/bounded-json';
import { NetworkError, ValidationError } from '../utils/errors';

// Only unauthenticated public GETs enter this pool. Tool admission, rate
// limiting, URL construction and network selection remain per invocation.
const MAX_PENDING = 128;
const MAX_WAITERS = 64;
const MAX_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 12000;
const requestSignal = new AsyncLocalStorage<AbortSignal>();

export function withExplorerSignal<T>(signal: AbortSignal | undefined, run: () => T): T {
  if (!signal) return run();
  const parent = requestSignal.getStore();
  return requestSignal.run(parent ? AbortSignal.any([parent, signal]) : signal, run);
}

// A canceled tool must not initiate a secondary RPC after an index read fails.
export function checkExplorerCancellation(): void {
  requestSignal.getStore()?.throwIfAborted();
}

interface Pending {
  controller: AbortController;
  readers: number;
  subscribers: number;
  result: Promise<unknown>;
  settled: boolean;
  detach(): void;
}

const flights = new WeakMap<typeof fetch, Map<string, Pending>>();

// Node 22 exposes the token before binary64 rounding. Event arguments can
// exceed the JS integer range, so carry them through MCP as decimal strings.
function eventNumber(_key: string, value: unknown, context?: { source?: string }): unknown {
  if (typeof value !== 'number' || Number.isSafeInteger(value)) return value;
  const source = context?.source;
  if (!source) throw new Error('Missing event number source');
  return /^-?\d+$/.test(source) ? source : value;
}

async function load(
  url: string, label: string, signal: AbortSignal, fetchImpl: typeof fetch,
): Promise<unknown> {
  try {
    const response = await fetchImpl(url, {
      method: 'GET', headers: { Accept: 'application/json' }, redirect: 'error', signal,
    });
    if (!response.ok || signal.aborted) {
      void response.body?.cancel?.().catch(() => undefined);
      if (signal.aborted) throw signal.reason;
      if (response.status === 404) return null;
      throw new NetworkError(`${label} responded ${response.status}`);
    }
    const events = label === 'N3 indexer' && url.includes('/events')
      && /\/contracts\/[^/]+\/events$/.test(new URL(url).pathname);
    return await readBoundedJson(response, MAX_BYTES, label, signal, events ? eventNumber : undefined);
  } catch (error) {
    if (error instanceof NetworkError || error instanceof ValidationError) throw error;
    if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw new NetworkError(`${label} request timed out`);
    }
    throw new NetworkError(error instanceof Error ? error.message : `${label} request failed`);
  }
}

function begin(
  pool: Map<string, Pending>, key: string, url: string, label: string, fetchImpl: typeof fetch,
): Pending {
  const controller = new AbortController();
  let expire!: (error: Error) => void;
  const deadline = new Promise<never>((_, reject) => { expire = reject; });
  const timeout = setTimeout(() => {
    controller.abort();
    expire(new NetworkError(`${label} request timed out`));
  }, TIMEOUT_MS);
  timeout.unref?.();
  const entry: Pending = {
    controller,
    readers: 0,
    subscribers: 0,
    settled: false,
    detach() {
      if (pool.get(key) === entry) pool.delete(key);
      clearTimeout(timeout);
    },
    result: Promise.race([load(url, label, controller.signal, fetchImpl), deadline]).finally(() => {
      entry.settled = true;
      entry.detach();
    }),
  };
  if (pool.size < MAX_PENDING && !pool.has(key)) pool.set(key, entry);
  return entry;
}

// Keep independent cancellation and object ownership even when a response is
// shared. An abandoned request must not remove its successor when it settles.
export async function readExplorer<T>(
  label: string, network: string, url: string, fetchImpl: typeof fetch, signal?: AbortSignal,
): Promise<T | null> {
  const scope = requestSignal.getStore();
  const caller = scope && signal ? AbortSignal.any([scope, signal]) : scope ?? signal;
  const canceled = () => new NetworkError(`${label} request canceled`);
  if (caller?.aborted) throw canceled();
  let pool = flights.get(fetchImpl);
  if (!pool) {
    pool = new Map();
    flights.set(fetchImpl, pool);
  }
  const key = JSON.stringify([label, network, url]);
  const prior = pool.get(key);
  const entry = prior && prior.subscribers < MAX_WAITERS ? prior : begin(pool, key, url, label, fetchImpl);
  entry.readers++;
  entry.subscribers++;
  return new Promise<T | null>((resolve, reject) => {
    let done = false;
    function release() {
      if (done) return false;
      done = true;
      caller?.removeEventListener('abort', abort);
      if (--entry.readers === 0 && !entry.settled) {
        entry.detach();
        entry.controller.abort();
      }
      return true;
    }
    function abort() {
      if (release()) reject(canceled());
    }
    caller?.addEventListener('abort', abort, { once: true });
    entry.result.then((value) => {
      if (!release()) return;
      // Promise handlers run before the resolved values reach user code.
      try { resolve((entry.readers ? structuredClone(value) : value) as T | null); }
      catch (error) { reject(error); }
    }, (error) => { if (release()) reject(error); });
    if (caller?.aborted) abort();
  });
}
