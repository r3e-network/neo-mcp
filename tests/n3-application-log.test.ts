import { getEventListeners } from 'node:events';
import type { ContractService } from '../src/contracts/contract-service';
import { withExplorerSignal } from '../src/contracts/explorer-read';
import { callTool } from '../src/handlers/tool-handler';
import { PUBLIC_TOOLS, resolveRoute } from '../src/registry/tool-registry';
import { NeoNetwork, NeoService } from '../src/services/neo-service';

const hash = '0x' + 'ab'.repeat(32);
const upper = hash.slice(2).toUpperCase();
const other = '0x' + '12'.repeat(32);
const gas = '90071992547409931234567';
const { MAINNET, TESTNET } = NeoNetwork;
const log = {
  txid: hash,
  executions: [
    { trigger: 'Verification', vmstate: 'FAULT', notifications: [], exception: 'verification note' },
    { trigger: 'Application', vmstate: 'HALT', gasconsumed: gas, stack: [{ type: 'Integer', value: '7' }],
      notifications: [{ eventname: 'Transfer', state: { type: 'Array', value: [
        { type: 'Any' }, { type: 'Any' }, { type: 'Integer', value: gas },
      ] } }] },
  ],
};

function client(getApplicationLog: jest.Mock, listener?: object, network = MAINNET,
  urls = ['node-a', 'node-b'], selected = network) {
  const service = {
    getNetwork: () => selected, getRpcUrls: () => urls, getApplicationLog,
    getTransaction: async () => ({ hash, blockhash: other, blockindex: 10 }),
  } as unknown as NeoService;
  return (summaryOnly?: unknown, requested = hash, name = 'get_application_log') => {
    const route = resolveRoute(name, { hash: requested, network, summaryOnly,
      ...(name === 'get_transaction_status' && { chain: 'n3' }) });
    return callTool(route.internalName, route.args, new Map([[network, service]]),
      new Map([[network, {} as ContractService]]), undefined, listener);
  };
}

describe('Neo N3 application logs', () => {
  it('offers a boolean opt-in and keeps the original full route by default', async () => {
    const field = PUBLIC_TOOLS.get_application_log.inputSchema.summaryOnly;
    expect(field.safeParse(undefined).success).toBe(true);
    expect(field.safeParse(true).success).toBe(true);
    expect(field.safeParse('true').success).toBe(false);
    expect(resolveRoute('get_application_log', { hash }).args).toEqual({ txid: hash });
    const get = jest.fn();
    const read = client(get);
    expect((await read('true')).error).toBeDefined();
    expect((await read(false, 'bad hash')).error).toBeDefined();
    expect((await client(get, {}, MAINNET, ['node'], TESTNET)()).error).toBeDefined();
    expect(get).not.toHaveBeenCalled();
  });

  it('uses one raw read and only enriches when a live full reader needs transfers', async () => {
    const service = new NeoService('http://127.0.0.1:1', MAINNET);
    const raw = jest.spyOn(service, 'getApplicationLog').mockResolvedValue(log);
    const enrich = jest.spyOn(service, 'enrichApplicationLog');
    const read = (summaryOnly?: boolean) => callTool('get_application_log', { txid: hash, summaryOnly },
      new Map([[MAINNET, service]]), new Map([[MAINNET, {} as ContractService]]));
    const summary = await read(true);
    expect(raw).toHaveBeenCalledWith(hash, { enrichNotifications: false });
    expect(enrich).not.toHaveBeenCalled();
    expect(summary.result).toEqual({
      view: 'summary-v1', chain: 'n3', network: MAINNET, txid: hash, executionCount: 2, notificationCount: 1,
      executions: [
        { executionIndex: 0, trigger: 'Verification', vmstate: 'FAULT', gasconsumed: null,
          exception: 'verification note', notificationCount: 0 },
        { executionIndex: 1, trigger: 'Application', vmstate: 'HALT', gasconsumed: gas, exception: null,
          notificationCount: 1 },
      ],
    });
    for (const group of [[true, undefined, false], [false, true, false]]) {
      raw.mockClear();
      enrich.mockClear();
      const results = await Promise.all(group.map(read));
      expect(raw).toHaveBeenCalledTimes(1);
      expect(enrich).toHaveBeenCalledTimes(1);
      expect(results[group.indexOf(true)]).toEqual(summary);
      const full = results.filter((_, i) => !group[i]).map(r => r.result as typeof log);
      expect(full[0]).toEqual(full[1]);
      expect(full[0].executions[1].notifications[0]).toMatchObject({ parsed: { amount: gas } });
      expect(full[0].executions[1].notifications).not.toBe(full[1].executions[1].notifications);
      expect(log.executions[1].notifications[0]).not.toHaveProperty('parsed');
    }
  });

  it('preserves execution positions and unknown counts, including legacy flat logs', async () => {
    const get = jest.fn().mockResolvedValueOnce({ txid: upper, executions: [null, { vmState: 'HALT', gasConsumed: 0 }] })
      .mockResolvedValueOnce({ hash, vmstate: 'FAULT', notifications: [] });
    const read = client(get);
    expect((await read(true)).result).toMatchObject({
      executionCount: 2, notificationCount: null, executions: [
        { executionIndex: 0, vmstate: null, notificationCount: null },
        { executionIndex: 1, vmstate: 'HALT', gasconsumed: '0', notificationCount: null },
      ],
    });
    expect((await read(true)).result).toMatchObject({ executionCount: 1, notificationCount: 0,
      executions: [{ executionIndex: 0, vmstate: 'FAULT' }] });
  });

  it('shares by normalized hash, listener, ordered URLs and network, then samples again', async () => {
    const get = jest.fn(async (txid: string) => ({ ...log, txid }));
    const listener = {};
    const [summary, detail] = await Promise.all([
      client(get, listener)(true, upper), client(get, listener)(), client(get, {})(),
      client(get, listener, TESTNET)(), client(get, listener, MAINNET, ['node-b', 'node-a'])(),
      client(get, listener)(true, other), client(get, listener, MAINNET, [])(), client(get, listener, MAINNET, [])(),
    ]);
    expect(summary.result).toMatchObject({ txid: '0x' + upper, executionCount: 2 });
    expect(detail.result).toMatchObject({ txid: '0x' + upper });
    expect(get).toHaveBeenCalledTimes(7);
    expect(get.mock.calls[0][0]).toBe('0x' + upper);
    await client(get, listener)();
    expect(get).toHaveBeenCalledTimes(8);
  });

  it('keeps status bound to its inclusion observation even when a direct lookup is already running', async () => {
    let release!: (value: unknown) => void;
    const get = jest.fn().mockReturnValueOnce(new Promise(resolve => { release = resolve; }))
      .mockResolvedValueOnce({ ...log, blockhash: hash });
    const read = client(get);
    const first = read();
    const status = await read(undefined, hash, 'get_transaction_status');
    expect(status.result).toMatchObject({ status: 'confirmed', succeeded: null, applicationLogError: expect.any(String) });
    release(log);
    expect((await first).result).toEqual(log);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it.each([
    { txid: other }, { txid: [hash] }, { hash: other }, { txId: other }, { transactionHash: other },
    { network: TESTNET }, { chain: 'neox' }, { error: { message: 'offline' } }, { success: false },
    { executions: 'bad', vmstate: 'HALT' },
  ])('refuses contradictory detail or status evidence %j', async change => {
    const read = client(jest.fn().mockResolvedValue({ ...log, ...change }));
    for (const result of await Promise.all([read(), read(true)])) {
      expect(result.error).toBeDefined();
      expect(result.result).toBeUndefined();
    }
    expect((await read(undefined, hash, 'get_transaction_status')).result).toMatchObject({
      status: 'confirmed', succeeded: null, vmState: null, gasConsumed: null, applicationLogError: expect.any(String),
    });
  });

  it('requires identity for details, distinguishes legacy status from a block receipt and retries failures', async () => {
    const legacy = { executions: [{ vmstate: 'HALT' }] };
    const get = jest.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(legacy)
      .mockResolvedValueOnce(legacy).mockResolvedValueOnce({ ...legacy, blockhash: other })
      .mockResolvedValueOnce({ ...legacy, blockhash: hash, hash }).mockResolvedValueOnce(log);
    const read = client(get);
    const errors = await Promise.all([read(true), read()]);
    expect(errors.every(reply => reply.error)).toBe(true);
    expect(get).toHaveBeenCalledTimes(1);
    expect((await read()).error).toBeDefined();
    expect((await read(undefined, hash, 'get_transaction_status')).result).toMatchObject({ succeeded: true });
    expect((await read(undefined, hash, 'get_transaction_status')).result).toMatchObject({ succeeded: null });
    expect((await read()).error).toBeDefined();
    expect((await read()).result).toEqual(log);
  });

  it.each([
    { vmstate: 'HALT', vmState: 'FAULT' },
    { vmstate: 'FAULT', vmState: 'HALT' },
    { vmstate: ['FAULT'], vmState: 'HALT' },
    { trigger: ['Application'], vmstate: 'HALT' },
    { trigger: false, vmstate: 'HALT' },
    { trigger: null, vmstate: 'HALT' },
    { trigger: ' ', vmstate: 'HALT' },
  ])('does not infer outcomes from contradictory aliases or invalid triggers %j', async row => {
    for (const raw of [{ txid: hash, executions: [row] }, { txid: hash, ...row }]) {
      const read = client(jest.fn().mockResolvedValue(raw));
      expect((await read(undefined, hash, 'get_transaction_status')).result).toMatchObject({
        status: 'confirmed', blockNumber: 10, succeeded: null, vmState: null,
      });
      expect((await read(true)).result).toMatchObject({ executions: [{ executionIndex: 0, vmstate: null }] });
      expect((await read()).result).toEqual(raw);
    }
  });

  it('does not infer a successful execution from a top-level HALT when the execution array is empty', async () => {
    const read = client(jest.fn().mockResolvedValue({ txid: hash, executions: [], vmstate: 'HALT' }));
    expect((await read(undefined, hash, 'get_transaction_status')).result).toMatchObject({ succeeded: null });
    expect((await read(true)).result).toMatchObject({ executionCount: 0, executions: [] });
  });

  it('releases canceled readers immediately and keeps a remaining reader alive', async () => {
    let release!: (value: unknown) => void;
    const get = jest.fn(() => new Promise(resolve => { release = resolve; }));
    const read = client(get);
    const first = new AbortController();
    const second = new AbortController();
    const leaving = withExplorerSignal(first.signal, () => read());
    const staying = withExplorerSignal(second.signal, () => read(true));
    first.abort();
    expect((await leaving).error).toBeDefined();
    expect((await withExplorerSignal(first.signal, () => read())).error).toBeDefined();
    expect(getEventListeners(first.signal, 'abort')).toHaveLength(0);
    release(log);
    expect((await staying).result).toMatchObject({ executionCount: 2 });
    expect(getEventListeners(second.signal, 'abort')).toHaveLength(0);
    expect(get).toHaveBeenCalledTimes(1);
  });
});
