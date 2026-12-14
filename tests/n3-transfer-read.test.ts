import type { ContractService } from '../src/contracts/contract-service';
import { withExplorerSignal } from '../src/contracts/explorer-read';
import { callTool } from '../src/handlers/tool-handler';
import { resolveRoute } from '../src/registry/tool-registry';
import { NeoNetwork, NeoService, NEO_NETWORK_MAGIC } from '../src/services/neo-service';

const address = 'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr';
const other = 'NXV7ZhHiyM1aHXwpVsRZC6BwNFP2jghXAq';
const neo = '0xef4073a0f2b305a38ec4050e4d3d28bc40ea63f5';
const gas = '0xd2a4cff31913016155e38e474a2c06d08be276cf';
const transfers = 'get_nep17_transfers';
const nfts = 'get_nep11_transfers';
const summary = 'summarize_account_activity';
const item = { amount: '42', assethash: neo, timestamp: 500, transferaddress: other };
const history = { address, sent: [], received: [item] };

function client(service: NeoService, network = NeoNetwork.MAINNET, scope?: object) {
  const contracts = new Map([[network, {} as ContractService]]);
  return (name = transfers, input: Record<string, unknown> = {}) => {
    const route = resolveRoute(name, { address, network, ...input });
    return callTool(route.internalName, route.args, new Map([[network, service]]), contracts, undefined, scope);
  };
}

describe('public N3 transfer reads', () => {
  test.each([NeoNetwork.MAINNET, NeoNetwork.TESTNET])('shares the same window with the summary on %s', async network => {
    const service = new NeoService('http://127.0.0.1:1', network);
    const received = [item, { ...item, assethash: gas, amount: '90071992547409931234567' }];
    const execute = jest.fn(async () => ({ address, sent: [{ ...item, amount: '7' }], received }));
    Object.assign(service, {
      fetchRpcVersion: async () => ({ protocol: { network: NEO_NETWORK_MAGIC[network] } }),
      rpcClient: { execute },
      getUnclaimedGas: async () => '0',
      getBlockCount: async () => 5,
      getBlockHeader: async () => ({ index: 4, time: 550 }),
    });
    const window = { fromTimestampMs: 0, toTimestampMs: 550 };
    const read = client(service, network);
    const [first, second, aggregate] = await Promise.all([read(transfers, window), read(transfers, window), read(summary, window)]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ params: [address, 0, 550] }));
    expect(first.result).toMatchObject({ address, network, standard: 'nep17', chain: 'n3', received });
    expect(second).toEqual(first);
    const events = (r: unknown) => r as { sent: {asset: { knownAccount: object }; from: object}[]; received: {asset: {knownAccount: object}; to: object}[] };
    const rows = events(first.result);
    expect(rows.sent[0].asset).not.toBe(events(second.result).sent[0].asset);
    expect(rows.sent[0].asset.knownAccount).not.toBe(rows.received[0].asset.knownAccount);
    expect(rows.sent[0].from).not.toBe(rows.received[0].to);
    expect(aggregate.result).toMatchObject({
      address, network, window, transfers: { counted: 3 },
      assets: expect.arrayContaining([
        expect.objectContaining({ decimals: 0, inRaw: '42', inDisplay: '42', outDisplay: '7', netDisplay: '35' }),
        expect.objectContaining({ decimals: 8, inDisplay: '900719925474099.31234567' }),
      ]),
    });
    await read(transfers, window);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('keeps the RPC list, listener, standard, window, account and network separate', async () => {
    const getNep17Transfers = jest.fn(async (owner: string) => ({ ...history, address: owner }));
    const getNep11Transfers = jest.fn(async () => ({ ...history, received: [{ ...item, tokenid: 'A0' }] }));
    const listener = {};
    const urls = ['https://one.invalid', 'https://two.invalid'];
    const reader = (scope = listener, network = NeoNetwork.MAINNET, rpcUrls = urls) =>
      client({ getNetwork: () => network, getRpcUrls: () => rpcUrls, getNep17Transfers, getNep11Transfers } as unknown as NeoService, network, scope);
    const first = reader();
    const all = await Promise.all([
      first(), reader()(), reader({}, NeoNetwork.MAINNET)(), reader(listener, NeoNetwork.TESTNET)(),
      reader(listener, NeoNetwork.MAINNET, [...urls].reverse())(), first(transfers, { address: other }),
      first(transfers, { fromTimestampMs: 0 }), first(transfers, { toTimestampMs: 0 }),
      first(nfts), reader()(nfts),
    ]);
    expect(all.every(row => row.result)).toBe(true);
    expect(getNep17Transfers).toHaveBeenCalledTimes(7);
    expect(getNep11Transfers).toHaveBeenCalledTimes(1);
    expect(all[8].result).toMatchObject({ standard: 'nep11', received: [{ tokenid: 'A0' }] });
  });

  it('isolates cancellation and retries failed or mismatched reads without inventing empty history', async () => {
    const getNep17Transfers = jest.fn(async () => history)
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce({ ...history, address: other })
      .mockResolvedValueOnce({ ...history, network: 'testnet' } as typeof history)
      .mockResolvedValueOnce({ ...history, received: null } as unknown as typeof history);
    const service = { getNep17Transfers, getNetwork: () => NeoNetwork.MAINNET } as unknown as NeoService;
    const read = client(service);
    const group = await Promise.all([read(), read(summary)]);
    expect(group.every(r => r.error)).toBe(true);
    expect(getNep17Transfers).toHaveBeenCalledTimes(1);
    for (const tool of [transfers, summary, summary]) expect((await read(tool)).error).toBeDefined();
    expect((await client(service, NeoNetwork.TESTNET)()).error).toBeDefined();
    const controller = new AbortController();
    const cancelled = withExplorerSignal(controller.signal, () => read());
    const active = read();
    controller.abort();
    expect((await cancelled).error).toBeDefined();
    expect((await active).result).toMatchObject(history);
    expect((await withExplorerSignal(controller.signal, () => read())).error).toBeDefined();
    expect(getNep17Transfers).toHaveBeenCalledTimes(5);
  });
});

describe('account observation lifetime', () => {
  const hash = '0x' + 'ab'.repeat(32);
  function setup() {
    const service = {
      getNetwork: () => NeoNetwork.MAINNET,
      getRpcUrls: () => ['http://127.0.0.1:1'],
      getNep17Transfers: jest.fn(async () => history),
      getUnclaimedGas: jest.fn(async (owner: string) => ({ address: owner, unclaimedGas: '100' })),
      getBlockCount: jest.fn(async () => 6),
      getBlockHeader: jest.fn(async (index: number) => ({ index, hash, time: 500 })),
      getBlock: jest.fn(async (index: number) => ({ index, hash, time: 500, tx: [] })),
    };
    return { service, read: client(service as unknown as NeoService, NeoNetwork.MAINNET, {}) };
  }

  it('samples each new history independently from older pending height reads', async () => {
    const { service, read } = setup();
    let first!: (count: number) => void;
    service.getBlockCount.mockImplementationOnce(() => new Promise<number>(resolve => { first = resolve; }));
    const direct = read('get_block_height', { chain: 'n3' });
    const peer = read('get_block_height', { chain: 'n3' });
    const batch = await Promise.all([read(summary), read(summary)]);
    first(4);
    expect((await direct).result).toMatchObject({ blockCount: 4 });
    expect(await peer).toEqual(await direct);
    expect(service.getBlockCount).toHaveBeenCalledTimes(2);
    expect(service.getBlockHeader).toHaveBeenCalledTimes(1);
    expect(service.getBlock).not.toHaveBeenCalled();
    for (const response of batch) {
      expect(response.result).toMatchObject({ freshness: { dataThroughBlock: 5, dataThroughBlockHash: hash } });
    }
    await read(summary);
    expect(service.getBlockCount).toHaveBeenCalledTimes(3);
    expect(service.getBlockHeader).toHaveBeenCalledTimes(2);
  });

  it('uses one full block only for an unsupported header and retries the header on the next observation', async () => {
    const { service, read } = setup();
    service.getBlockHeader.mockRejectedValueOnce({ code: -32601 });
    const [a, b] = await Promise.all([read(summary), read(summary)]);
    for (const response of [a, b]) {
      expect(response.result).toMatchObject({ freshness: { dataThroughBlockHash: hash } });
    }
    expect(service.getBlock).toHaveBeenCalledTimes(1);
    service.getBlockHeader.mockRejectedValueOnce(new Error('timeout'));
    expect((await read(summary)).result).toMatchObject({
      freshness: { dataThroughBlock: 5, dataThroughBlockHash: null, dataThroughBlockTimeMs: null },
    });
    expect(service.getBlock).toHaveBeenCalledTimes(1);
    expect(service.getBlockHeader).toHaveBeenCalledTimes(2);
  });

  it('checks each subscription before a fallback read', async () => {
    const { service, read } = setup();
    const ctrl = new AbortController();
    service.getBlockHeader.mockImplementationOnce(async () => {
      ctrl.abort();
      throw new Error('method not found');
    });
    expect((await withExplorerSignal(ctrl.signal, () => read(summary))).error).toBeDefined();
    expect(service.getBlock).not.toHaveBeenCalled();
  });

  it('isolates concurrent GAS amounts by address and gives each caller its own response', async () => {
    const { service, read } = setup();
    const [a,b,c] = await Promise.all([
      read('get_unclaimed_gas'), read('get_unclaimed_gas'), read('get_unclaimed_gas', { address: other }),
    ]);
    expect(a.result).toMatchObject({ address, unclaimedGas: '100' });
    expect(a.result).not.toBe(b.result);
    expect(c.result).toMatchObject({ address: other });
    expect(service.getUnclaimedGas).toHaveBeenCalledTimes(2);
    await read('get_unclaimed_gas');
    expect(service.getUnclaimedGas).toHaveBeenCalledTimes(3);
  });
});
