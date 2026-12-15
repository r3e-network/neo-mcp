import { ValidationError } from '../utils/errors';
import { accountHeight, accountReadScope } from './account-evidence';

// activity-v1 counts the sender/signer union. Never pass through old totals
// combining amounts across contracts, or treat a transfer as a signed tx.
export function accountSnapshot(result: unknown, network: string, address: string) {
  type Fields = Record<string, unknown>;
  const { data } = (result ?? {}) as { data?: Fields };
  const total = data?.tx_total;
  const first = data?.first_tx_block;
  const last = data?.last_tx_block;
  if (data?.view !== 'activity-v1' || data.network !== network || data.address !== address ||
      typeof total !== 'number' || !Number.isInteger(total) || total < 0 || total > 10000 || typeof data.is_capped !== 'boolean' ||
      (data.is_capped && total !== 10000) ||
      typeof data.has_nep17_transfers !== 'boolean' || typeof data.has_nep11_transfers !== 'boolean' ||
      (total === 0
        ? first !== null || last !== null || !(data.has_nep17_transfers || data.has_nep11_transfers)
        : !accountHeight(first) || !accountHeight(last) || last < first || (total === 1 && first !== last))) {
    throw new ValidationError('Unavailable or inconsistent N3 address activity');
  }
  const { boundary, evidence } = accountReadScope(result, network, data);
  if (boundary.indexed_through !== undefined && accountHeight(last) && last > boundary.indexed_through) {
    throw new ValidationError('Account activity exceeds the indexed height');
  }
  return {
    data: {
      ...boundary,
      view: data.view, network, address, tx_total: total, is_capped: data.is_capped,
      first_tx_block: first, last_tx_block: last,
      has_nep17_transfers: data.has_nep17_transfers, has_nep11_transfers: data.has_nep11_transfers,
    },
    ...(evidence ? { evidence } : {}),
  };
}
