import { wallet } from '@cityofzion/neon-js';
import { ValidationError } from '../utils/errors';
import { validateAddress } from '../utils/validation';

function invalid(): never {
  throw new ValidationError('Inconsistent sampled candidate page');
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return invalid();
  return value;
}

function votes(value: unknown): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,79})$/.test(value)) return invalid();
  return BigInt(value);
}

// A sampled negative result, an unavailable snapshot and a zero-vote
// registration have distinct meanings. Preserve all three for the caller.
export function candidatePage(value: unknown, network: string, params: Record<string, unknown>) {
  const page = record(value);
  const meta = record(page.meta);
  const evidence = record(page.evidence);
  const { address } = params;
  const offset = Number(params.offset ?? 0);
  const limit = address ? 1 : Number(params.limit ?? 20);
  if (page.network !== network || evidence.network !== network ||
      meta.address !== address || meta.limit !== limit || meta.offset !== offset ||
      !Array.isArray(page.data) || meta.count !== page.data.length) return invalid();
  if (meta.basis === 'unavailable' && page.snapshot === null && meta.total === null && !page.data.length) {
    return page;
  }
  const snapshot = record(page.snapshot);
  const total = count(meta.total);
  const totalVotes = votes(snapshot.totalVotes);
  const committee = count(snapshot.committeeCount);
  if (meta.basis !== 'governance_snapshot' || snapshot.network !== network || committee > total ||
      (address ? page.data.length > Math.min(total, 1) :
        page.data.length !== Math.min(limit, Math.max(0, total - offset)))) return invalid();
  count(snapshot.blockIndex);

  const keys = new Set<string>();
  let sum = 0n;
  let elected = 0;
  let last = totalVotes;
  for (const item of page.data) {
    const row = record(item);
    if (typeof row.publicKey !== 'string' || !/^0[23][0-9a-f]{64}$/i.test(row.publicKey) ||
        typeof row.address !== 'string' || (address && row.address !== address) ||
        typeof row.active !== 'boolean' || keys.has(row.publicKey.toLowerCase())) return invalid();
    keys.add(row.publicKey.toLowerCase());
    validateAddress(row.address);
    if (wallet.getAddressFromScriptHash(wallet.getScriptHashFromPublicKey(row.publicKey.toLowerCase())) !== row.address) return invalid();
    const amount = votes(row.votes);
    if (amount > last) return invalid();
    last = amount;
    sum += amount;
    if (row.active) elected++;
  }
  if (sum > totalVotes || elected > committee || committee - elected > total - page.data.length ||
      (page.data.length === total && sum !== totalVotes)) return invalid();
  return page;
}
