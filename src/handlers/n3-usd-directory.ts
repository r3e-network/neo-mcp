import { NeoNetwork } from '../services/neo-service';
import { ValidationError } from '../utils/errors';
import { n3TokenDirectory } from './n3-token-directory';

const limit = 12;
const maxOffset = 5_000_000;

export async function n3UsdDirectory(network: NeoNetwork, offset: unknown = 0) {
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > maxOffset) {
    throw new ValidationError('Invalid N3 token offset');
  }
  const { data, evidence, paging, view } = await n3TokenDirectory(network, {
    standard: 'NEP17', search: 'USD', limit, offset,
  }, true);
  const candidates = data.map(row => {
    const contractHash = row.contract_hash;
    return {
      contractHash,
      discovery: { type: 'token', hash: contractHash, title: row.display_name, symbol: row.symbol },
      token: row,
      classification: 'usd_name_or_symbol_candidate',
      pegAndReserveStatus: 'not_verified_by_explorer_evidence',
    };
  });
  const next = offset + candidates.length;
  return {
    version: 'neo-stablecoin-candidates/v1', chain: 'n3', network, query: 'USD',
    candidates, evidence: evidence ?? null,
    coverage: {
      discovery: 'filtered_token_directory', view: view ?? 'legacy', standard: 'NEP17',
      discoveryLimit: limit, offset, total: paging.total, returned: candidates.length,
      nextSkip: next < paging.total && next <= maxOffset ? next : null, exhaustive: false,
    },
    evidenceBoundary: 'Indexed USD name or symbol matches only. Supply, holder count and names cannot establish issuer, reserves, redemption, price or a peg. Same-symbol contracts may differ.',
  };
}
