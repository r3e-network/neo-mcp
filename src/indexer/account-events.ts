import { accountReadScope } from './account-evidence';
import { ValidationError } from '../utils/errors';

type Fields = Record<string, unknown>;
type Position = { block_index: number; txid: string; execution_index: number; notification_index: number; standard: string };
const invalid = () => new ValidationError('Invalid or mismatched N3 transfer page');
const uint = (n: unknown, max: number): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= max;
const addressLike = (s: unknown) => typeof s === 'string' && (!s || /^N[A-HJ-NP-Za-km-z1-9]{33}$/.test(s));

function validKey(row: Fields, scope: string): row is Fields & Position {
  return uint(row?.block_index, 0xffffffff) && typeof row.txid === 'string' && /^0x[0-9a-f]{64}$/i.test(row.txid) &&
    uint(row.execution_index, 0x7fffffff) && uint(row.notification_index, 0x7fffffff) &&
    (row.standard === 'nep17' || row.standard === 'nep11') && (scope === 'all' || row.standard === scope);
}

function position(network: string, address: string, scope: string, row: Position) {
  const tail = [row.block_index, row.txid, row.execution_index, row.notification_index, row.standard].join(':');
  return Buffer.from([network, address, scope, tail].join('\0')).toString('base64url');
}

export function eventBoundary(network: string, address: string, scope: string, cursor: unknown): Position {
  if (typeof cursor !== 'string' || cursor.length > 256) throw invalid();
  const tail = Buffer.from(cursor, 'base64url').toString().split('\0')[3] ?? '';
  const [height, txid, execution, notification, standard] = tail.split(':');
  const row = { block_index: Number(height), txid, execution_index: Number(execution), notification_index: Number(notification), standard };
  if (!validKey(row, scope) || cursor !== position(network, address, scope, row)) throw invalid();
  return row;
}

function older(a: Position, b: Position) {
  for (const key of ['block_index', 'txid', 'execution_index', 'notification_index', 'standard'] as const) {
    if (a[key] !== b[key]) return a[key] < b[key];
  }
  return false;
}

export function checkAccountEvents(result: unknown, network: string, address: string, query: Fields) {
  const { data, meta } = (result ?? {}) as { data?: Fields[]; meta?: Fields };
  const limit = Number(query.limit ?? 20);
  const scope = String(query.standard ?? 'all');
  if (meta?.view !== 'events-v1' || meta.address !== address || meta.network !== network || meta.standard !== scope ||
      meta.limit !== limit ||
      !Array.isArray(data) || data.length > limit || data.length !== meta.count ||
      meta.cursor !== query.cursor || meta.offset !== (query.cursor ? undefined : Number(query.offset ?? 0))) throw invalid();
  const { boundary, evidence } = accountReadScope(result, network, meta, data.length === 0);
  let prev = query.cursor ? eventBoundary(network, address, scope, query.cursor) : null;
  const eventId = (row: Position) => [row.txid.toLowerCase(), row.execution_index, row.notification_index, row.standard].join(':');
  const seen = new Set(prev ? [eventId(prev)] : []);
  for (const row of data) {
    if (!validKey(row, scope) ||
        (boundary.indexed_through !== undefined && row.block_index > boundary.indexed_through) ||
        (prev && !older(row, prev)) || seen.has(eventId(row)) ||
        !uint(row.timestamp_ms, Number.MAX_SAFE_INTEGER) || typeof row.contract_hash !== 'string' ||
        !/^0x[a-f0-9]{40}$/i.test(row.contract_hash) || !addressLike(row.from_address) || !addressLike(row.to_address) ||
        (row.from_address !== address && row.to_address !== address) ||
        typeof row.amount_raw !== 'string' || !/^\d{1,80}$/.test(row.amount_raw) ||
        (row.amount_unknown !== undefined && typeof row.amount_unknown !== 'boolean') ||
        (row.decimals !== undefined && !uint(row.decimals, 255)) ||
        (row.symbol !== undefined && typeof row.symbol !== 'string') ||
        (row.name !== undefined && typeof row.name !== 'string') ||
        (row.token_id_raw !== undefined && (row.standard !== 'nep11' || typeof row.token_id_raw !== 'string'))) throw invalid();
    prev = row;
    seen.add(eventId(row));
  }
  if (meta.next_cursor !== undefined && (!prev || data.length !== limit ||
      meta.next_cursor !== position(network, address, scope, prev))) throw invalid();
  return { data, meta, ...(evidence ? { evidence } : {}) };
}
