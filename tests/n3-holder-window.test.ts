import { callTool } from '../src/handlers/tool-handler';
import { resolveRoute } from '../src/registry/tool-registry';
import { withExplorerSignal } from '../src/contracts/explorer-read';
import { checkRankedPage } from '../src/indexer/ranked-page';

const hash = '0x' + 'ab'.repeat(20);
const network = 'testnet';
const original = global.fetch;
afterEach(() => { global.fetch = original; });

const meta = { network, contract_hash: hash, view: 'ranks-v1', standard: 'NEP17', next_cursor: '',
  limit: 20, count: 1, total: 1, offset: 0 };
const row = { address: 'NL1', balance_raw: '90071992547409931234567' };
const page = { meta, data: [row] };

function catalog(params: object, selected: string = network, endpoint = 'list_token_holders') {
  const route = resolveRoute('query_explorer', { chain: 'n3', network: selected, endpoint, params });
  return callTool(route.internalName, route.args, new Map(), new Map());
}

test('combines equivalent holder windows without changing the original URL, ownership or independent cancellation', async () => {
  let complete!: () => void;
  const ready = new Promise<void>(resolve => { complete = resolve; });
  const fetcher = jest.fn(async (_url: string, _init: RequestInit) => {
    await ready;
    return Response.json(page);
  });
  global.fetch = fetcher as unknown as typeof fetch;
  const abort = new AbortController();
  const first = withExplorerSignal(abort.signal, () => catalog({ hash, standard: 'nep17' }));
  const requests = [catalog({ hash: hash.slice(2).toUpperCase(), standard: 'NEP17', limit: '020', offset: '0' }),
    callTool('n3_asset_holders', { network, contractHash: hash, standard: 'nep17', skip: 0 }, new Map(), new Map())];
  abort.abort();
  expect((await first).error).toBeDefined();
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0][0]).toMatch(/\/holders\?standard=nep17&view=ranks-v1$/);
  expect(fetcher.mock.calls[0][1].signal?.aborted).toBe(false);
  complete();
  const [one, two] = await Promise.all(requests);
  expect(one.result).toEqual(page);
  expect(two.result).toEqual(page);
  expect(one.result).not.toBe(two.result);
  expect((await catalog({ hash, standard: 'nep17' })).result).toEqual(page);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

test('never combines different windows, protocols, networks or matching-looking cursor case', async () => {
  global.fetch = jest.fn().mockImplementation(async () => Response.json(page));
  const params = { hash, standard: 'nep17' };
  const calls = await Promise.all([
    catalog(params), catalog({ hash }), catalog({ ...params, standard: 'nep11' }), catalog(params, 'mainnet'),
    catalog({ ...params, limit: 2 }), catalog({ ...params, offset: 1 }),
    catalog({ ...params, cursor: 'A_a' }), catalog({ ...params, cursor: 'a_a' }),
    catalog({ ...params, hash: '0x' + 'cb'.repeat(20) }),
  ]);
  expect(global.fetch).toHaveBeenCalledTimes(calls.length);
  expect(calls[0].result).toEqual(page);
  for (const call of calls.slice(2)) expect(call.error).toBeDefined();
});

test('shares default address asset windows and preserves the network and exact account', async () => {
  const address = 'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr';
  const data = [{ contract_hash: hash, balance_raw: row.balance_raw }];
  const assets = { data, meta: { network, address, view: 'assets-v1', count: 1, offset: 0, limit: 20, next_cursor: '' } };
  global.fetch = jest.fn().mockImplementation(async () => Response.json(assets));
  const tool = resolveRoute('explorer_list_address_assets', {
    chain: 'n3', address: '0xf81a9a9ebf8cc9ae7f9ac3491f5a9f3b282b5e9e', network,
  });
  const result = await Promise.all([callTool(tool.internalName, tool.args, new Map(), new Map()),
    catalog({ address }, network, 'list_address_balances'),
    catalog({ address, offset: '0', limit: 20 }, network, 'list_address_balances')]);
  expect(global.fetch).toHaveBeenCalledTimes(1);
  expect(result.map(r => r.result)).toEqual([assets, assets, assets]);
});

test('rejects foreign account and network asset cursors before fetching', async () => {
  const address = 'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr';
  const boundary = (net: string, owner: string) =>
    Buffer.from([net, 'assets-v1:' + owner, row.balance_raw, hash].join('\0')).toString('base64url');
  global.fetch = jest.fn().mockImplementation(async () => Response.json({}));
  for (const cursor of [boundary('mainnet', address), boundary(network, 'NXV7ZhHiyM1aHXwpVsRZC6BwNFP2jghXAq'), 'bad']) {
    expect((await catalog({ address, cursor }, network, 'list_address_balances')).error).toBeDefined();
  }
  expect(global.fetch).not.toHaveBeenCalled();
});

test.each([
  { ...page, chain: 'neox' }, { ...page, degraded: true }, { ...page, error: 'unavailable' },
  { ...page, network: 'mainnet' }, { ...page, evidence: { error: 'missing' } },
  { ...page, meta: { ...meta, degraded: true } }, { ...page, data: [{ ...row, standard: 'NEP11' }] },
  { ...page, data: [{ ...row, balance_raw: '9'.repeat(129) }] },
])('rejects contradictory rank evidence %#', payload => {
  expect(() => checkRankedPage(payload, network, hash, { standard: 'nep17', view: 'ranks-v1' })).toThrow();
});

test('shares token profile hash aliases only within the requested protocol and network', async () => {
  const profile = { data: { network, contract_hash: hash, standard: 'NEP17' } };
  global.fetch = jest.fn().mockImplementation(async () => Response.json(profile));
  const read = (id: string, standard?: string, selected = network) => catalog({ hash: id, standard }, selected, 'get_token');
  const calls = await Promise.all([read(hash, 'nep17'), read(hash.slice(2).toUpperCase(), 'NEP17'),
    read(hash), read(hash, 'nep11'), read(hash, 'nep17', 'mainnet')]);
  expect(global.fetch).toHaveBeenCalledTimes(4);
  expect(calls[0].result).toEqual(profile);
  expect(calls[1].result).toEqual(profile);
  expect(calls[1].result).not.toBe(calls[0].result);
  for (const call of calls.slice(3)) expect(call.error).toBeDefined();
});

test.each(['transactions', 'transfers'])('shares equivalent %s windows across dedicated and generic tools', async kind => {
  const address = 'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr';
  const endpoint = 'list_address_' + kind;
  const filter = kind === 'transactions' ? {} : { standard: 'nep17' };
  const view = kind === 'transactions' ? 'history-v1' : 'events-v1';
  const page = { data: [], meta: { network, address, view, limit: 20, offset: 0, count: 0, ...filter } };
  global.fetch = jest.fn().mockImplementation(async () => Response.json(page));
  const tool = resolveRoute('explorer_' + endpoint, { chain: 'n3', address, network, ...filter });
  const calls = await Promise.all([callTool(tool.internalName, tool.args, new Map(), new Map()),
    catalog({ address, ...filter, limit: 20, offset: 0, view }, network, endpoint),
    catalog({ address, ...filter, offset: 1 }, network, endpoint)]);
  expect(global.fetch).toHaveBeenCalledTimes(2);
  expect(calls[0].result).toEqual(page);
  expect(calls[1].result).toEqual(page);
  expect(calls[2].error).toBeDefined();
});

test('never relays a newer tip as proof that a cached transfer page is fresh', async () => {
  const address = 'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr';
  const endpoint = 'list_address_transfers';
  const page = { data: [], meta: { network, address, view: 'events-v1', standard: 'all',
    limit: 20, offset: 0, count: 0, indexed_through: 1 } };
  global.fetch = jest.fn().mockImplementation(async () => Response.json({
    ...page, evidence: { network, fresh: true, indexed_tip_block: 2 },
  }));
  const result = await catalog({ address }, network, endpoint);
  expect(result.result).toEqual({ ...page, evidence: { network, fresh: null, as_of_block: 1 } });
});

const owner = 'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr';
const revision = 'a' + 'b'.repeat(128);
const tuple = Buffer.from([network, 'assets-v1:' + owner, '15', hash].join('\0')).toString('base64url');
const guardedCursor = revision + '_' + tuple;
const guardedMeta = { address: owner, view: 'assets-v1', count: 1, limit: 1, network, offset: 0,
  indexed_through: 19, revision, next_cursor: guardedCursor };
const holdings = [{ contract_hash: hash, balance_raw: '15' }];
const assets = (cursor?: string) => catalog({ address: owner, limit: 1, ...(cursor ? { cursor } : {}) },
  network, 'list_address_balances');

test('asset tools request a guarded read and explicitly restart after a conflict, without retrying unguarded', async () => {
  const get = jest.fn(async (url: string) => {
    const params = new URL(url).searchParams;
    expect(params.get('snapshot')).toBe('1');
    if (!params.has('cursor')) return Response.json({ data: holdings, meta: guardedMeta });
    expect(params.get('cursor')).toBe(guardedCursor);
    return Response.json({ error: 'not relayed' }, { status: 409 });
  });
  global.fetch = get as unknown as typeof fetch;
  expect((await assets()).result).toEqual({ data: holdings, meta: guardedMeta });
  expect((await assets(guardedCursor)).error).toMatchObject({ message: expect.stringMatching(/restart.*first page/i) });
  expect(get).toHaveBeenCalledTimes(2);
});

test('asset tools cannot present fresh status from a newer tip, stale clock or legacy page as proof of current balances', async () => {
  const evidence = { network, fresh: true, generated_at: new Date().toISOString(), data_source: 'postgres:indexer_state+blocks+neo-rpc',
    indexed_tip_block: 19, as_of_block: 19, lag_blocks: 0, freshness_seconds: 1 };
  const read = async (changes: object, meta: object = guardedMeta) => {
    global.fetch = jest.fn().mockImplementation(async () =>
      Response.json({ meta, data: holdings, evidence: { ...evidence, ...changes } }));
    return (await assets()).result;
  };
  expect(await read({})).toMatchObject({ evidence });
  for (const change of [{ indexed_tip_block: 20 }, { as_of_block: 18 }, { data_source: 'unavailable' },
    { freshness_seconds: -1 }, { lag_blocks: -1 }, { freshness_seconds: 301 }, { lag_blocks: 6 },
    { data_source: 'unknown' }, { generated_at: undefined }, { generated_at: '2001-01-01T00:00:00Z' },
    { generated_at: '2099-12-31T23:59:59Z' }, { generated_at: 'invalid' }]) {
    expect(await read(change)).toMatchObject({ evidence: { network, fresh: null, as_of_block: 19 } });
  }
  const legacy = { ...guardedMeta, indexed_through: undefined, revision: undefined, next_cursor: tuple };
  expect(await read({}, legacy)).toMatchObject({ evidence: { network, fresh: null }, meta: { consistency: 'unverified' } });
  expect(await read({}, { ...guardedMeta, indexed_through: -1 })).toMatchObject({ evidence: { network, fresh: null } });
});

test('pre-upgrade cursors stay unguarded and visibly unverified', async () => {
  const get = jest.fn(async (url: string) => {
    const params = new URL(url).searchParams;
    expect(params.has('snapshot')).toBe(false);
    expect(params.get('cursor')).toBe(tuple);
    return Response.json({ data: [], meta: {
      network, address: owner, cursor: tuple, count: 0, limit: 1, view: 'assets-v1', next_cursor: '',
    } });
  });
  global.fetch = get as unknown as typeof fetch;
  expect((await assets(tuple)).result).toMatchObject({ meta: { consistency: 'unverified' } });
  for (const malformed of [revision.slice(1) + '_' + tuple, revision + '_', 'm' + revision + '_' + tuple]) {
    expect((await assets(malformed)).error).toBeDefined();
  }
  expect(get).toHaveBeenCalledTimes(1);
});

test.each([{ data: holdings }, { data: [] }])('legacy final offset pages remain unverified %#', async ({ data }) => {
  const payload = { data, meta: { network, address: owner, view: 'assets-v1',
    limit: 20, offset: 60, count: data.length, next_cursor: '' } };
  global.fetch = jest.fn().mockImplementation(async () => Response.json(payload));
  const route = resolveRoute('explorer_list_address_assets', { chain: 'n3', network, address: owner, skip: 60, limit: 20 });
  const calls = await Promise.all([callTool(route.internalName, route.args, new Map(), new Map()),
    catalog({ address: owner, offset: 60, limit: 20 }, network, 'list_address_balances')]);
  for (const call of calls) {
    expect(call.result).toEqual({ data, meta: { ...payload.meta, consistency: 'unverified' } });
  }
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

test.each([409, 422, 'missing', 'changed', 'changed-next'] as const)(
  'both asset tools return a machine-readable guarded pagination error for %s', async reason => {
    const expected = reason === 422 ? 'balance_snapshot_unavailable' : 'balance_snapshot_changed';
    const other = 'm' + 'c'.repeat(64);
    const key = '0x' + 'cd'.repeat(20);
    const next = Buffer.from([network, 'assets-v1:' + owner, '12', key].join('\0')).toString('base64url');
    const payload = { data: [{ contract_hash: key, balance_raw: '12' }], meta: {
      ...guardedMeta, cursor: guardedCursor, offset: undefined,
      revision: reason === 'missing' ? undefined : reason === 'changed' ? other : revision,
      next_cursor: reason === 'changed-next' ? other + '_' + next : '',
    } };
    global.fetch = jest.fn().mockImplementation(async () => typeof reason === 'number'
      ? Response.json({ error: 'do not relay' }, { status: reason }) : Response.json(payload));
    const route = resolveRoute('explorer_list_address_assets', { chain: 'n3', network,
      address: owner, limit: 1, cursor: guardedCursor });
    const calls = await Promise.all([callTool(route.internalName, route.args, new Map(), new Map()), assets(guardedCursor)]);
    for (const call of calls) {
      expect(call.error).toMatchObject({ code: -32602, category: expected,
        message: expect.stringMatching(reason === 422 ? /primary/i : /restart.*first page/i) });
    }
    expect(global.fetch).toHaveBeenCalledTimes(1);
  },
);

test('a guarded continuation rejected by pre-upgrade Fura requires a new first page for both entry points', async () => {
  for (const prefix of [revision, 'm' + 'e'.repeat(64)]) {
    const cursor = prefix + '_' + tuple;
    global.fetch = jest.fn().mockImplementation(async () =>
      Response.json({ error: 'invalid asset cursor' }, { status: 400 }));
    const route = resolveRoute('explorer_list_address_assets', { chain: 'n3', network, address: owner, limit: 1, cursor });
    const requests = await Promise.all([callTool(route.internalName, route.args, new Map(), new Map()), assets(cursor)]);
    for (const call of requests) {
      expect(call.error).toMatchObject({ code: -32602, category: 'balance_snapshot_changed' });
      expect(JSON.stringify(call.error)).not.toContain('invalid asset cursor');
    }
    expect(global.fetch).toHaveBeenCalledTimes(1);
  }
});

test('ordinary 400s and unguarded requests never trigger an account balance restart', async () => {
  const message = 'invalid asset cursor';
  const conflict = () => Response.json({ error: message }, { status: 400 });
  for (const response of [
    Response.json({ error: 'invalid account' }, { status: 400 }),
    Response.json({ error: message + ' private' }, { status: 400 }),
    Response.json({ error: message, detail: 'private' }, { status: 400 }),
    new Response('{"error":"invalid asset cursor"}', { status: 400 }),
    new Response(' '.repeat(1024) + '{"error":"invalid asset cursor"}', {
      headers: { 'Content-Type': 'application/json' }, status: 400,
    }),
    new Response('{', { headers: { 'Content-Type': 'application/json' }, status: 400 }),
  ]) {
    global.fetch = jest.fn().mockResolvedValue(response);
    const call = await assets(guardedCursor);
    expect(call.error).toMatchObject({ code: -32603 });
    expect(JSON.stringify(call.error)).not.toContain('private');
  }
  global.fetch = jest.fn().mockImplementation(async () => conflict());
  for (const result of [await assets(), await assets(tuple), await catalog({ hash })]) {
    expect(result.error).toMatchObject({ code: -32603 });
  }
});
