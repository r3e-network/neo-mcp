import { ValidationError } from '../utils/errors';

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return undefined;
}

function invalid(): never {
  throw new ValidationError('Missing or inconsistent observed N3 fees');
}

// Keep fixed8 values as strings, including amounts above Number.MAX_SAFE_INTEGER.
function rank(value: unknown, count: number) {
  if (!count) return value === null ? null : invalid();
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,79}$/.test(value)) return invalid();
  return value;
}

function gas(value: string | null) {
  if (!value) return null;
  const digits = value.padStart(9, '0');
  return digits.slice(0, -8) + '.' + digits.slice(-8);
}

// Read evidence may have been collected just before the sample query, or
// attached to a cached sample. It is not the snapshot's SQL boundary.
// A -1 metric from Fura marks unknown evidence, not measured staleness.
function freshness(evidence: Record<string, unknown> | undefined, network: string,
  tip: number | null, through: number | undefined, block: number | null) {
  if (!evidence || evidence.network !== network || typeof evidence.fresh !== 'boolean' ||
      evidence.data_source === 'unavailable' || through === -1 || tip === null) return null;
  for (const metric of [evidence.lag_blocks, evidence.freshness_seconds]) {
    if (metric !== undefined && (typeof metric !== 'number' || !Number.isSafeInteger(metric) || metric < 0)) return null;
  }
  // Do not renew an older cached sample using a newer status. For old
  // servers with no SQL boundary, keep a later transaction unconfirmed.
  if (through !== undefined ? tip > through : block !== null && block > tip) return null;
  return evidence.fresh;
}

// A server predating view=fees can return a full transaction list. Do not
// forward transaction bodies or infer quartiles from that partial page.
export function observedFees(payload: unknown, network: string) {
  const result = object(payload);
  const data = object(result?.data);
  const evidence = object(result?.evidence);
  if (!result || result.degraded || result.error || !data || data.degraded || data.error ||
      evidence?.degraded || evidence?.error || data.network !== network ||
      (result.network != null && result.network !== network) ||
      (evidence?.network != null && evidence.network !== network)) return invalid();
  const { window_count: window, sample_count: count, block_index: block } = data;
  if (typeof window !== 'number' || !Number.isInteger(window) || window < 0 || window > 1000 ||
      typeof count !== 'number' || !Number.isInteger(count) || count < 0 || count > window ||
      (window ? typeof block !== 'number' || !Number.isSafeInteger(block) || block < 0 : block !== null)) {
    return invalid();
  }
  const through = data.indexed_through;
  if (through !== undefined && (typeof through !== 'number' || !Number.isSafeInteger(through) ||
      through < -1 || (typeof block === 'number' && block > through))) return invalid();
  const low = rank(data.p25, count);
  const middle = rank(data.p50, count);
  const high = rank(data.p75, count);
  if (low && middle && high && (BigInt(low) > BigInt(middle) || BigInt(middle) > BigInt(high))) return invalid();
  const observed = evidence?.indexed_tip_block;
  const tip = typeof observed === 'number' && Number.isSafeInteger(observed) && observed >= 0 ? observed : null;
  return {
    data: {
      network, window_count: window, sample_count: count, block_index: block,
      ...(through === undefined ? {} : { indexed_through: through }),
      p25: low, p50: middle, p75: high,
      p25_gas: gas(low), p50_gas: gas(middle), p75_gas: gas(high),
    },
    evidence: {
      network,
      fresh: freshness(evidence, network, tip, through, typeof block === 'number' ? block : null),
      indexed_tip_block: tip,
    },
  };
}
