import { ValidationError } from '../utils/errors';

type Fields = Record<string, unknown>;

export function accountHeight(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

// The evidence envelope is renewed separately from cached activity rows.
// Bind a freshness claim to the exact SQL boundary, including across rewinds.
// Older responses without the boundary still carry useful activity, but an
// observed status alone cannot establish the scope of those results.
export function accountReadScope(payload: unknown, network: string, record: Fields, allowEmpty = false) {
  const root = payload as Fields;
  const evidence = root.evidence as Fields | undefined;
  const through = record.indexed_through;
  if (root.error || root.degraded || record.error || record.degraded ||
      (root.network != null && root.network !== network) ||
      evidence?.error || evidence?.degraded || (evidence?.network != null && evidence.network !== network) ||
      (through !== undefined && !accountHeight(through) && !(allowEmpty && through === -1))) {
    throw new ValidationError('Inconsistent N3 account read scope');
  }
  const boundary = through === undefined ? {} : { indexed_through: through };
  if (!evidence) return { boundary, evidence: undefined };

  const matched = accountHeight(through) && evidence.network === network &&
    evidence.indexed_tip_block === through &&
    (evidence.as_of_block === undefined || evidence.as_of_block === through) &&
    evidence.data_source !== 'unavailable' &&
    [evidence.freshness_seconds, evidence.lag_blocks].every(value =>
      value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0));
  if (matched && typeof evidence.fresh === 'boolean') return { boundary, evidence };
  return { boundary, evidence: { network, fresh: null, ...(accountHeight(through) ? { as_of_block: through } : {}) } };
}
