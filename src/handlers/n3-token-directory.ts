import { z } from 'zod';
import { fetchN3Index } from '../contracts/n3index-rest-client';
import { NeoNetwork } from '../services/neo-service';
import { ValidationError } from '../utils/errors';

const count = z.number().int().nonnegative();
const raw = z.string().regex(/^(0|[1-9][0-9]{0,77})$/);
const scope = {
  chain: z.literal('n3').optional(),
  error: z.null().optional(),
  degraded: z.literal(false).optional(),
};
const token = z.object({
  ...scope,
  network: z.string(),
  contract_hash: z.string().regex(/^0x[a-f0-9]{40}$/i).toLowerCase(),
  display_name: z.string(),
  symbol: z.string(),
  standard: z.enum(['NEP17', 'NEP11']),
  holder_count: count.nullable(),
  decimals: count.max(255),
  decimals_known: z.boolean(),
  total_supply_raw: raw.nullable(),
  total_supply_known: z.boolean(),
  indexed_item_count: raw.nullish(),
});
const page = z.object({
  ...scope,
  view: z.literal('directory-v1').optional(),
  network: z.string().optional(),
  data: z.array(token).max(100),
  paging: z.object({ limit: count, offset: count, count, total: count }),
  evidence: z.object({
    ...scope,
    network: z.string(), fresh: z.boolean().optional(), indexed_tip_block: z.number().int().optional(),
    generated_at: z.string().optional(), lag_blocks: z.number().int().optional(),
  }).optional(),
});

// Canonical field order lets simultaneous USD discovery and catalog requests
// share one readExplorer flight, with separate cancellation and no result cache.
export async function n3TokenDirectory(
  network: NeoNetwork, params: Record<string, unknown>, allowLegacy = false,
) {
  const { limit = 20, offset = 0, search } = params;
  const standard = typeof params.standard === 'string' ? params.standard.toUpperCase() : undefined;
  const result = page.safeParse(await fetchN3Index(network, 'tokens', {
    view: 'directory-v1', standard, search, limit, offset,
  }));
  if (!result.success) throw new ValidationError('N3 token directory unavailable or malformed');
  const { network: source, data, evidence, paging, view } = result.data;
  if ((!view && !allowLegacy) || (source != null && source !== network) || (evidence && evidence.network !== network)
      || paging.limit !== limit || paging.offset !== offset || paging.count !== data.length
      || data.length !== Math.max(0, Math.min(paging.limit, paging.total - paging.offset))) {
    throw new ValidationError('Inconsistent N3 token directory page');
  }
  const needle = typeof search === 'string' ? search.toLowerCase() : '';
  const exact = /^(?:0x)?[a-f0-9]{40}$/.test(needle) ? '0x' + needle.slice(-40) : '';
  const seen = new Set<string>();
  for (const row of data) {
    const hash = row.contract_hash;
    if (row.network !== network || seen.has(hash) || (standard && row.standard !== standard)
        || (exact ? hash !== exact : ![row.display_name, row.symbol].some(s => s.toLowerCase().includes(needle)))
        || (row.standard !== 'NEP11' && row.indexed_item_count != null)
        || (row.total_supply_known ? row.total_supply_raw === null : view && row.total_supply_raw !== null)) {
      throw new ValidationError('Inconsistent N3 token candidate');
    }
    seen.add(hash);
    // Older Fura builds may put a sum of indexed balances into supply and
    // substitute zero for a missing holder count. Neither proves the value.
    if (!view) {
      if (!row.total_supply_known) row.total_supply_raw = null;
      if (row.holder_count === 0) row.holder_count = null;
    }
  }
  return result.data;
}
