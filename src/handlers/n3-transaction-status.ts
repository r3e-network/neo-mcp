/**
 * Neo N3 transaction status, composed from the two RPCs that each know half of
 * the answer.
 *
 * `getrawtransaction` reports relay and burial depth but never execution
 * outcome; `getapplicationlog` reports the VM state but only once the
 * transaction is in a block. Reading either one alone misreports the common
 * case of a mined-but-faulted transaction, so this handler reads both and is
 * explicit about which parts it could not determine.
 */

import { createSuccessResponse, handleError } from '../utils/error-handler';
import { withTransactionNetwork } from '../utils/rpc-client';
import { NetworkError } from '../utils/errors';
import { validateHash, validateNetwork } from '../utils/validation';
import { checkExplorerCancellation, waitForExplorerRead } from '../contracts/explorer-read';
import { beginPublicRead, readOnce } from './n3-public-read';

/** Minimal surface this handler needs, so tests can supply a stub. */
export interface N3StatusService {
  getTransaction(txid: string): Promise<unknown>;
  getNetwork?(): string;
  getRpcUrls?(): readonly string[];
  getApplicationLog(txid: string, options?: { enrichNotifications?: boolean }): Promise<unknown>;
  enrichApplicationLog?(log: Record<string, unknown>): Record<string, unknown>;
  getBlockHeader?(hash: string): Promise<unknown>;
  getBlockCount(): Promise<number>;
}

export type N3TransactionStatus = 'confirmed' | 'pending' | 'unknown';

/**
 * Errors a Neo N3 node produces for a hash it has never seen. Anything else
 * (connection refused, TLS failure, rate limit) is a real fault and must not be
 * flattened into "unknown", or an outage would look like a missing transaction.
 */
const UNKNOWN_TRANSACTION_PATTERN = /\b(?:unknown transaction|no such transaction|transaction(?: 0x[a-f0-9]+)? (?:not found|does not exist))\b/i;

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function nonNegativeInteger(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function consumedGas(row: Record<string, unknown>): string | null {
  const value = row.gasconsumed ?? row.gasConsumed;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? String(value) : nonEmptyString(value);
}

function executionTrigger(row: Record<string, unknown>): string | null {
  return nonEmptyString(row.trigger)?.trim() || null;
}

// Do not silently prefer a successful alias over an explicit conflicting one.
// Legacy nodes may omit a trigger, but a supplied trigger must be a string.
function executionState(row: Record<string, unknown>): string | null {
  if (row.trigger !== undefined && !executionTrigger(row)) return null;
  const state = nonEmptyString(row.vmstate)?.trim();
  const alias = nonEmptyString(row.vmState)?.trim();
  if ((row.vmstate !== undefined && !state) || (row.vmState !== undefined && !alias)) return null;
  const canonical = (s: string) => s.toUpperCase().split(',').map(flag => flag.trim()).sort().join(',');
  if (state && alias && canonical(state) !== canonical(alias)) return null;
  return state ?? alias ?? null;
}

/**
 * Verification executions have their own VM state, not the outcome of a
 * transfer. Only accept an unambiguous Application or a legacy single row.
 */
function selectExecution(log: Record<string, unknown>): Record<string, unknown> {
  const rows = Array.isArray(log.executions) ? log.executions : [log];
  let selected: Record<string, unknown> | undefined;
  for (const value of rows) {
    const row = asRecord(value);
    if (rows.length === 1 && row.trigger === undefined) return row;
    if (executionTrigger(row)?.toLowerCase() !== 'application') continue;
    if (selected) return {};
    selected = row;
  }
  return selected ?? {};
}

function matchesHash(actual: unknown, expected: string): boolean {
  const normalize = (value: string) => value.toLowerCase().replace(/^0x/, '');
  return typeof actual === 'string' && normalize(actual) === normalize(expected);
}

function checkedApplicationLog(
  value: unknown, hash: string, network: string, view: 'status' | 'detail', blockHash?: string | null,
) {
  const log = asRecord(value);
  // Legacy status replies may omit the transaction ID. They cannot be
  // presented as a verified detail or confused with getapplicationlog(block).
  const ids = ['txid', 'txId', 'transactionHash', 'hash'].filter(key => Object.prototype.hasOwnProperty.call(log, key));
  const blocks = [log.blockhash, log.blockHash].filter(id => id != null);
  const blockOnly = blocks.length > 0 && !ids.some(key => key !== 'hash');
  const missingTx = ids.length === 0 && view === 'detail';
  const legacy = log.executions === undefined && (nonEmptyString(log.vmstate) || nonEmptyString(log.vmState));
  if (blockOnly || missingTx || ids.some(key => !matchesHash(log[key], hash))
    || (blockHash && blocks.some(id => !matchesHash(id, blockHash)))
    || (log.network != null && log.network !== network) || (log.chain != null && log.chain !== 'n3')
    || log.error != null || log.success === false || log.ok === false
    || (!Array.isArray(log.executions) && !legacy)) {
    throw new NetworkError('The node did not provide a matching N3 transaction application log.');
  }
  return log;
}

function applicationLogSummary(log: Record<string, unknown>, network: string, hash: string) {
  const raw = Array.isArray(log.executions) ? log.executions : [log];
  const executions = Array.from(raw, (value, executionIndex) => {
    const row = asRecord(value);
    return {
      executionIndex,
      trigger: executionTrigger(row),
      vmstate: executionState(row),
      gasconsumed: consumedGas(row),
      exception: nonEmptyString(row.exception),
      notificationCount: Array.isArray(row.notifications) ? row.notifications.length : null,
    };
  });
  return {
    view: 'summary-v1', chain: 'n3', network, txid: hash, executionCount: executions.length,
    notificationCount: executions.reduce<number | null>((total, row) =>
      total == null || row.notificationCount == null ? null : total + row.notificationCount, 0),
    executions,
  };
}

// Stateless HTTP requests have distinct service instances. Only share
// within one listener and ordered RPC list; keep isolated services local.
function transactionScope(service: N3StatusService, network: string, hash: string, publicReads?: object) {
  const urls = publicReads && service.getRpcUrls?.();
  return {
    owner: publicReads && urls?.length ? publicReads : service,
    key: JSON.stringify(['transaction', network, hash.toLowerCase(), urls]),
    urls,
  };
}

// The status path reads after observing inclusion. Do not satisfy it with a
// possibly older detail request. Summary and full detail can share one RPC.
export async function readApplicationLogDetail(
  service: N3StatusService, network: string, hash: string, summaryOnly: boolean, publicReads?: object,
) {
  const selected = service.getNetwork?.();
  if (selected && selected !== network) throw new NetworkError('Mismatched N3 application log network');
  const scope = transactionScope(service, network, hash, publicReads);
  const flight = beginPublicRead(scope.owner, scope.key + '/application-log', async () => {
    const value = await withTransactionNetwork(() => service.enrichApplicationLog
      ? service.getApplicationLog(hash, { enrichNotifications: false })
      : service.getApplicationLog(hash));
    const raw = checkedApplicationLog(value, hash, network, 'detail');
    let enriched: Record<string, unknown> | undefined;
    return { raw, detail: () => enriched ??= service.enrichApplicationLog?.(raw) ?? raw };
  });
  const result = await waitForExplorerRead(flight.result);
  checkExplorerCancellation();
  if (summaryOnly) return applicationLogSummary(result.raw, network, hash);
  const detail = result.detail();
  return flight.subscribers > 1 ? structuredClone(detail) : detail;
}

export function readPublicTransaction(
  service: N3StatusService, network: string, hash: string, view: 'status' | 'detail',
  scope = transactionScope(service, network, hash),
) {
  const read = () => withTransactionNetwork(() => service.getTransaction(hash));
  return waitForExplorerRead(readOnce(scope.owner, scope.key, read, view === 'detail'));
}

function checkedTransaction(value: unknown, hash: string, network: string) {
  checkExplorerCancellation();
  const tx = asRecord(value);
  if (tx.hash == null && tx.txid == null) throw new Error('Node omitted the transaction hash');
  if (tx.error != null || tx.ok === false || tx.success === false) throw new Error('Node returned a transaction error');
  if ([tx.hash, tx.txid, tx.txId, tx.transactionHash].some(id => id != null && !matchesHash(id, hash))) {
    throw new Error('Node returned a different transaction hash');
  }
  if ((tx.network != null && tx.network !== network) || (tx.chain != null && tx.chain !== 'n3')) {
    throw new Error('Mismatched N3 transaction network');
  }
  return tx;
}

export async function readTransactionDetail(
  service: N3StatusService, network: string, hash: string, publicReads?: object,
) {
  const selected = service.getNetwork?.();
  if (selected && selected !== network) throw new Error('Mismatched N3 transaction network');
  const scope = transactionScope(service, network, hash, publicReads);
  return checkedTransaction(await readPublicTransaction(service, network, hash, 'detail', scope), hash, network);
}

// A header identifies an immutable height even when another block arrives
// between RPCs. Share only unfinished reads of that exact block. Never
// replace an unavailable or contradictory header with a moving-tip estimate.
async function readHeaderHeight(
  service: N3StatusService, scope: ReturnType<typeof transactionScope>, network: string, blockHash: string,
): Promise<number | null> {
  const key = JSON.stringify(['transaction-header', network, blockHash.toLowerCase(), scope.urls]);
  try {
    const read = () => withTransactionNetwork(() => service.getBlockHeader!(blockHash));
    const header = asRecord(await readOnce(scope.owner, key, read));
    const height = nonNegativeInteger(header.index);
    if (height === null || height > 0xffffffff || !matchesHash(header.hash, blockHash)
      || (header.network != null && header.network !== network) || (header.chain != null && header.chain !== 'n3')
      || header.error != null || header.success === false || header.ok === false
      || [header.blockhash, header.blockHash].some(id => id != null && !matchesHash(id, blockHash))
      || [header.blockindex, header.blockIndex].some(n => n != null && nonNegativeInteger(n) !== height)) return null;
    return height;
  } catch {
    return null;
  }
}

async function readLegacyHeight(service: N3StatusService, owner: object, lookup: string, confirmations: number): Promise<number | null> {
  if (!confirmations) return null;
  try {
    const read = () => withTransactionNetwork(() => service.getBlockCount());
    const count = nonNegativeInteger(await readOnce(owner, lookup + '/tip/' + confirmations, read));
    return count !== null && count >= confirmations ? count - confirmations : null;
  } catch {
    return null;
  }
}

export async function handleN3TransactionStatus(
  input: Record<string, unknown>,
  service: N3StatusService,
  publicReads?: object,
): Promise<unknown> {
  try {
    const args = input ?? {};
    const hash = validateHash(String(args.hash ?? args.txid ?? ''));
    const selected = service.getNetwork?.();
    const network = validateNetwork(typeof args.network === 'string' ? args.network : selected);
    if (selected && selected !== network) throw new Error('Mismatched N3 transaction network');

    const scope = transactionScope(service, network, hash, publicReads);
    let raw: unknown;
    try {
      raw = await readPublicTransaction(service, network, hash, 'status', scope);
    } catch (error) {
      checkExplorerCancellation();
      const message = errorMessageOf(error);
      if (!UNKNOWN_TRANSACTION_PATTERN.test(message)) {
        throw error;
      }
      return createSuccessResponse({
        chain: 'n3',
        network,
        hash,
        status: 'unknown' as N3TransactionStatus,
        succeeded: null,
        confirmations: 0,
        blockNumber: null,
        blockHash: null,
        vmState: null,
        gasConsumed: null,
        exception: null,
      });
    }

    const transaction = checkedTransaction(raw, hash, network);
    const rawHash = transaction.blockhash ?? transaction.blockHash;
    const blockHash = rawHash == null ? null : validateHash(rawHash as string);
    const rawHeight = transaction.blockindex ?? transaction.blockIndex;
    const directHeight = nonNegativeInteger(rawHeight);
    const confirmations = nonNegativeInteger(transaction.confirmations);

    if ((blockHash && transaction.blockHash != null && !matchesHash(transaction.blockHash, blockHash))
      || (rawHeight != null && (directHeight === null || directHeight > 0xffffffff))
      || (transaction.blockIndex != null && nonNegativeInteger(transaction.blockIndex) !== directHeight)
      || (transaction.confirmations != null && confirmations === null)) {
      throw new Error('Node returned malformed inclusion evidence');
    }
    if (!blockHash && directHeight === null && !confirmations) {
      // Relayed and sitting in the mempool: there is no execution to report yet.
      return createSuccessResponse({
        chain: 'n3',
        network,
        hash,
        status: 'pending' as N3TransactionStatus,
        succeeded: null,
        confirmations: 0,
        blockNumber: null,
        blockHash: null,
        vmState: null,
        gasConsumed: null,
        exception: null,
      });
    }

    // Prefer a height bound to the transaction. A separately sampled tip
    // can advance after the confirmation count was read.
    const lookup = scope.key + '/' + (blockHash ?? directHeight ?? '');
    const height = directHeight ?? (blockHash && service.getBlockHeader
      ? readHeaderHeight(service, scope, network, blockHash)
      : readLegacyHeight(service, scope.owner, lookup, confirmations ?? 0));

    let vmState: string | null = null;
    let gasConsumed: string | null = null;
    let exception: string | null = null;
    let succeeded: boolean | null = null;
    let applicationLogError: string | undefined;

    try {
      const read = () => withTransactionNetwork(() => service.getApplicationLog(hash, { enrichNotifications: false }));
      const rawLog = await waitForExplorerRead(readOnce(scope.owner, lookup + '/log', read));
      const log = checkedApplicationLog(rawLog, hash, network, 'status', blockHash);
      const execution = selectExecution(log);
      vmState = executionState(execution);
      gasConsumed = consumedGas(execution);
      exception = nonEmptyString(execution.exception);
      const flags = vmState?.toUpperCase().split(',').map(flag => flag.trim()) ?? [];
      const terminal = flags.filter(flag => flag !== 'BREAK');
      if (terminal.length === 1 && terminal[0] === 'FAULT') succeeded = false;
      if (terminal.length === 1 && terminal[0] === 'HALT') succeeded = true;
    } catch {
      checkExplorerCancellation();
      // Confirmed on chain, outcome unreadable. Reporting `false` here would
      // invent a failure; reporting `true` would hide one.
      applicationLogError = 'Application log unavailable';
    }

    const blockNumber = typeof height === 'number' ? height : await waitForExplorerRead(height);
    checkExplorerCancellation();
    return createSuccessResponse({
      chain: 'n3',
      network,
      hash,
      status: 'confirmed' as N3TransactionStatus,
      succeeded,
      confirmations: confirmations || null,
      blockNumber,
      blockHash,
      vmState,
      gasConsumed,
      exception,
      ...(applicationLogError === undefined ? {} : { applicationLogError }),
    });
  } catch (error) {
    return handleError(error);
  }
}
