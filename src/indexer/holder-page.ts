import { ValidationError } from '../utils/errors';

type Fields = Record<string, unknown>;
export const HOLDER_CURSOR = /^[A-Za-z0-9_-]{1,768}$/;

// A pre-ranks host can ignore cursor and return page one with HTTP 200.
// Keep its offset responses usable, but never pass them off as continuations.
export function checkHolderPage(result: unknown, network: string, hash: string, query: Fields): void {
  const { data, meta, evidence } = (result ?? {}) as { data?: Fields[]; meta?: Fields; evidence?: Fields };
  if (!query.cursor && meta?.view == null) return;
  const limit = Number(query.limit ?? 20);
  const offset = Number(query.offset ?? 0);
  const fail = () => new ValidationError('Invalid or mismatched indexed holder window');
  if (meta?.view !== 'ranks-v1' || meta.network !== network ||
      (evidence?.network != null && evidence.network !== network) ||
      meta.contract_hash !== ('0x' + hash.toLowerCase().replace(/^0x/, '')) || meta.limit !== limit ||
      !Array.isArray(data) || data.length > limit || meta.count !== data.length ||
      typeof meta.next_cursor !== 'string' || (meta.next_cursor &&
      (!HOLDER_CURSOR.test(meta.next_cursor) || meta.next_cursor === query.cursor || data.length !== limit))) throw fail();
  if (query.cursor) {
    if (meta.cursor !== query.cursor || meta.offset != null || meta.total != null) throw fail();
  } else if (meta.cursor != null || meta.offset !== offset || typeof meta.total !== 'number' ||
      !Number.isSafeInteger(meta.total) || meta.total < 0 ||
      data.length !== Math.max(0, Math.min(limit, meta.total - offset)) ||
      !!meta.next_cursor !== (offset + data.length < meta.total)) throw fail();
  const addresses = new Set<string>();
  let last: string | undefined;
  for (const row of data) {
    const raw = row?.balance_raw;
    if (typeof row?.address !== 'string' || !row.address.trim() || addresses.has(row.address) ||
        (row.network != null && row.network !== network) ||
        typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw) ||
        (last && (raw.length > last.length || (raw.length === last.length && raw > last)))) throw fail();
    last = raw;
    addresses.add(row.address);
  }
}
