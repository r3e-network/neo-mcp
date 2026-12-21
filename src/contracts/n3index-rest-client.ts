// Neo N3 analytical indexer REST transport.
//
// The DEPLOYED n3index indexer (api.n3index.dev) is a REST API — NOT a neo3fura
// JSON-RPC gateway. It exposes per-network resources at
//   GET `${base}/${network}/${path}`   (network is "mainnet" | "testnet")
// returning `{ data, meta }` envelopes. This client is the N3 analogue of the
// working Neo X Blockscout transport (`src/contracts/blockscout-client.ts`) and
// mirrors it exactly: outcomes are distinguished the same way the Blockscout
// client distinguishes them:
//   - 404                     -> resolve null (render an empty / not-found state)
//   - 5xx / network / timeout -> throw NetworkError (an outage, not emptiness)
//   - ok                      -> the parsed JSON body
//
// Read-only: this client never mutates chain state. It only ever issues GETs
// against a base URL from config (never a model-authored host), blocks redirects,
// and caps the response body at 4 MiB.

import { NeoNetwork } from '../services/neo-service';
import { readExplorer } from './explorer-read';
import { NetworkError, ValidationError } from '../utils/errors';
import { assertIndexerAvailable } from '../utils/indexer-availability';
import { config } from '../config';

type FetchLike = typeof fetch;

/**
 * Assert the requested indexer network is one of the supported N3 networks.
 * `network` becomes a path segment (`${base}/${network}/...`), so validating it
 * against the fixed enum values is a defense-in-depth guarantee that no arbitrary
 * segment can be injected — the enum values are plain lowercase words.
 * @throws {ValidationError} on an unrecognized network id.
 */
function assertN3IndexNetwork(network: NeoNetwork): NeoNetwork {
  if (network !== NeoNetwork.MAINNET && network !== NeoNetwork.TESTNET) {
    throw new ValidationError(
      `Unsupported N3 indexer network: ${String(network)}. Must be one of: mainnet, testnet`,
    );
  }
  return network;
}

function resolveBaseUrl(): string {
  const base = String(config.n3index.baseUrl || '').replace(/\/+$/, '');
  const parsed = new URL(base);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new ValidationError('N3 indexer base URL must be an HTTP/HTTPS URL without embedded credentials');
  }
  return base;
}

function buildUrl(network: NeoNetwork, path: string, params: Record<string, unknown>): string {
  const base = resolveBaseUrl();
  const cleanPath = String(path || '').replace(/^\/+/, '');
  const url = new URL(`${base}/${network}/${cleanPath}`);
  for (const [key, value] of Object.entries(params || {})) {
    if (value === undefined || value === null || value === '') continue;
    url.searchParams.set(key, String(value));
  }
  return url.toString();
}

function isIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

type TransferPosition = { time: number; tx: string; execution: number; notification: number };

// Match Fura's transferRESTOrder for one network, including ties in a block.
function follows(previous: TransferPosition, next: TransferPosition): boolean {
  if (previous.time !== next.time) return previous.time > next.time;
  if (previous.tx !== next.tx) return previous.tx > next.tx;
  if (previous.execution !== next.execution) return previous.execution < next.execution;
  return previous.notification < next.notification;
}

function validTransferPage(rows: Record<string, unknown>[], network: NeoNetwork, hash: string): boolean {
  const seen = new Set<string>();
  let previous: TransferPosition | undefined;
  for (const row of rows) {
    if (row?.network !== network || row.contract_hash !== hash || typeof row.txid !== 'string'
        || !/^0x[a-f0-9]{64}$/i.test(row.txid)
        || typeof row.amount_raw !== 'string' || !/^\d+$/.test(row.amount_raw)
        || !isIndex(row.block_index) || !isIndex(row.timestamp_ms)
        || !isIndex(row.execution_index) || !isIndex(row.notification_index)) return false;
    const position = {
      time: row.timestamp_ms, tx: row.txid.toLowerCase(),
      execution: row.execution_index, notification: row.notification_index,
    };
    // An event cannot be counted twice even if its reported time changes.
    const key = [position.tx, position.execution, position.notification].join(':');
    if (seen.has(key) || (previous && !follows(previous, position))) return false;
    seen.add(key);
    previous = position;
  }
  return true;
}

// Fura exposes offsets only. Read the last event again and allow a small
// number of new events at the tip without making a second upstream request.
const MAX_SHIFT = 8;
const MAX_OFFSET = 10_000;

function transferKey(row: Record<string, unknown>): string {
  return [row.block_index, row.timestamp_ms, String(row.txid).toLowerCase(),
    row.execution_index, row.notification_index].join('_');
}

function transferBoundary(cursor: unknown, network: NeoNetwork, hash: string) {
  const parts = typeof cursor === 'string' && cursor.length <= 256 ? cursor.split('_') : [];
  const [version, chain, token, offset, block, time, tx, execution, notification] = parts;
  if (parts.length !== 9 || version !== 't1' || chain !== network || token !== hash
      || !/^0x[0-9a-f]{64}$/.test(tx) || Number(offset) > MAX_OFFSET
      || ![offset, block, time, execution, notification].every(value =>
        isIndex(Number(value)) && String(Number(value)) === value)) {
    throw new ValidationError('Invalid contract transfer cursor for this network or token');
  }
  return { offset: Number(offset), key: parts.slice(4).join('_') };
}

// Fura exposes transfers by token through its REST compatibility table.
// Keep the table and returned fields fixed. An unavailable endpoint cannot
// establish that a token has no history.
async function contractTransfers(
  network: NeoNetwork, hash: string, params: Record<string, unknown>, fetchImpl: FetchLike, signal?: AbortSignal,
) {
  const limit = Number(params.limit ?? 20);
  if (params.cursor !== undefined && params.offset !== undefined) {
    throw new ValidationError('Use a contract transfer cursor without offset');
  }
  const boundary = params.cursor === undefined ? null : transferBoundary(params.cursor, network, hash);
  const start = boundary?.offset ?? Number(params.offset ?? 0);
  const windowSize = boundary ? limit + 1 + MAX_SHIFT : limit;
  const url = new URL(`${resolveBaseUrl()}/rest/v1/nep17_transfers`);
  url.search = new URLSearchParams({
    network: `eq.${network}`, contract_hash: `eq.${hash}`, limit: String(windowSize), offset: String(start),
    select: 'network,txid,execution_index,notification_index,block_index,timestamp_ms,contract_hash,from_address,to_address,amount_raw,amount_text',
  }).toString();
  const rows = await readExplorer<Record<string, unknown>[]>('N3 indexer', network, url.toString(), fetchImpl, signal);
  if (!Array.isArray(rows) || rows.length > windowSize || !validTransferPage(rows, network, hash)) {
    throw new NetworkError('N3 contract transfer history unavailable');
  }
  const anchor = boundary ? rows.findIndex(row => transferKey(row) === boundary.key) : -1;
  if (boundary && (anchor < 0 || anchor > MAX_SHIFT)) {
    throw new NetworkError('Contract transfer boundary changed. Restart from the first page.');
  }
  const data = boundary ? rows.slice(anchor + 1, anchor + 1 + limit) : rows;
  const offset = start + anchor + 1;
  const last = offset + data.length - 1;
  // A short overlap window can already prove that an exactly full page
  // ended the history. Avoid asking the caller to fetch an empty page.
  const full = data.length === limit && data.length > 0
    && (rows.length === windowSize || rows.length > anchor + 1 + limit);
  const next = full && last <= MAX_OFFSET
    ? ['t1', network, hash, last, transferKey(data[data.length - 1])].join('_') : null;
  return { data, paging: { limit, offset, count: data.length, next_cursor: next,
    window_exhausted: full && last > MAX_OFFSET } };
}

/**
 * Fetch a Neo N3 indexer REST resource for a network.
 *
 * @param network   Neo N3 network id (NeoNetwork.MAINNET | NeoNetwork.TESTNET). The
 *                  value is supplied by the analytical tool via
 *                  `resolveIndexerNetwork`, which defaults to mainnet.
 * @param path      Path under the network segment (e.g. "accounts/N..", "tokens/0x../holders").
 * @param params    Optional query params.
 * @param signal    Optional caller abort signal (in addition to the internal timeout).
 * @param fetchImpl Injectable fetch (defaults to the global fetch; used by tests).
 * @returns Parsed JSON body (the `{ data, meta }` envelope), or null on 404.
 * @throws {NetworkError} on 5xx, network error, or timeout.
 * @throws {ValidationError} on an unknown network or malformed base URL.
 */
export async function fetchN3Index<T = unknown>(
  network: NeoNetwork,
  path: string,
  params: Record<string, unknown> = {},
  signal?: AbortSignal,
  fetchImpl: FetchLike = fetch,
): Promise<T | null> {
  // Last line of defence: a handler that forgets its own gate still cannot reach the host.
  assertIndexerAvailable('N3 indexer access');
  assertN3IndexNetwork(network);
  const transfer = /^tokens\/(0x[0-9a-f]{40})\/transfers$/i.exec(path);
  if (transfer) return await contractTransfers(network, transfer[1].toLowerCase(), params, fetchImpl, signal) as T;
  const url = buildUrl(network, path, params);

  return readExplorer<T>('N3 indexer', network, url, fetchImpl, signal);
}
