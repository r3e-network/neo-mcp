import { z } from 'zod';
import { withExplorerSignal } from '../src/contracts/explorer-read';
import { callTool } from '../src/handlers/tool-handler';
import { PUBLIC_TOOLS, resolveRoute } from '../src/registry/tool-registry';

const view = 'directory-v1';
const network = 'testnet';
const row = {
  network, contract_hash: '0x' + 'ab'.repeat(20), display_name: 'USD Test', symbol: 'USD',
  standard: 'NEP17', holder_count: 0, decimals_known: true, decimals: 8,
  total_supply_known: true, total_supply_raw: '90071992547409931234567',
};
const params = { view, limit: '12', standard: 'nep17', search: 'USD' };
const paging = { limit: 12, total: 1, count: 1, offset: 0 };
const page = { view, data: [row], evidence: { network, fresh: false }, paging };
const originalFetch = global.fetch;
afterEach(() => { global.fetch = originalFetch; });

function query(input: Record<string, unknown> = params, selected = network) {
  const route = resolveRoute('query_explorer', { chain: 'n3', network: selected, endpoint: 'list_tokens', params: input });
  return callTool(route.internalName, route.args, new Map(), new Map());
}

test('advertises an optional directory with no change to the default full request', async () => {
  const schema = z.toJSONSchema(z.object(PUBLIC_TOOLS.query_explorer.inputSchema));
  expect(schema.properties?.params).toMatchObject({ description: expect.stringContaining('list_tokens: view=directory-v1') });
  const full = { ...page, data: [{ ...row, indexed_holder_balance_sum_raw: '9' }], view: undefined };
  global.fetch = jest.fn().mockResolvedValue(Response.json(full));
  expect((await query({ limit: 12, standard: 'nep17', search: 'USD' })).result).toEqual(full);
  expect(global.fetch).toHaveBeenCalledWith(expect.stringMatching(/\/testnet\/tokens\?limit=12&standard=nep17&search=USD$/), expect.anything());
});

test('never passes off a legacy dual-standard NEP11 page as an explicit NEP17 result', async () => {
  global.fetch = jest.fn().mockResolvedValue(Response.json({
    data: [{ ...row, standard: 'NEP11' }], paging,
  }));
  expect((await query({ limit: 12, standard: 'nep17' })).error).toBeDefined();
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

test('combines the exact same in-flight USD page, not another network, and isolates cancellation and retry', async () => {
  let complete!: () => void;
  const wait = new Promise<void>(resolve => { complete = resolve; });
  global.fetch = jest.fn().mockImplementation(async (url: string) => {
    await wait;
    return Response.json(url.includes('/testnet/') ? page : { ...page, data: [{ ...row, network: 'mainnet' }], evidence: { network: 'mainnet' } });
  });
  const abort = new AbortController();
  const first = withExplorerSignal(abort.signal, () => query());
  const second = callTool('n3_analyze_stablecoins', { network }, new Map(), new Map());
  const third = query(params, 'mainnet');
  abort.abort();
  expect((await first).error).toBeDefined();
  expect(global.fetch).toHaveBeenCalledTimes(2);
  expect((global.fetch as jest.Mock).mock.calls[0][1].signal.aborted).toBe(false);
  complete();
  expect((await second).result).toMatchObject({ candidates: [{ token: row }] });
  expect((await third).result).toMatchObject({ data: [{ ...row, network: 'mainnet' }] });
  expect((await query()).result).toMatchObject(page);
  expect(global.fetch).toHaveBeenCalledTimes(3);
});

test('separates indexed item counts from unknown or zero total supply and strips placeholder precision', async () => {
  const first = { ...row, standard: 'NEP11', holder_count: null, decimals_known: false, decimals: 0,
    total_supply_known: false, total_supply_raw: null, indexed_item_count: '7' };
  const second = { ...row, contract_hash: '0x' + 'cd'.repeat(20), standard: 'NEP11',
    total_supply_raw: '0', indexed_item_count: '0', decimals: 0 };
  global.fetch = jest.fn().mockResolvedValue(Response.json({ ...page,
    data: [first, second], paging: { ...paging, count: 2, total: 2 } }));
  expect((await query({ ...params, standard: 'NEP11' })).result).toMatchObject({
    data: [{ ...first, decimals: null }, second],
  });
});

test.each([
  {}, null, { ...page, view: undefined }, { ...page, degraded: true }, { ...page, chain: 'neox' },
  { ...page, evidence: { network: 'mainnet' } }, { ...page, paging: { ...paging, offset: 1 } },
  { ...page, data: [] }, { ...page, data: [row, row], paging: { ...paging, count: 2, total: 2 } },
  ...[{ standard: 'NEP11' }, { network: 'mainnet' }, { holder_count: -1 }, { symbol: 'x', display_name: 'y' },
    { total_supply_raw: 9007199254740992 }, { total_supply_raw: null }, { total_supply_known: false },
    { decimals: 256 }, { indexed_item_count: '1' }, { decimals_known: 'true' }].map(patch => ({ ...page, data: [{ ...row, ...patch }] })),
])('rejects wrong scopes, unconfirmed values or inconsistent rows %#', async payload => {
  global.fetch = jest.fn().mockResolvedValue(Response.json(payload));
  expect((await query()).error).toBeDefined();
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

test('requires the exact contract hash and refuses substituted pagination or view before a read', async () => {
  global.fetch = jest.fn().mockImplementation(async () => Response.json(page));
  for (const patch of [{ view: 'other' }, { offset: 10001 }, { limit: 0 }, { limit: 101 }]) {
    expect((await query({ ...params, ...patch })).error).toBeDefined();
  }
  expect(global.fetch).not.toHaveBeenCalled();
  expect((await query({ ...params, search: row.contract_hash.slice(2).toUpperCase() })).result).toMatchObject(page);
  expect((await query({ ...params, search: 'ab'.repeat(19) + 'fc' })).error).toBeDefined();
});

test('shares the case-insensitive USD directory with analysis while preserving the actual request and other searches', async () => {
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  global.fetch = jest.fn().mockImplementation(async () => {
    await gate;
    return Response.json({ ...page, data: [{ ...row, display_name: 'USD Test', symbol: 'USDT' }] });
  });
  const abort = new AbortController();
  const first = withExplorerSignal(abort.signal, () => query({ ...params, search: 'usd' }));
  const second = callTool('n3_analyze_stablecoins', { network }, new Map(), new Map());
  const other = query({ ...params, search: 'USDT' });
  const mixed = query({ ...params, search: 'UsD' });
  abort.abort();
  expect((await first).error).toBeDefined();
  expect(global.fetch).toHaveBeenCalledTimes(2);
  expect((global.fetch as jest.Mock).mock.calls[0][0]).toContain('search=usd&limit=12&offset=0');
  expect((global.fetch as jest.Mock).mock.calls[0][1].signal.aborted).toBe(false);
  resume();
  expect((await second).result).toMatchObject({ candidates: [{ token: { symbol: 'USDT' } }] });
  for (const result of await Promise.all([mixed, other])) expect(result.result).toMatchObject({ data: [{ symbol: 'USDT' }] });
  expect((await query()).result).toBeDefined();
  expect(global.fetch).toHaveBeenCalledTimes(3);
});
