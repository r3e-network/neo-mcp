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
import { validateHash, validateNetwork } from '../utils/validation';
import { checkExplorerCancellation } from '../contracts/explorer-read';
import { readOnce } from './n3-public-read';

/** Minimal surface this handler needs, so tests can supply a stub. */
export interface N3StatusService {
  getTransaction(txid: string): Promise<unknown>;
  getNetwork?(): string;
  getRpcUrls?(): readonly string[];
  getApplicationLog(txid: string, options?: { enrichNotifications?: boolean }): Promise<unknown>;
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

/**
 * Picks the Application-trigger execution when present. Verification executions
 * exist on some transactions and carry their own VM state, which is not the
 * outcome a caller asking "did my transfer work?" means.
 */
function selectExecution(applicationLog: unknown): Record<string, unknown> {
  const executions = asRecord(applicationLog).executions;
  if (!Array.isArray(executions) || executions.length === 0) {
    const flat = asRecord(applicationLog);
    return flat.trigger && String(flat.trigger).trim().toLowerCase() !== 'application' ? {} : flat;
  }
  const application = executions
    .map(asRecord)
    .filter((execution) => String(execution.trigger ?? '').trim().toLowerCase() === 'application');
  // Legacy single-execution logs omit the trigger.
  const first = asRecord(executions[0]);
  if (application.length === 1) return application[0];
  return executions.length === 1 && first.trigger == null ? first : {};
}

function assertIdentity(actual: unknown, expected: string): void {
  if (actual == null) return;
  const normalize = (value: string) => value.toLowerCase().replace(/^0x/, '');
  if (typeof actual !== 'string' || normalize(actual) !== normalize(expected)) {
    throw new Error('Node returned a different transaction hash');
  }
}

// Stateless HTTP requests have distinct service instances. Only share
// within one listener and ordered RPC list; keep isolated services local.
function transactionScope(service: N3StatusService, network: string, hash: string, publicReads?: object) {
  const urls = publicReads && service.getRpcUrls?.();
  return {
    owner: publicReads && urls?.length ? publicReads : service,
    key: JSON.stringify(['transaction', network, hash.toLowerCase(), urls]),
  };
}

export function readPublicTransaction(
  service: N3StatusService, network: string, hash: string, view: 'status' | 'detail',
  scope = transactionScope(service, network, hash),
) {
  return readOnce(scope.owner, scope.key, () => service.getTransaction(hash), view === 'detail');
}

function checkedTransaction(value: unknown, hash: string, network: string) {
  checkExplorerCancellation();
  const tx = asRecord(value);
  if (tx.hash == null && tx.txid == null) throw new Error('Node omitted the transaction hash');
  assertIdentity(tx.hash, hash);
  assertIdentity(tx.txid, hash);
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

async function readHeight(service: N3StatusService, owner: object, lookup: string, confirmations: number): Promise<number | null> {
  if (!confirmations) return null;
  try {
    const count = nonNegativeInteger(await readOnce(owner, lookup + '/tip/' + confirmations, () => service.getBlockCount()));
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

    if (!blockHash && directHeight === null && !confirmations) {
      if (rawHeight != null || (transaction.confirmations != null && confirmations === null)) {
        throw new Error('Node returned malformed inclusion evidence');
      }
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
    const height = directHeight ?? readHeight(service, scope.owner, lookup, confirmations ?? 0);

    let vmState: string | null = null;
    let gasConsumed: string | null = null;
    let exception: string | null = null;
    let succeeded: boolean | null = null;
    let applicationLogError: string | undefined;

    try {
      const log = asRecord(await readOnce(scope.owner, lookup + '/log',
        () => service.getApplicationLog(hash, { enrichNotifications: false })));
      assertIdentity(log.txid, hash);
      const execution = selectExecution(log);
      vmState = nonEmptyString(execution.vmstate) ?? nonEmptyString(execution.vmState);
      gasConsumed = nonEmptyString(execution.gasconsumed) ?? nonEmptyString(execution.gasConsumed);
      exception = nonEmptyString(execution.exception);
      const flags = vmState?.toUpperCase().split(',').map(flag => flag.trim()) ?? [];
      if (flags.includes('FAULT')) succeeded = false;
      else if (flags.includes('HALT')) succeeded = true;
    } catch (error) {
      // Confirmed on chain, outcome unreadable. Reporting `false` here would
      // invent a failure; reporting `true` would hide one.
      applicationLogError = 'Application log unavailable';
    }

    const blockNumber = await height;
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
