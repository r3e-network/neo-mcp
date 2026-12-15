import { withExplorerSignal } from '../src/contracts/explorer-read';
import { handleN3TransactionStatus } from '../src/handlers/n3-transaction-status';
import { NeoService, NeoNetwork, NEO_NETWORK_MAGIC } from '../src/services/neo-service';

const hash = '0x' + 'ab'.repeat(32);
const other = '0x' + 'cd'.repeat(32);
const block = '0x' + 'ef'.repeat(32);
const network = 'mainnet';
const receipt = { hash, network };

function fixture(overrides: Record<string, unknown> = {}) {
  return {
    getTransaction: async (id: string) => ({ hash: id, blockhash: block, confirmations: 11, ...overrides }),
    getApplicationLog: jest.fn(async (id: string) => ({
      txid: id, executions: [{ trigger: 'Application', vmstate: id === hash ? 'HALT' : 'FAULT' }],
    })),
    getBlockCount: jest.fn(async () => 1001), // A block mined since the transaction was read.
    getBlockHeader: jest.fn(async (id: string): Promise<unknown> => ({ hash: id, index: 989 })),
  };
}

describe('N3 transaction heights anchored to the inclusion block', () => {
  afterEach(() => jest.restoreAllMocks());

  it('joins only overlapping header reads on the same block, listener, endpoints and network', async () => {
    const service = fixture();
    const listener = {};
    const read = (id: string, scope = listener, urls = ['a', 'b'], net = network) =>
      handleN3TransactionStatus({ hash: id, network: net }, { ...service, getRpcUrls: () => urls }, scope);
    const [first, second] = await Promise.all([
      read(hash), read(other), read(hash, {}), read(hash, listener, ['b', 'a']), read(hash, listener, ['a', 'b'], 'testnet'),
    ]);
    expect(first).toMatchObject({ result: { hash, blockNumber: 989, succeeded: true, confirmations: 11 } });
    expect(second).toMatchObject({ result: { hash: other, blockNumber: 989, succeeded: false } });
    expect(service.getBlockHeader.mock.calls).toEqual([[block], [block], [block], [block]]);
    expect(service.getBlockCount).not.toHaveBeenCalled();
    await read(other);
    expect(service.getBlockHeader).toHaveBeenCalledTimes(5);
  });

  it('isolates different blocks even for the same confirmation count', async () => {
    const service = fixture();
    service.getBlockHeader.mockImplementation(async id => ({ hash: id, index: id === block ? 120 : 124 }));
    const read = (id: string) => handleN3TransactionStatus({ hash: id, network }, {
      ...service, getRpcUrls: () => ['node'], getTransaction: async () => ({ hash: id, blockhash: id === hash ? block : other }),
    }, service);
    const [first, second] = await Promise.all([read(hash), read(other)]);
    expect(first).toMatchObject({ result: { blockNumber: 120, confirmations: null } });
    expect(second).toMatchObject({ result: { blockNumber: 124, confirmations: null } });
    expect(service.getBlockHeader).toHaveBeenCalledTimes(2);
  });

  it('keeps direct height zero and matching aliases without another RPC', async () => {
    const service = fixture({ blockHash: block.slice(2).toUpperCase(), blockindex: 0, blockIndex: '0' });
    await expect(handleN3TransactionStatus(receipt, service)).resolves.toMatchObject({
      result: { blockNumber: 0, status: 'confirmed', succeeded: true },
    });
    expect(service.getBlockHeader).not.toHaveBeenCalled();
    expect(service.getBlockCount).not.toHaveBeenCalled();
  });

  it.each([{ blockHash: other }, { blockindex: 1, blockIndex: 2 }, { blockindex: '7.5' },
    { blockIndex: 4294967296 }, { confirmations: -1 }, { txId: other }, { error: 'unavailable' }])(
    'does not turn conflicting inclusion metadata into success (%j)', async change => {
      const service = fixture(change);
      await expect(handleN3TransactionStatus(receipt, service)).resolves.toMatchObject({ error: expect.anything() });
      expect(service.getApplicationLog).not.toHaveBeenCalled();
      expect(service.getBlockHeader).not.toHaveBeenCalled();
    },
  );

  it.each([{ hash: other }, { hash: null }, { chain: 'neox' }, { network: 'testnet' },
    { index: 4294967296 }, { index: -1 }, { index: true }, { index: '10.3' }, { blockIndex: 1 },
    { blockhash: other }, { error: {} }, { success: false }, { ok: false }])(
    'leaves height unknown for an unusable header and retries on the next call (%j)', async change => {
      const service = fixture();
      service.getBlockHeader.mockResolvedValueOnce({ hash: block, index: 989, ...change })
        .mockRejectedValueOnce(new Error('timed out')).mockResolvedValueOnce({ hash: block.slice(2).toUpperCase(), index: '0' });
      for (const expected of [null, null, 0]) {
        await expect(handleN3TransactionStatus(receipt, service)).resolves.toMatchObject({
          result: { blockNumber: expected, blockHash: block, status: 'confirmed', succeeded: true, confirmations: 11 },
        });
      }
      expect(service.getBlockCount).not.toHaveBeenCalled();
    },
  );

  it('allows one reader to cancel while a sibling waits on a shared header', async () => {
    const service = fixture();
    let release!: (value: unknown) => void;
    service.getBlockHeader.mockReturnValue(new Promise(resolve => { release = resolve; }));
    const controller = new AbortController();
    const pending = withExplorerSignal(controller.signal, () => handleN3TransactionStatus(receipt, service));
    const sibling = handleN3TransactionStatus({ hash: other, network }, service);
    await new Promise<void>(resolve => setImmediate(resolve));
    controller.abort();
    try {
      await expect(pending).resolves.toMatchObject({ error: expect.anything() });
    } finally {
      release({ hash: block, index: 989 });
    }
    await expect(sibling).resolves.toMatchObject({ result: { blockNumber: 989, succeeded: false } });
    expect(service.getBlockHeader).toHaveBeenCalledTimes(1);
  });

  it('validates the backup network before requesting the verbose header by hash', async () => {
    const endpoints = ['http://127.0.0.1:1', 'http://127.0.0.1:2'];
    const calls: string[][] = [[], []];
    const requests: unknown[] = [];
    let backup = NEO_NETWORK_MAGIC.testnet;
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const { method, id, params } = JSON.parse(String(init?.body));
      const index = endpoints.indexOf(String(url));
      calls[index].push(method);
      const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result });
      if (method === 'getversion') return reply({ protocol: { network: index ? backup : NEO_NETWORK_MAGIC.mainnet } });
      if (method === 'getrawtransaction') return reply({ hash, blockhash: block, confirmations: 11 });
      if (method === 'getapplicationlog') return reply({ txid: hash, executions: [{ vmstate: 'HALT' }] });
      if (method === 'getblockheader') {
        requests.push(params);
        return index ? reply({ hash: block, index: 989 }) : new Response(null, { status: 503 });
      }
      throw new Error('Unexpected RPC');
    });
    const service = new NeoService(endpoints, NeoNetwork.MAINNET);
    await expect(handleN3TransactionStatus(receipt, service)).resolves.toMatchObject({
      result: { blockNumber: null, succeeded: true },
    });
    expect(calls[1]).toEqual(['getversion']);
    backup = NEO_NETWORK_MAGIC.mainnet;
    await expect(handleN3TransactionStatus(receipt, service)).resolves.toMatchObject({
      result: { blockNumber: 989, succeeded: true },
    });
    expect(calls[1]).toEqual(['getversion', 'getversion', 'getblockheader']);
    expect(requests).toEqual([[block, 1], [block, 1], [block, 1]]);
  });
});
