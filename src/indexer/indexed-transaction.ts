import { fetchN3Index } from '../contracts/n3index-rest-client';
import type { NeoNetwork } from '../services/neo-service';
import { NetworkError } from '../utils/errors';
import type { EndpointDescriptor } from './n3-rest-catalog';
import { buildN3EndpointRequest } from './n3-rest-guard';

type Fields = Record<string, unknown>;
const record = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value);
const fee = (value: unknown) => typeof value === 'string' && /^\d{1,80}$/.test(value);

// Fura binds transactions by exact network and txid text. Keep validation in
// the REST guard and give both catalog and dedicated calls one canonical URL.
export async function indexedTransaction(network: NeoNetwork, desc: EndpointDescriptor, input: Fields) {
  const { path, params } = buildN3EndpointRequest(desc, {
    ...input, txid: typeof input.txid === 'string' ? input.txid.trim().toLowerCase() : input.txid,
  });
  const txid = path.split('/').pop();
  const result = await fetchN3Index<Fields>(network, path, params);
  if (result === null) return null; // HTTP 404 only
  const row = result.data;
  const matches = (value: unknown) => typeof value === 'string' && value.toLowerCase() === txid;
  const scope = (part: unknown) => part === undefined || (record(part) && !part.error &&
    (part.chain === undefined || part.chain === 'n3') &&
    (part.network === undefined || part.network === network) &&
    (part.txid === undefined || matches(part.txid)) && (part.hash === undefined || matches(part.hash)));
  if (!record(row) || row.network !== network || !matches(row.txid) ||
      ![result, result.meta, result.evidence, row].every(scope) ||
      typeof row.block_index !== 'number' || !Number.isSafeInteger(row.block_index) || row.block_index < 0 ||
      !fee(row.sys_fee) || !fee(row.net_fee) ||
      (row.vm_state != null && (typeof row.vm_state !== 'string' || row.vm_state.length > 256)) ||
      (row.vm_state === 'HALT' && row.exception)) {
    throw new NetworkError('Missing or inconsistent N3 indexed transaction');
  }
  return result;
}
