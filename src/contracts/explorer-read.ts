import { AsyncLocalStorage } from 'node:async_hooks';
import { readBoundedJson } from '../utils/bounded-json';
import { assetBoundary } from '../indexer/ranked-page';
import { BalanceSnapshotError, NetworkError, ValidationError } from '../utils/errors';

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

// An RPC shared with another tool owns its deadline. Stop waiting for it on
// this request without aborting the RPC or leaving handlers on the signal.
export function waitForExplorerRead<T>(read: Promise<T>): Promise<T> {
  const caller = requestSignal.getStore();
  if (!caller) return read;
  let cancel!: () => void;
  const canceled = new Promise<never>((_, reject) => {
    cancel = () => reject(new NetworkError('Explorer request canceled'));
    if (caller.aborted) cancel();
    else caller.addEventListener('abort', cancel, { once: true });
  });
  return Promise.race([read, canceled]).finally(() => caller.removeEventListener('abort', cancel));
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

// Compare the effective Fura window, while sending the first caller's URL
// unchanged. Never normalize account/cursor case or invent a cursor offset.
function flightUrl(label: string, url: string): string {
  if (label !== 'N3 indexer') return url;
  // The guard has already validated this hash and standardized the filter.
  // A missing standard must stay distinct on dual-standard contracts.
  if (/\/tokens\/0x[\da-fA-F]{40}(?:\?|$)/.test(url)) {
    const token = new URL(url);
    token.pathname = token.pathname.replace(/0x[\da-fA-F]{40}$/, hash => hash.toLowerCase());
    return token.href;
  }
  if (!url.includes('view=')) return url;
  const target = new URL(url);
  const params = target.searchParams;
  // Fura filters USD with ILIKE. A user-typed directory query and the
  // USD analysis can share that exact page without rewriting the request.
  // Do not assume a locale or case-folding policy for other search terms.
  if (params.get('view') === 'directory-v1' && target.pathname.endsWith('/tokens')
      && /^usd$/i.test(params.get('search') ?? '')) {
    params.set('search', 'USD');
    return target.href;
  }
  const holders = params.get('view') === 'ranks-v1' && /\/tokens\/0x[\da-fA-F]{40}\/holders$/.test(target.pathname);
  const assets = params.get('view') === 'assets-v1' && /\/accounts\/[^/]+\/balances$/.test(target.pathname);
  const history = params.get('view') === 'history-v1' && /\/accounts\/[^/]+\/transactions$/.test(target.pathname);
  const transfers = params.get('view') === 'events-v1' && /\/accounts\/[^/]+\/transfers$/.test(target.pathname);
  if (!holders && !assets && !history && !transfers) return url;
  if (holders) target.pathname = target.pathname.replace(/0x[\da-fA-F]{40}(?=\/holders$)/, hash => hash.toLowerCase());
  if (!params.has('limit')) params.set('limit', '20');
  if (!params.has('cursor') && !params.has('offset')) params.set('offset', '0');
  params.sort();
  return target.href;
}

// Node 22 exposes the original numeric token. A rounded fraction can look
// like a safe integer, and an overflowing exponent would serialize as null.
// Return a string when ordinary MCP JSON serialization would change the token.
function eventNumber(_key: string, value: unknown, context?: { source?: string }): unknown {
  if (typeof value !== 'number') return value;
  const source = context?.source;
  if (!source) throw new Error('Missing event number source');
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) return source;
  return String(value) === source ? value : source;
}

// A pre-snapshot Fura ignores snapshot=1 on the first page but rejects a
// revision-prefixed continuation after a source switch. Only recognize its
// exact, bounded JSON error for a locally verified account cursor. Other 400s
// retain normal transport handling. Never retry without the revision.
async function legacyCursorRejected(target: URL, response: Response, signal: AbortSignal): Promise<boolean> {
  const scope = /\/(mainnet|testnet)\/accounts\/([^/]+)\/balances$/.exec(target.pathname);
  const params = target.searchParams;
  if (!scope || params.get('view') !== 'assets-v1' || params.has('offset') ||
      params.getAll('cursor').length !== 1 ||
      response.headers?.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return false;
  try {
    if (!assetBoundary(scope[1], scope[2], params.get('cursor')).revision) return false;
    const payload = await readBoundedJson<{ error?: unknown }>(response, 256, 'N3 indexer', signal);
    return payload?.error === 'invalid asset cursor' && Object.keys(payload).length === 1;
  } catch {
    return false;
  }
}

async function load(
  url: string, label: string, signal: AbortSignal, fetchImpl: typeof fetch,
): Promise<unknown> {
  try {
    const response = await fetchImpl(url, {
      method: 'GET', headers: { Accept: 'application/json' }, redirect: 'error', signal,
    });
    if (response.status === 404 || !response.ok || signal.aborted) {
      const target = label === 'N3 indexer' && [400, 409, 422].includes(response.status) ? new URL(url) : null;
      const guarded = target && /\/accounts\/[^/]+\/balances$/.test(target.pathname)
        && target.searchParams.get('snapshot') === '1';
      const restart = !signal.aborted && guarded && response.status === 400 &&
        await legacyCursorRejected(target, response, signal);
      void response.body?.cancel?.().catch(() => undefined);
      if (signal.aborted) throw signal.reason;
      if (response.status === 404) return null;
      if (guarded && (response.status === 409 || response.status === 422 || restart)) {
        if (response.status === 422) {
          throw new BalanceSnapshotError('balance_snapshot_unavailable',
            'Balance snapshot unavailable on this replica. Restart from the first page on a primary indexer.');
        }
        throw new BalanceSnapshotError('balance_snapshot_changed',
          'Balance snapshot changed. Discard previous pages and restart from the first page.');
      }
      throw new NetworkError(`${label} responded ${response.status}`);
    }
    const events = label === 'N3 indexer' && url.includes('/events')
      && /\/contracts\/[^/]+\/events$/.test(new URL(url).pathname);
    const body = await readBoundedJson(response, MAX_BYTES, label, signal, events ? eventNumber : undefined);
    // Only the HTTP 404 branch above can establish a missing indexed transaction.
    if (body === null && label === 'N3 indexer' && /\/transactions\/0x[0-9a-f]{64}$/.test(new URL(url).pathname)) {
      throw new NetworkError('Missing N3 indexed transaction response');
    }
    return body;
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
  const key = JSON.stringify([label, network, flightUrl(label, url)]);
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
