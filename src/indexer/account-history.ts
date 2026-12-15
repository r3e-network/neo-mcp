import { ValidationError } from '../utils/errors';
import { accountHeight, accountReadScope } from './account-evidence';

type Fields = Record<string, unknown>;
const id = /^0x[0-9a-f]{64}$/i;
const uint = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
const fee = (v: unknown) => typeof v === 'string' && /^\d{1,32}(?:\.0{1,16})?$/.test(v);
const invalid = () => new ValidationError('Invalid or mismatched N3 transaction history');

function position(network: string, address: string, height: number, hash: string) {
  return Buffer.from(network + '\0' + address + '\0' + height + ':' + hash).toString('base64url');
}

export function historyBoundary(network: string, address: string, cursor: unknown) {
  if (typeof cursor !== 'string' || cursor.length > 256) throw invalid();
  const [scope, owner, tail] = Buffer.from(cursor, 'base64url').toString().split('\0');
  const [block, hash] = (tail ?? '').split(':');
  const height = Number(block);
  if (network !== scope || address !== owner || !uint(height) || height > 0xffffffff ||
      !id.test(hash) || cursor !== position(network, address, height, hash)) throw invalid();
  return { height, hash };
}

export function accountHistory(result: unknown, network: string, address: string, query: Fields) {
  const { data, meta } = (result ?? {}) as { data?: Fields[]; meta?: Fields };
  const limit = Number(query.limit ?? 20);
  if (meta?.view !== 'history-v1' || meta.address !== address || meta.network !== network ||
      meta.limit !== limit ||
      !Array.isArray(data) || data.length > limit || data.length !== meta.count ||
      meta.cursor !== query.cursor || meta.offset !== (query.cursor ? undefined : Number(query.offset ?? 0))) throw invalid();
  const { boundary, evidence } = accountReadScope(result, network, meta, data.length === 0);
  let prev = query.cursor ? historyBoundary(network, address, query.cursor) : null;
  const seen = new Set<string>();
  if (prev) seen.add(prev.hash.toLowerCase());
  const rows = data.map((row) => {
    const { txid, block_index, block_time_ms, sender_address, signed_by_address, vm_state, sys_fee, net_fee, fees_incomplete } = row ?? {};
    if (typeof txid !== 'string' || !id.test(txid) || seen.has(txid.toLowerCase()) ||
        !accountHeight(block_index) || !uint(block_time_ms) ||
        (boundary.indexed_through !== undefined && block_index > boundary.indexed_through) ||
        (prev && (prev.height < block_index || (prev.height === block_index && prev.hash <= txid))) ||
        typeof sender_address !== 'string' || sender_address.length > 64 || typeof signed_by_address !== 'boolean' ||
        (sender_address !== address && !signed_by_address) || typeof vm_state !== 'string' || vm_state.length > 64 ||
        !fee(sys_fee) || !fee(net_fee) || (fees_incomplete !== undefined && typeof fees_incomplete !== 'boolean') ||
        'script' in row) throw invalid();
    prev = { height: block_index, hash: txid };
    seen.add(txid.toLowerCase());
    return { txid, block_index, block_time_ms, sender_address, signed_by_address, vm_state, sys_fee, net_fee,
      ...(fees_incomplete ? { fees_incomplete } : {}) };
  });
  const last = rows.at(-1);
  if (meta.next_cursor !== undefined && (!last || rows.length !== limit ||
      meta.next_cursor !== position(network, address, last.block_index, last.txid))) throw invalid();
  return { data: rows, meta: {
    ...boundary, view: 'history-v1', network, address, limit, count: rows.length,
    ...(query.cursor ? { cursor: query.cursor } : { offset: meta.offset }),
    ...(meta.next_cursor ? { next_cursor: meta.next_cursor } : {}),
  }, ...(evidence ? { evidence } : {}) };
}
