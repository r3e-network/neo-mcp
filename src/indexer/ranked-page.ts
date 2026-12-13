import { ValidationError } from '../utils/errors';

type Fields = Record<string, unknown>;
export const RANK_CURSOR = /^[A-Za-z0-9_-]{1,768}$/;

// Legacy holder reads already supported offsets. The legacy account route
// ignored pagination entirely, so an unconfirmed account page cannot be used.
export function checkRankedPage(result: unknown, network: string, scope: string, query: Fields): void {
  const { data, meta, evidence } = (result ?? {}) as { data?: Fields[]; meta?: Fields; evidence?: Fields };
  const assets = query.view === 'assets-v1';
  if (!assets && query.standard != null &&
      (meta?.view !== 'ranks-v1' || meta.standard !== String(query.standard).toUpperCase())) {
    throw new ValidationError('Unconfirmed holder standard');
  }
  if (!assets && !query.cursor && meta?.view == null) return;
  const limit = Number(query.limit ?? 20);
  const offset = Number(query.offset ?? 0);
  const fail = () => new ValidationError('Invalid or mismatched indexed balance window');
  if (!meta || meta.view !== query.view || meta.network !== network || meta.limit !== limit ||
      (evidence?.network != null && evidence.network !== network) ||
      (assets ? meta.address !== scope : meta.contract_hash !== ('0x' + scope.toLowerCase().replace(/^0x/, ''))) ||
      !Array.isArray(data) || data.length > limit || meta.count !== data.length ||
      typeof meta.next_cursor !== 'string' || (meta.next_cursor &&
      (!RANK_CURSOR.test(meta.next_cursor) || meta.next_cursor === query.cursor || data.length !== limit))) throw fail();
  if (query.cursor) {
    if (meta.cursor !== query.cursor || meta.offset != null || meta.total != null) throw fail();
  } else {
    if (meta.cursor != null || meta.offset !== offset) throw fail();
    if (assets) {
      if (meta.total != null) throw fail();
    } else if (typeof meta.total !== 'number' || !Number.isSafeInteger(meta.total) || meta.total < 0 ||
        data.length !== Math.max(0, Math.min(limit, meta.total - offset)) ||
        !!meta.next_cursor !== (offset + data.length < meta.total)) throw fail();
  }
  const keys = new Set<string>();
  let last: string | undefined;
  for (const row of data) {
    const raw = row?.balance_raw;
    const key = assets ? row?.contract_hash : row?.address;
    if (typeof key !== 'string' || !key.trim() || keys.has(key) ||
        (assets && !/^0x[0-9a-f]{40}$/.test(key)) ||
        (row.network != null && row.network !== network) ||
        typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw) ||
        (last && (raw.length > last.length || (raw.length === last.length && raw > last)))) throw fail();
    last = raw;
    keys.add(key);
  }
}
