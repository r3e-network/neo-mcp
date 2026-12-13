import { ValidationError } from '../utils/errors';

type Fields = Record<string, unknown>;

// An empty filtered page only establishes that this index has no active row.
// A deterministic example address is insufficient evidence of sole ownership.
export function nftItemSnapshot(result: unknown, network: string, hash: string, id: string) {
  const { data, paging, evidence, ...page } = (result ?? {}) as {
    data?: Fields[]; paging?: Fields; evidence?: Fields;
  } & Fields;
  const contract = '0x' + hash.trim().toLowerCase().replace(/^0x/, '');
  const height = evidence?.as_of_block;
  if (page.network !== network || page.contract_hash !== contract || page.token_id_raw !== id ||
      page.degraded || page.error || evidence?.network !== network || typeof evidence.fresh !== 'boolean' ||
      typeof height !== 'number' || !Number.isSafeInteger(height) || height < 0 ||
      (evidence.indexed_tip_block != null && evidence.indexed_tip_block !== height) ||
      !Array.isArray(data) || data.length > 1 || paging?.limit !== 1 || paging.offset !== 0 ||
      paging.count !== data.length || paging.total !== data.length) {
    throw new ValidationError('Unconfirmed NEP-11 item lookup');
  }
  const row = data[0];
  if (data.length && (!row || row.token_id_raw !== id || row.contract_hash !== contract ||
      (row.network != null && row.network !== network) || typeof row.supply_raw !== 'string' ||
      !/^[1-9][0-9]{0,77}$/.test(row.supply_raw) || typeof row.owner_count !== 'number' ||
      !Number.isSafeInteger(row.owner_count) || row.owner_count < 0)) {
    throw new ValidationError('Invalid indexed NEP-11 item');
  }
  return {
    network, contract_hash: contract, token_id_raw: id, standard: 'NEP11',
    as_of_block: height, index_fresh: evidence.fresh, active_item_indexed: data.length === 1,
    indexed_holders: row?.owner_count ?? null, supply_raw: row?.supply_raw ?? null,
  };
}
