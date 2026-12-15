import { fetchN3Index } from '../contracts/n3index-rest-client';
import type { NeoNetwork } from '../services/neo-service';
import { NetworkError } from '../utils/errors';
import { validateHash } from '../utils/validation';
import type { EndpointDescriptor } from './n3-rest-catalog';
import { buildN3EndpointRequest } from './n3-rest-guard';

type Fields = Record<string, unknown>;
const invalid = () => new NetworkError('Invalid or mismatched N3 contract history page');
const fields = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value);
const index = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const digest = (value: unknown) => typeof value === 'string' ? value.toLowerCase() : undefined;

// The guard still owns the path and the query allowlist. Fura compares both
// hashes as exact text. Give the existing in-flight pool one canonical URL
// per page, including when a client spells out the server defaults.
export async function contractHistory(network: NeoNetwork, desc: EndpointDescriptor, source: Fields) {
  const { path, params: request } = buildN3EndpointRequest(desc, {
    ...source, hash: typeof source.hash === 'string' ? source.hash.toLowerCase() : source.hash,
  });
  const [, contract, kind] = path.split('/');
  const events = kind === 'events';
  const notes = kind === 'notifications';
  const { limit: requested, offset = 0, ...filters } = request;
  const limit = Math.max(1, Number(requested ?? (kind === 'calls' ? 25 : 20)));
  if (notes) filters.view ??= 'full';
  if (events && typeof filters.tx_hash === 'string') filters.tx_hash = validateHash(filters.tx_hash.toLowerCase());

  const page = await fetchN3Index<Fields>(network, path, { limit, offset, ...filters });
  if (!page || !Array.isArray(page.data) || !fields(page.paging)) throw invalid();
  const { paging, evidence, data } = page;
  if (paging.limit !== limit || paging.offset !== offset || paging.count !== data.length || data.length > limit) throw invalid();
  if (paging.total !== undefined && (!index(paging.total) ||
      data.length !== Math.min(limit, Math.max(0, paging.total - Number(offset))))) throw invalid();
  if (page.network !== undefined && page.network !== network) throw invalid();
  if (fields(evidence) && evidence.network !== undefined && evidence.network !== network) throw invalid();
  if ((!events || page.contract_hash !== undefined) && digest(page.contract_hash) !== contract) throw invalid();
  if (notes && page.view !== filters.view) throw invalid();

  // Calls and notifications bind the contract on the envelope. Decoded
  // events bind it on each row, and may omit block_index at height zero.
  let previousHeight = Infinity;
  for (const row of data) {
    if (!fields(row) || ((events || row.network !== undefined) && row.network !== network) ||
        ((events || row.contract_hash !== undefined) && digest(row.contract_hash) !== contract)) throw invalid();
    const tx = digest(events ? row.tx_hash : row.txid);
    const height = events ? row.block_height : row.block_index;
    if (!tx || !/^0x[0-9a-f]{64}$/.test(tx) || !index(height) || height > previousHeight) throw invalid();
    previousHeight = height;
    if (events && ((row.txid !== undefined && digest(row.txid) !== tx) ||
        (row.block_index !== undefined && row.block_index !== height) ||
        (filters.tx_hash !== undefined && filters.tx_hash !== tx) ||
        (filters.block_height !== undefined && filters.block_height !== height) ||
        (filters.event_name !== undefined && filters.event_name !== row.event_name))) throw invalid();
    if (notes && filters.view === 'summary' && row.state_json) throw invalid();
  }
  return page;
}
