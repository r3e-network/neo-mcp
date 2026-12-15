/**
 * Contract for the Neo N3 half of the unified `get_transaction_status` tool.
 *
 * Neo N3 has no single RPC that answers "did this transaction succeed?".
 * `getrawtransaction` says whether it was relayed and how deeply it is buried;
 * only the application log says whether the VM halted or faulted. A caller that
 * reads confirmations alone will report a reverted transaction as a success, so
 * this handler composes both — and these tests pin what happens when only one of
 * them is available.
 *
 * The service is a stub: no sockets, no timers, deterministic by construction.
 */

import { getEventListeners } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { withExplorerSignal } from '../src/contracts/explorer-read';
import { handleN3TransactionStatus, readTransactionDetail } from '../src/handlers/n3-transaction-status';

interface StubCalls {
  getTransaction: string[];
  getApplicationLog: string[];
  getBlockCount: number;
}

interface StubOptions {
  transaction?: unknown | (() => never);
  applicationLog?: unknown | (() => never);
  blockCount?: number;
}

function serviceStub(options: StubOptions): { service: any; calls: StubCalls } {
  const calls: StubCalls = { getTransaction: [], getApplicationLog: [], getBlockCount: 0 };
  const service = {
    async getTransaction(txid: string) {
      calls.getTransaction.push(txid);
      if (typeof options.transaction === 'function') {
        return (options.transaction as () => never)();
      }
      return options.transaction;
    },
    async getApplicationLog(txid: string) {
      calls.getApplicationLog.push(txid);
      if (typeof options.applicationLog === 'function') {
        return (options.applicationLog as () => never)();
      }
      return options.applicationLog;
    },
    async getBlockCount() {
      calls.getBlockCount += 1;
      if (options.blockCount === undefined) {
        throw new Error('getBlockCount was not expected in this test');
      }
      return options.blockCount;
    },
  };
  return { service, calls };
}

function resultOf(response: unknown): Record<string, unknown> {
  const envelope = response as { result?: unknown; error?: { message?: string } };
  expect(envelope.error).toBeUndefined();
  return envelope.result as Record<string, unknown>;
}

function errorTextOf(response: unknown): string {
  const envelope = response as { result?: unknown; error?: { message?: string } };
  expect(envelope.result).toBeUndefined();
  expect(typeof envelope.error?.message).toBe('string');
  return envelope.error?.message ?? '';
}

const HASH = '0x7da6ae7ff9d0b7af3d32f3a2feb2aa96c2a27ef8b651f9a132cfaad6ef20724c';
const BLOCK_HASH = '0x0c1f4c4a2ae4c5d5b8fbc61c2fbb1c11c9c8e0a6b0f0e5b9e3fa9d6b0d7c2a11';

describe('handleN3TransactionStatus', () => {
  it('composes confirmations and VM state for a successful transaction', async () => {
    const { service, calls } = serviceStub({
      transaction: { hash: HASH, blockhash: BLOCK_HASH, confirmations: 11, sender: 'NRxLm2j5cKHXVQ7oGYaHfCcs4WSMc2fgXY' },
      applicationLog: {
        txid: HASH,
        executions: [{ trigger: 'Application', vmstate: 'HALT', gasconsumed: '1234567', stack: [] }],
      },
      blockCount: 1000,
    });

    const result = resultOf(await handleN3TransactionStatus({ hash: HASH }, service));

    expect(result).toMatchObject({
      chain: 'n3',
      hash: HASH,
      status: 'confirmed',
      succeeded: true,
      confirmations: 11,
      blockHash: BLOCK_HASH,
      vmState: 'HALT',
      gasConsumed: '1234567',
    });
    expect(result.exception).toBeNull();
    expect(calls.getTransaction).toEqual([HASH]);
    expect(calls.getApplicationLog).toEqual([HASH]);
  });

  it('derives a block height from the chain tip and confirmations', async () => {
    const { service, calls } = serviceStub({
      transaction: { hash: HASH, blockhash: BLOCK_HASH, confirmations: 11 },
      applicationLog: { executions: [{ vmstate: 'HALT', gasconsumed: '10' }] },
      blockCount: 1000,
    });

    const result = resultOf(await handleN3TransactionStatus({ hash: HASH }, service));

    // Tip index is blockCount - 1 = 999; a transaction with 11 confirmations
    // sits 10 blocks below the tip.
    expect(result.blockNumber).toBe(989);
    expect(calls.getBlockCount).toBe(1);
  });

  it('reports a faulted transaction as confirmed but unsuccessful', async () => {
    const { service } = serviceStub({
      transaction: { hash: HASH, blockhash: BLOCK_HASH, confirmations: 3 },
      applicationLog: {
        executions: [{ vmstate: 'FAULT', gasconsumed: '999', exception: 'Insufficient balance' }],
      },
      blockCount: 100,
    });

    const result = resultOf(await handleN3TransactionStatus({ hash: HASH }, service));

    expect(result).toMatchObject({
      status: 'confirmed',
      succeeded: false,
      vmState: 'FAULT',
      exception: 'Insufficient balance',
    });
  });

  it('reports a relayed but unconfirmed transaction as pending', async () => {
    const { service, calls } = serviceStub({
      transaction: { hash: HASH, confirmations: 0 },
    });

    const result = resultOf(await handleN3TransactionStatus({ hash: HASH }, service));

    expect(result).toMatchObject({
      status: 'pending',
      succeeded: null,
      confirmations: 0,
    });
    expect(result.vmState).toBeNull();
    // A mempool transaction has no application log; asking for one would only
    // produce a misleading error.
    expect(calls.getApplicationLog).toEqual([]);
    expect(calls.getBlockCount).toBe(0);
  });

  it('reports an unrelayed hash as unknown rather than failing', async () => {
    const { service, calls } = serviceStub({
      transaction: () => {
        throw new Error('Failed to get transaction 0x…: Unknown transaction');
      },
    });

    const result = resultOf(await handleN3TransactionStatus({ hash: HASH }, service));

    expect(result).toMatchObject({
      status: 'unknown',
      succeeded: null,
      confirmations: 0,
    });
    expect(calls.getApplicationLog).toEqual([]);
  });

  it('surfaces a genuine RPC failure instead of calling it unknown', async () => {
    const { service } = serviceStub({
      transaction: () => {
        throw new Error('Failed to get transaction: connect ECONNREFUSED 127.0.0.1:10332');
      },
    });

    // Surfaced as an error envelope (`handleError` rewrites connection faults
    // into an actionable message) rather than as a `status: 'unknown'` result,
    // which would tell a caller the transaction does not exist.
    expect(errorTextOf(await handleN3TransactionStatus({ hash: HASH }, service))).toMatch(/could not connect/i);
  });

  it('leaves success undetermined when the application log is unavailable', async () => {
    const { service } = serviceStub({
      transaction: { hash: HASH, blockhash: BLOCK_HASH, confirmations: 5 },
      applicationLog: () => {
        throw new Error('Failed to get application log for 0x…: rpc timeout');
      },
      blockCount: 50,
    });

    const result = resultOf(await handleN3TransactionStatus({ hash: HASH }, service));

    expect(result).toMatchObject({ status: 'confirmed', confirmations: 5 });
    // Neither true nor false: the chain accepted the transaction, but whether
    // the script halted is unknown, and guessing would be worse than saying so.
    expect(result.succeeded).toBeNull();
    expect(result.applicationLogError).toBe('Application log unavailable');
  });

  it('tolerates a transaction confirmed without a reachable chain tip', async () => {
    const { service } = serviceStub({
      transaction: { hash: HASH, blockhash: BLOCK_HASH, confirmations: 7 },
      applicationLog: { executions: [{ vmstate: 'HALT', gasconsumed: '5' }] },
    });

    const result = resultOf(await handleN3TransactionStatus({ hash: HASH }, service));

    expect(result).toMatchObject({ status: 'confirmed', succeeded: true, confirmations: 7 });
    expect(result.blockNumber).toBeNull();
  });

  it('rejects a malformed hash without touching the service', async () => {
    const { service, calls } = serviceStub({});

    expect(errorTextOf(await handleN3TransactionStatus({ hash: 'nope' }, service))).toMatch(/hash/i);
    expect(calls.getTransaction).toEqual([]);
  });
});

describe('transaction execution evidence', () => {
  const transaction = { hash: HASH, blockhash: BLOCK_HASH, confirmations: 3 };
  it.each([
    [[{ trigger: 'Verification', vmstate: 'HALT' }, { trigger: 'Application', vmstate: 'FAULT' }], false],
    [[{ trigger: 'Verification', vmstate: 'HALT' }], null],
    [[{ vmstate: 'NONE' }], null],
    [[{ vmstate: 'HALT, BREAK' }], true],
    [[{ trigger: ' APPLICATION ', vmstate: 'HALT, BREAK', vmState: 'break, halt' }], true],
    [[{ vmstate: 'HALT, FAULT' }], null],
    [[{ vmstate: 'HALT, unknown' }], null],
    [[{ trigger: 'Application', vmstate: 'HALT' }, { trigger: 'application', vmstate: 'FAULT' }], null],
  ] as const)('uses application evidence for %j', async (executions, expected) => {
    const { service } = serviceStub({ transaction, applicationLog: { executions } });
    expect(resultOf(await handleN3TransactionStatus({ hash: HASH }, service)).succeeded).toBe(expected);
  });

  it('uses the supplied height and rejects an unrelated log', async () => {
    const { service, calls } = serviceStub({ transaction: { ...transaction, blockindex: '103' },
      applicationLog: { txid: BLOCK_HASH, executions: [{ vmstate: 'HALT' }] } });
    expect(resultOf(await handleN3TransactionStatus({ hash: HASH }, service))).toMatchObject({
      status: 'confirmed', blockNumber: 103, succeeded: null, applicationLogError: 'Application log unavailable',
    });
    expect(calls.getBlockCount).toBe(0);
  });

  it('starts independent reads concurrently', async () => {
    const { service, calls } = serviceStub({ transaction, applicationLog: { vmstate: 'HALT' } });
    let release!: (n: number) => void;
    service.getBlockCount = () => new Promise<number>(resolve => { release = resolve; });
    const pending = handleN3TransactionStatus({ hash: HASH }, service);
    await Promise.resolve();
    expect(calls.getApplicationLog).toEqual([HASH]);
    release(10);
    expect(resultOf(await pending)).toMatchObject({ blockNumber: 7, succeeded: true });
  });

  it.each(['Method not found', 'Invalid params', 'Endpoint does not exist'])('surfaces node failures (%s)', async message => {
    const { service } = serviceStub({ transaction: () => { throw new Error(message); } });
    expect(errorTextOf(await handleN3TransactionStatus({ hash: HASH }, service))).toBeTruthy();
  });
});

describe('Neo N3 partial responses', () => {
  it('reports inclusion at genesis without inventing zero confirmations', async () => {
    const { service } = serviceStub({ transaction: { hash: HASH, blockIndex: 0 },
      applicationLog: { txid: HASH, vmstate: 'HALT' } });
    expect(resultOf(await handleN3TransactionStatus({ hash: HASH }, service))).toMatchObject({
      status: 'confirmed', blockNumber: 0, blockHash: null, succeeded: true, confirmations: null,
    });
  });

  it.each([{ unrelated: true }, { hash: HASH, txid: BLOCK_HASH }, { hash: HASH, blockhash: ' ' }])(
    'rejects incomplete or conflicting transaction evidence: %j', async transaction => {
      const { service } = serviceStub({ transaction });
      expect(errorTextOf(await handleN3TransactionStatus({ hash: HASH }, service))).toBeTruthy();
    },
  );

  it('keeps a known inclusion when the node omits its block hash', async () => {
    const { service } = serviceStub({ transaction: { hash: HASH, confirmations: 2 }, blockCount: 100 });
    expect(resultOf(await handleN3TransactionStatus({ hash: HASH }, service))).toMatchObject({
      status: 'confirmed', blockNumber: 98, succeeded: null, confirmations: 2,
    });
  });
});

describe('concurrent public N3 status reads', () => {
  const options = {
    transaction: { hash: HASH, confirmations: 3 },
    applicationLog: { txid: HASH, executions: [{ trigger: 'Application', vmstate: 'FAULT', gasconsumed: '12345' }] },
    blockCount: 100,
  };

  it('joins details, logs and tips across new services only for matching listeners, RPC order and networks', async () => {
    const { service, calls } = serviceStub(options);
    const listener = {};
    const fresh = (urls = ['node-a', 'node-b']) => ({ ...service, getRpcUrls: () => urls });
    const detail = () => readTransactionDetail(fresh(), 'mainnet', HASH, listener);
    const read = (scope = listener, urls?: string[], network = 'mainnet') =>
      handleN3TransactionStatus({ hash: HASH, network }, fresh(urls), scope);
    const [first, other, status, again] = await Promise.all([
      detail(), detail(), read(), read(), read({}), read(listener, ['node-b', 'node-a']), read(listener, undefined, 'testnet'),
    ]);
    expect(first).toEqual(options.transaction);
    expect(other).toEqual(first);
    expect(other).not.toBe(first);
    expect(resultOf(status)).toMatchObject({ blockNumber: 97, succeeded: false });
    expect(again).toEqual(status);
    expect(calls.getTransaction).toHaveLength(4);
    expect(calls.getApplicationLog).toHaveLength(4);
    expect(calls.getBlockCount).toBe(4);
    await read();
    expect(calls.getTransaction).toHaveLength(5);
    expect(calls.getApplicationLog).toHaveLength(5);
    expect(calls.getBlockCount).toBe(5);
    await Promise.all([read(listener, []), read(listener, [])]);
    expect(calls.getTransaction).toHaveLength(7);
  });

  it('does not publish another caller’s transaction or return a cancelled detail', async () => {
    const { service, calls } = serviceStub(options);
    const controller = new AbortController();
    const cancelled = withExplorerSignal(controller.signal, () => readTransactionDetail(service, 'mainnet', HASH));
    const status = handleN3TransactionStatus({ hash: HASH }, service);
    controller.abort();
    await expect(cancelled).rejects.toThrow();
    expect(resultOf(await status)).toMatchObject({ status: 'confirmed', succeeded: false });
    expect(calls.getTransaction).toHaveLength(1);
    for (const change of [{ hash: BLOCK_HASH }, { hash: [HASH] }, { hash: null }, { txid: BLOCK_HASH },
      { chain: 'neox' }, { network: 'testnet' }]) {
      const mismatch = serviceStub({ transaction: { ...options.transaction, ...change } });
      await expect(readTransactionDetail(mismatch.service, 'mainnet', HASH)).rejects.toThrow();
      expect(errorTextOf(await handleN3TransactionStatus({ hash: HASH }, mismatch.service))).toBeTruthy();
      expect(mismatch.calls.getApplicationLog).toHaveLength(0);
    }
  });

  it('uses the selected service network if omitted and refuses conflicting selections before calling RPC', async () => {
    const { service, calls } = serviceStub(options);
    service.getNetwork = () => 'testnet';
    expect(errorTextOf(await handleN3TransactionStatus({ hash: HASH, network: 'mainnet' }, service))).toBeTruthy();
    expect(calls.getTransaction).toEqual([]);
    expect(resultOf(await handleN3TransactionStatus({ hash: HASH }, service))).toMatchObject({
      network: 'testnet', status: 'confirmed', succeeded: false, blockNumber: 97,
    });
  });

  it('coalesces overlapping lookups only within one network and service, and re-reads after settlement', async () => {
    const { service, calls } = serviceStub(options);
    const other = serviceStub(options);
    const input = { hash: HASH, network: 'mainnet' };
    const [first, second, alternate, independent] = await Promise.all([
      handleN3TransactionStatus(input, service),
      handleN3TransactionStatus({ ...input, hash: HASH.slice(2).toUpperCase() }, service),
      handleN3TransactionStatus({ ...input, network: 'testnet' }, service),
      handleN3TransactionStatus(input, other.service),
    ]);
    expect(resultOf(first)).toMatchObject({ succeeded: false, gasConsumed: '12345' });
    expect(resultOf(second)).toEqual({ ...resultOf(first), hash: '0x' + HASH.slice(2).toUpperCase() });
    expect(resultOf(alternate).network).toBe('testnet');
    expect(resultOf(independent)).toEqual(resultOf(first));
    expect(calls).toEqual({ getTransaction: [HASH, HASH], getApplicationLog: [HASH, HASH], getBlockCount: 2 });
    expect(other.calls.getTransaction).toEqual([HASH]);
    await handleN3TransactionStatus(input, service);
    expect(calls.getTransaction).toHaveLength(3);
    expect(calls.getApplicationLog).toHaveLength(3);
    expect(calls.getBlockCount).toBe(3);
  });

  it('recovers after a shared read fails without caching a missing execution', async () => {
    let failTx = true;
    let failLog = true;
    const { service, calls } = serviceStub({
      transaction: () => { if (failTx) throw new Error('RPC failure'); return options.transaction; },
      applicationLog: () => { if (failLog) throw new Error('No log'); return options.applicationLog; },
      blockCount: 100,
    });
    const read = () => handleN3TransactionStatus({ hash: HASH }, service);
    for (const reply of await Promise.all([read(), read()])) expect(errorTextOf(reply)).toBeTruthy();
    failTx = false;
    for (const reply of await Promise.all([read(), read()])) {
      expect(resultOf(reply)).toMatchObject({ status: 'confirmed', succeeded: null, applicationLogError: 'Application log unavailable' });
    }
    failLog = false;
    expect(resultOf(await read())).toMatchObject({ status: 'confirmed', succeeded: false });
    expect(calls.getTransaction).toHaveLength(3);
    expect(calls.getApplicationLog).toHaveLength(2);
  });

  it.each(['transaction', 'detail', 'log', 'tip', 'log+tip'])(
    'stops waiting for a shared %s without waiting for the underlying RPC', async stage => {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const calls: string[] = [];
      const load = async <T>(name: string, reply: T) => {
        calls.push(name);
        if (stage.includes(name) || (stage === 'detail' && name === 'transaction')) await gate;
        return reply;
      };
      const service = {
        getTransaction: () => load('transaction', options.transaction),
        getApplicationLog: () => load('log', options.applicationLog),
        getBlockCount: () => load('tip', options.blockCount),
      };
      const first = new AbortController();
      const second = new AbortController();
      const read = () => handleN3TransactionStatus({ hash: HASH }, service);
      const leaving = withExplorerSignal(first.signal, () => stage === 'detail'
        ? readTransactionDetail(service, 'mainnet', HASH).catch(error => ({ error })) : read());
      const staying = withExplorerSignal(second.signal, read);
      await nextTurn();
      const pending = ['transaction', 'detail'].includes(stage) ? ['transaction'] : ['transaction', 'tip', 'log'];
      expect(calls).toEqual(pending);
      first.abort();
      const early = await Promise.race([leaving, nextTurn('still waiting')]);
      release();
      expect(early).toMatchObject({ error: expect.anything() });
      expect(resultOf(await staying)).toMatchObject({ status: 'confirmed', blockNumber: 97, succeeded: false });
      expect(calls).toEqual(['transaction', 'tip', 'log']);
      for (const caller of [first, second]) expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0);
    },
  );

  it('does not start follow-up reads for a canceled lookup, or cancel another reader', async () => {
    for (const shared of [false, true]) {
      const { service, calls } = serviceStub(options);
      const controller = new AbortController();
      const read = () => handleN3TransactionStatus({ hash: HASH }, service);
      const first = withExplorerSignal(controller.signal, read);
      const other = shared ? read() : null;
      controller.abort();
      expect(errorTextOf(await first)).toBeTruthy();
      if (other) expect(resultOf(await other)).toMatchObject({ status: 'confirmed', succeeded: false });
      expect(calls.getTransaction).toEqual([HASH]);
      expect(calls.getApplicationLog).toHaveLength(shared ? 1 : 0);
      expect(calls.getBlockCount).toBe(shared ? 1 : 0);
    }
  });
});
