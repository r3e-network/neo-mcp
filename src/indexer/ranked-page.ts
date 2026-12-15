import { BalanceSnapshotError, ValidationError } from '../utils/errors';
import { accountHeight, accountReadScope } from './account-evidence';

type Fields = Record<string, unknown>;
export const RANK_CURSOR = /^[A-Za-z0-9_-]{1,768}$/;

const REVISION = /^(?:a[0-9a-f]{128}|m[0-9a-f]{64})$/;
const ASSET_HASH = /^0x[0-9a-f]{40}$/;
const RAW_BALANCE = /^[1-9]\d{0,127}$/;

// Only assets-v1 uses the account-scoped Fura tuple here. Token holder
// cursors are independent, and remain opaque to this client.
export function assetBoundary(network: string, address: string, cursor: unknown) {
  if (typeof cursor === 'string' && RANK_CURSOR.test(cursor)) {
    const split = cursor.indexOf('_');
    const prefix = split > 0 ? cursor.slice(0, split) : '';
    const revision = REVISION.test(prefix) ? prefix : undefined;
    const tuple = revision ? cursor.slice(revision.length + 1) : cursor;
    const [, , amount, key] = Buffer.from(tuple, 'base64url').toString().split('\0');
    if (RAW_BALANCE.test(amount) && ASSET_HASH.test(key) &&
        Buffer.from([network, 'assets-v1:' + address, amount, key].join('\0')).toString('base64url') === tuple) {
      return { amount, key, revision };
    }
  }
  throw new ValidationError('Invalid or mismatched indexed asset cursor');
}

// Legacy holder reads already supported offsets. The legacy account route
// ignored pagination entirely, so an unconfirmed account page cannot be used.
export function checkRankedPage(result: unknown, network: string, scope: string, query: Fields): void {
  const { data, meta, evidence } = (result ?? {}) as { data?: Fields[]; meta?: Fields; evidence?: Fields };
  const assets = query.view === 'assets-v1';
  const fail = () => new ValidationError('Invalid or mismatched indexed balance window');
  const mismatched = (value?: Fields) => value && (value.error || value.degraded ||
    (value.network != null && value.network !== network) || (value.chain != null && value.chain !== 'n3'));
  if (mismatched(result as Fields) || mismatched(meta) || mismatched(evidence)) throw fail();
  if (meta?.standard != null && meta.standard !== 'NEP17' && (assets || meta.standard !== 'NEP11')) throw fail();
  if (!assets && query.standard != null &&
      (meta?.view !== 'ranks-v1' || meta.standard !== String(query.standard).toUpperCase())) {
    throw new ValidationError('Unconfirmed holder standard');
  }
  if (!assets && !query.cursor && meta?.view == null) return;
  const limit = Number(query.limit ?? 20);
  const offset = Number(query.offset ?? 0);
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
  const anchor = assets && query.cursor ? assetBoundary(network, scope, query.cursor) : undefined;
  const assertRevision = (revision: unknown) => {
    if (revision !== meta.revision) {
      throw new BalanceSnapshotError('balance_snapshot_changed',
        'Balance revision changed or missing. Restart from the first page.');
    }
  };
  if (anchor) assertRevision(anchor.revision);
  if (assets && meta.revision !== undefined &&
      (typeof meta.revision !== 'string' || !REVISION.test(meta.revision) ||
       !(accountHeight(meta.indexed_through) || meta.indexed_through === -1))) throw fail();
  let last = anchor?.amount;
  let lastKey = anchor?.key;
  if (lastKey) keys.add(lastKey);
  for (const row of data) {
    const raw = row?.balance_raw;
    const key = assets ? row?.contract_hash : row?.address;
    if (typeof key !== 'string' || !key.trim() || keys.has(key) ||
        (assets && (!ASSET_HASH.test(key) || (row.address != null && row.address !== scope) ||
          (lastKey && raw === last && key <= lastKey))) ||
        mismatched(row) || (row.standard != null && row.standard !== (assets ? 'NEP17' : meta.standard)) ||
        typeof raw !== 'string' || !RAW_BALANCE.test(raw) ||
        (last && (raw.length > last.length || (raw.length === last.length && raw > last)))) throw fail();
    last = raw;
    lastKey = key;
    keys.add(key);
  }
  if (assets && meta.next_cursor) {
    const next = assetBoundary(network, scope, meta.next_cursor);
    assertRevision(next.revision);
    if (next.key !== lastKey || next.amount !== last) throw fail();
  }
}

// Fura can renew status independently of cached rows. Only a guarded
// statement supplies the checkpoint associated with this balance page.
// An old server may ignore snapshot=1 and still return useful legacy rows.
export function accountAssetPage(result: unknown, network: string, address: string, query: Fields) {
  checkRankedPage(result, network, address, query);
  const page = result as Fields & { meta: Fields };
  const guarded = page.meta.revision !== undefined;
  const { evidence } = accountReadScope(page, network, page.meta, true);
  const meta = !guarded && (query.cursor || Number(query.offset ?? 0) > 0 || page.meta.next_cursor)
    ? { ...page.meta, consistency: 'unverified' } : page.meta;
  if (!evidence) return { ...page, meta };
  const through = page.meta.indexed_through;
  const stamp = typeof evidence.generated_at === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(evidence.generated_at)
    ? Date.parse(evidence.generated_at) : NaN;
  const age = Date.now() - stamp;
  // The indexer's evidence memo serves observations up to six seconds
  // old by default. Allow a short transit margin, never indefinite replay.
  // Preserve a fresh claim only inside Fura's 5-block / 300-second limits.
  const verified = guarded && accountHeight(through) && evidence.as_of_block === through &&
    typeof evidence.data_source === 'string' && /^postgres:indexer_state(?:\+blocks(?:\+neo-rpc)?)?$/.test(evidence.data_source) &&
    typeof evidence.lag_blocks === 'number' && typeof evidence.freshness_seconds === 'number' &&
    age >= 0 && age <= 10_000 && (!evidence.fresh ||
      (evidence.lag_blocks <= 5 && evidence.freshness_seconds + age / 1000 <= 300));
  return { ...page, meta, evidence: verified ? evidence
    : { network, fresh: null, ...(accountHeight(through) ? { as_of_block: through } : {}) } };
}
