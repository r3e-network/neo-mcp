import { z } from 'zod';
import { fetchN3Index } from '../contracts/n3index-rest-client';
import { NeoNetwork } from '../services/neo-service';
import { ValidationError } from '../utils/errors';

const limit = 12;
const maxOffset = 5_000_000;
const count = z.number().int().nonnegative();
const token = z.object({
  network: z.string(),
  contract_hash: z.string().regex(/^0x[a-f0-9]{40}$/i).toLowerCase(),
  display_name: z.string(),
  symbol: z.string(),
  standard: z.literal('NEP17'),
  holder_count: count.nullable(),
  decimals: count.max(255),
  decimals_known: z.boolean(),
  total_supply_raw: z.string().regex(/^(0|[1-9][0-9]{0,77})$/).nullable(),
  total_supply_known: z.boolean(),
});
const page = z.object({
  view: z.literal('directory-v1').optional(),
  network: z.string().optional(),
  data: z.array(token).max(limit),
  paging: z.object({ limit: z.literal(limit), offset: count, count, total: count }),
  evidence: z.object({
    network: z.string(), fresh: z.boolean().optional(), indexed_tip_block: z.number().int().optional(),
    generated_at: z.string().optional(), lag_blocks: z.number().int().optional(),
  }).optional(),
});

// One Fura snapshot supplies the matching count, page and token metadata.
// A legacy /tokens response can include a balance sum in total_supply_raw.
// Only the explicit known flag establishes whether the amount is usable.
export async function n3UsdDirectory(network: NeoNetwork, offset: unknown = 0) {
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > maxOffset) {
    throw new ValidationError('Invalid N3 token offset');
  }
  const result = page.safeParse(await fetchN3Index(network, 'tokens', {
    view: 'directory-v1', standard: 'NEP17', search: 'USD', limit, offset,
  }));
  if (!result.success) throw new ValidationError('N3 token directory unavailable or malformed');
  const { network: source, data, evidence, paging, view } = result.data;
  if ((source != null && source !== network) || (evidence && evidence.network !== network)
      || paging.offset !== offset || paging.count !== data.length
      || data.length !== Math.max(0, Math.min(limit, paging.total - offset))) {
    throw new ValidationError('Inconsistent N3 token directory page');
  }
  const seen = new Set<string>();
  const candidates = data.map(row => {
    const contractHash = row.contract_hash;
    if (row.network !== network || seen.has(contractHash)
        || !/usd/i.test(row.display_name + ' ' + row.symbol)
        || (row.total_supply_known && row.total_supply_raw === null)) {
      throw new ValidationError('Inconsistent N3 token candidate');
    }
    seen.add(contractHash);
    return {
      contractHash,
      discovery: { type: 'token', hash: contractHash, title: row.display_name, symbol: row.symbol },
      token: { ...row, total_supply_raw: row.total_supply_known ? row.total_supply_raw : null },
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
