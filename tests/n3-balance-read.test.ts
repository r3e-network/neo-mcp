import type { ContractService } from '../src/contracts/contract-service';
import { callTool } from '../src/handlers/tool-handler';
import { withExplorerSignal } from '../src/contracts/explorer-read';
import { NeoNetwork, NeoService, NEO_NETWORK_MAGIC } from '../src/services/neo-service';
import { resolveRoute } from '../src/registry/tool-registry';

const address = 'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr';
const other = 'NXV7ZhHiyM1aHXwpVsRZC6BwNFP2jghXAq';
const amount = '90071992547409931234567';
const gas = '0xd2a4cff31913016155e38e474a2c06d08be276cf';

function client(service: NeoService, selected = NeoNetwork.MAINNET, balanceReads?: object) {
  const services = new Map([[selected, service]]);
  const contracts = new Map([[selected, {} as ContractService]]);
  return (account = address, network?: NeoNetwork) => {
    const route = resolveRoute('get_balance', { chain: 'n3', address: account, network });
    return callTool(route.internalName, route.args, services, contracts, undefined, balanceReads);
  };
}

describe('public N3 balance lookups', () => {
  test.each([false, true])('joins the whole in-flight read but never reuses a settled balance (fallback=%s)', async fallback => {
    const service = new NeoService('http://127.0.0.1:1', NeoNetwork.TESTNET);
    const execute = jest.fn(async () => {
      if (fallback) throw Object.assign(new Error('Method not found'), { code: -32601 });
      return { address, balance: [{ assethash: gas, amount, lastupdatedblock: 0 }] };
    });
    const invokeScript = jest.fn(async () => ({ state: 'HALT', stack: [{ type: 'Integer', value: amount }] }));
    Object.assign(service, {
      fetchRpcVersion: async () => ({ protocol: { network: NEO_NETWORK_MAGIC.testnet } }),
      rpcClient: { execute, invokeScript },
    });
    const read = client(service, NeoNetwork.TESTNET);
    const [first, second] = await Promise.all([read(), read(address, NeoNetwork.TESTNET)]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(invokeScript).toHaveBeenCalledTimes(fallback ? 2 : 0);
    expect(first.result).toMatchObject({
      chain: 'n3', network: 'testnet', address, balanceScope: fallback ? 'native_only' : 'nep17',
      balance: expect.arrayContaining([expect.objectContaining({ asset_hash: gas, amount })]),
    });
    expect(second).toEqual(first);
    const rows = (value: unknown) => (value as { balance: object[] }).balance;
    expect(rows(first.result)[0]).not.toBe(rows(second.result)[0]);
    await read();
    expect(execute).toHaveBeenCalledTimes(2);
    expect(invokeScript).toHaveBeenCalledTimes(fallback ? 4 : 0);
  });

  it('separates services and addresses and rejects a wrong network or address', async () => {
    const getBalance = jest.fn(async (owner: string) => ({ address: owner, balance: [] }));
    const mock = () => ({ getBalance, getNetwork: () => NeoNetwork.MAINNET } as unknown as NeoService);
    const first = client(mock()), second = client(mock());
    const results = await Promise.all([first(), first(other), second(), first()]);
    expect(getBalance).toHaveBeenCalledTimes(3);
    expect(results[1].result).toMatchObject({ address: other });
    expect((await client(mock(), NeoNetwork.TESTNET)()).error).toBeDefined();
    expect(getBalance).toHaveBeenCalledTimes(3);
    getBalance.mockResolvedValueOnce({ address: other, balance: [] });
    expect((await first()).error).toBeDefined();
  });

  it('shares across stateless requests only for one listener, network and ordered RPC list', async () => {
    const getBalance = jest.fn(async (owner: string) => ({ address: owner, balance: [] }));
    const listener = {};
    const urls = ['https://one.invalid', 'https://two.invalid'];
    const request = (scope: object, rpcUrls = urls, network = NeoNetwork.MAINNET) => {
      // Every HTTP request constructs a fresh NeoService.
      const service = { getBalance, getNetwork: () => network, getRpcUrls: () => rpcUrls } as unknown as NeoService;
      return client(service, network, scope)();
    };
    const replies = await Promise.all([
      request(listener), request(listener, [...urls]), request(listener, [...urls].reverse()),
      request({}), request(listener, urls, NeoNetwork.TESTNET),
    ]);
    expect(getBalance).toHaveBeenCalledTimes(4);
    expect(replies[0].result).toEqual(replies[1].result);
    expect(replies[4].result).toMatchObject({ network: 'testnet' });
    await request(listener);
    expect(getBalance).toHaveBeenCalledTimes(5);
  });

  it('allows a fresh attempt after a shared error and isolates cancellation', async () => {
    const getBalance = jest.fn(async () => ({ address, balance: [] }))
      .mockRejectedValueOnce(new Error('index offline'));
    const read = client({ getBalance } as unknown as NeoService);
    const group = await Promise.all([read(), read()]);
    expect(group.every(item => item.error)).toBe(true);
    expect(getBalance).toHaveBeenCalledTimes(1);
    const controller = new AbortController();
    const cancelled = withExplorerSignal(controller.signal, () => read());
    const active = read();
    controller.abort();
    expect((await cancelled).error).toBeDefined();
    expect((await active).result).toMatchObject({ address, balance: [] });
    expect((await withExplorerSignal(controller.signal, () => read())).error).toBeDefined();
    expect(getBalance).toHaveBeenCalledTimes(2);
    expect((await read()).result).toBeDefined();
    expect(getBalance).toHaveBeenCalledTimes(3);
  });
});

describe('public NEP-11 collection reads', () => {
  const hash = '0x' + 'a'.repeat(40);
  const tokens = [{ tokenid: '+/A=', amount, lastupdatedblock: 0 }, { tokenid: '+/a=', amount: '3' }];
  const inventory = { address, balance: [{ assethash: hash, tokens }] };
  const read = (service: NeoService, scope?: object, network = NeoNetwork.MAINNET) => {
    const route = resolveRoute('get_nep11_balances', { address, network });
    return callTool(route.internalName, route.args, new Map([[network, service]]),
      new Map([[network, {} as ContractService]]), undefined, scope);
  };

  it('shares overlapping identical reads while keeping fungible, service, network and later reads independent', async () => {
    const getNep11Balances = jest.fn(async () => inventory);
    const getBalance = jest.fn(async () => ({ address, balance: [] }));
    const service = (network = NeoNetwork.MAINNET) => ({
      getNep11Balances, getBalance, getNetwork: () => network, getRpcUrls: () => ['https://node.invalid'],
    } as unknown as NeoService);
    const listener = {};
    const [a, b, fungible] = await Promise.all([read(service(), listener), read(service(), listener),
      client(service(), NeoNetwork.MAINNET, listener)(), read(service(), {}),
      read(service(NeoNetwork.TESTNET), listener, NeoNetwork.TESTNET)]);
    expect(getNep11Balances).toHaveBeenCalledTimes(3);
    expect(getBalance).toHaveBeenCalledTimes(1);
    expect(fungible.result).toMatchObject({ address, balance: [] });
    expect(a.result).toMatchObject({ ...inventory, chain: 'n3', network: 'mainnet', standard: 'nep11' });
    expect(b).toEqual(a);
    expect((a.result as typeof inventory).balance[0].tokens).not.toBe((b.result as typeof inventory).balance[0].tokens);
    await read(service(), listener);
    expect(getNep11Balances).toHaveBeenCalledTimes(4);
  });

  it('rejects mixed or incomplete inventories without turning a failed lookup into an empty result', async () => {
    const bad = [
      { address: other, balance: [] }, { ...inventory, network: 'testnet' }, { ...inventory, chain: 'neox' },
      { address, balance: [{ assethash: hash }] },
      { address, balance: [...inventory.balance, { assethash: hash.toUpperCase(), tokens }] },
      { address, balance: [{ assethash: hash, tokens: [...tokens, tokens[0]] }] },
      { address, balance: [{ assethash: hash, amount: 1.5, tokens }] },
      { address, balance: [{ assethash: hash, network: 'testnet', tokens }] },
      { address, balance: [{ assethash: hash, tokenCount: 5, tokens }] },
      ...[{ tokenid: ' ' }, { amount: Number.MAX_SAFE_INTEGER + 1 }, { amount: '-1' },
        { lastupdatedblock: -1 }, { network: 'testnet' }].map(change => ({
        address, balance: [{ assethash: hash, tokens: [{ ...tokens[0], ...change }] }],
      })),
    ];
    for (const result of bad) {
      const service = { getNep11Balances: async () => result } as unknown as NeoService;
      expect((await read(service)).error).toBeDefined();
    }
  });

  it('isolates cancellation, clears failed reads and respects a confirmed empty result', async () => {
    const getNep11Balances = jest.fn(async () => ({ address, balance: [] })).mockRejectedValueOnce(new Error('offline'));
    const service = { getNep11Balances } as unknown as NeoService;
    expect((await Promise.all([read(service), read(service)])).every(r => r.error)).toBe(true);
    const stop = new AbortController();
    const cancelled = withExplorerSignal(stop.signal, () => read(service));
    const active = read(service);
    stop.abort();
    expect((await cancelled).error).toBeDefined();
    expect((await active).result).toMatchObject({ address, balance: [] });
    expect((await withExplorerSignal(stop.signal, () => read(service))).error).toBeDefined();
    expect(getNep11Balances).toHaveBeenCalledTimes(2);
  });
});
