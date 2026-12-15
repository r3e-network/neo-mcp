import { resolveRoute } from '../src/registry/tool-registry';
import { callTool } from '../src/handlers/tool-handler';
import { withExplorerSignal } from '../src/contracts/explorer-read';
import { renderJsonText } from '../src/utils/error-handler';

const hash = '0x' + 'ab'.repeat(20);
const tx = '0x' + 'cd'.repeat(32);
const endpoints = ['events', 'notifications', 'calls'] as const;
type Kind = typeof endpoints[number];
const realFetch = global.fetch;
afterEach(() => { global.fetch = realFetch; });

function query(kind: Kind, params: Record<string, unknown> = {}, network = 'mainnet') {
  const route = resolveRoute('query_explorer', {
    chain: 'n3', endpoint: 'list_contract_' + kind, network, params: { hash, ...params },
  });
  return callTool(route.internalName, route.args, new Map(), new Map());
}

function page(kind: Kind, network = 'mainnet') {
  const shared = { txid: tx, block_index: 42 };
  const notification = { ...shared, event_name: 'Transfer', execution_index: 0, notification_index: 1 };
  const row = kind === 'calls' ? shared : kind === 'notifications' ? notification : {
    ...notification, tx_hash: tx, block_height: 42, contract_hash: hash, network,
  };
  return {
    data: [row] as Record<string, unknown>[],
    paging: { limit: kind === 'calls' ? 25 : 20, offset: 0, count: 1 },
    evidence: { network },
    ...(kind === 'events' ? {} : { contract_hash: hash }),
    ...(kind === 'notifications' ? { view: 'full' } : {}),
  };
}

it.each(endpoints)('shares only equivalent pending %s reads, retaining per-reader data and network', async kind => {
  const batch = jest.fn(async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(String(input));
    return Response.json(page(kind, url.pathname.split('/')[1]));
  });
  global.fetch = batch;
  const { limit, offset } = page(kind).paging;
  const second = { limit, offset, hash: hash.slice(2).toUpperCase(), ...(kind === 'notifications' ? { view: 'full' } : {}) };
  const [a, b, c] = await Promise.all([query(kind), query(kind, second), query(kind, {}, 'testnet')]);
  expect(a.result).toEqual(page(kind));
  expect(b.result).toEqual(a.result);
  expect(b.result).not.toBe(a.result);
  expect(c.result).toEqual(page(kind, 'testnet'));
  expect(batch).toHaveBeenCalledTimes(2);
  expect(batch.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual(
    ['mainnet', 'testnet'].map(net => '/' + net + '/contracts/' + hash + '/' + kind),
  );
  await query(kind);
  expect(batch).toHaveBeenCalledTimes(3);
});

test('event filters preserve exact names and genesis height and canonicalize the transaction before dispatch', async () => {
  const data = page('events');
  data.data[0].block_height = 0;
  delete data.data[0].block_index; // omitted at height zero
  global.fetch = jest.fn(async () => Response.json(data));
  const params = { tx_hash: tx.slice(2).toUpperCase(), block_height: 0, event_name: 'Transfer' };
  const [a, b] = await Promise.all([query('events', params), query('events', { ...params, tx_hash: tx })]);
  expect([a.result, b.result]).toEqual([data, data]);
  expect(global.fetch).toHaveBeenCalledTimes(1);
  const { searchParams } = new URL((global.fetch as jest.Mock).mock.calls[0][0]);
  expect(Object.fromEntries(searchParams)).toMatchObject({ tx_hash: tx, event_name: 'Transfer', block_height: '0' });
});

test('precision survives transport, shared readers and MCP JSON text without converting ordinary counts', async () => {
  const data = page('events');
  const large = '900719925474099312345', fraction = '0.1234567890123456789';
  const edge = '1.0000000000000000001';
  const raw = '[' + [large, fraction, edge, '-1.23e-470', '1e400', '1.25', '17', '"001"'].join(',') + ']';
  data.data[0].state = 'PLACEHOLDER';
  global.fetch = jest.fn(async () => new Response(JSON.stringify(data).replace('"PLACEHOLDER"', raw)));
  const readers = await Promise.all([query('events'), query('events')]);
  for (const result of readers) {
    expect(JSON.parse(renderJsonText(result)).result.data[0].state)
      .toEqual([large, fraction, edge, '-1.23e-470', '1e400', 1.25, 17, '001']);
  }
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

test('mixed networks and malformed receipt hashes do not issue a request', async () => {
  global.fetch = jest.fn();
  for (const params of [{ network: 'testnet' }, { tx_hash: '0x1' }, { tx_hash: 'z'.repeat(64) }]) {
    expect((await query('events', params)).error).toBeDefined();
  }
  expect(global.fetch).not.toHaveBeenCalled();
});

test.each(endpoints)('rejects invalid %s pages but accepts a bound empty page at a nonzero offset', async kind => {
  const valid = page(kind);
  const empty = { ...valid, data: [], paging: { ...valid.paging, offset: 50, count: 0 } };
  global.fetch = jest.fn().mockResolvedValueOnce(Response.json(empty));
  expect((await query(kind, { offset: 50 })).result).toEqual(empty);
  const wrong = [
    null, { ...valid, data: null }, { ...valid, data: [null] },
    { ...valid, paging: { ...valid.paging, total: 0 } },
    { ...valid, paging: { ...valid.paging, count: 2 },
      data: [...valid.data, { ...valid.data[0], block_index: 43, block_height: 43 }] },
    { ...valid, evidence: { network: 'testnet' } },
    { ...valid, contract_hash: '0x' + 'ff'.repeat(20) },
    ...['limit', 'offset', 'count'].map(key => ({ ...valid, paging: { ...valid.paging, [key]: 2 } })),
    { ...valid, data: [{ ...valid.data[0], network: 'testnet' }] },
  ];
  for (const body of wrong) {
    global.fetch = jest.fn(async () => Response.json(body));
    expect((await query(kind)).error).toBeDefined();
  }
});

test('rejects ignored event filters, conflicting aliases and full notification data in summary mode', async () => {
  const data = page('events');
  global.fetch = jest.fn(async () => Response.json(data));
  for (const params of [{ tx_hash: '0x' + 'ab'.repeat(32) }, { block_height: 0 }, { event_name: 'transfer' }]) {
    expect((await query('events', params)).error).toBeDefined();
  }
  for (const patch of [{ txid: '0x' + 'aa'.repeat(32) }, { block_index: 1 }, { contract_hash: undefined }, { network: undefined }]) {
    global.fetch = jest.fn(async () => Response.json({ ...data, data: [{ ...data.data[0], ...patch }] }));
    expect((await query('events')).error).toBeDefined();
  }
  const notes = page('notifications');
  global.fetch = jest.fn(async () => Response.json(notes));
  expect((await query('notifications', { view: 'summary' })).error).toBeDefined();
  notes.view = 'summary';
  expect((await query('notifications', { view: 'summary' })).result).toEqual(notes);
  notes.data[0].state_json = '[1]';
  expect((await query('notifications', { view: 'summary' })).error).toBeDefined();
});

test('canceling one equivalent reader leaves the network request available to the other', async () => {
  let finish!: (r: Response) => void;
  global.fetch = jest.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
  const controller = new AbortController();
  const a = withExplorerSignal(controller.signal, () => query('calls'));
  const b = query('calls', { hash: hash.toUpperCase(), limit: 25 });
  controller.abort();
  expect((await a).error).toBeDefined();
  expect(global.fetch).toHaveBeenCalledTimes(1);
  expect((global.fetch as jest.Mock).mock.calls[0][1].signal.aborted).toBe(false);
  finish(Response.json(page('calls')));
  expect((await b).result).toEqual(page('calls'));
});


test('distinct case-sensitive names, pages and notification projections never share', async () => {
  const read = jest.fn(async (url: Parameters<typeof fetch>[0]) => {
    const { pathname, searchParams } = new URL(String(url));
    const kind = pathname.endsWith('/events') ? 'events' : 'notifications';
    const result = page(kind);
    result.paging.offset = Number(searchParams.get('offset') ?? 0);
    if (kind === 'events') result.data[0].event_name = searchParams.get('event_name');
    else result.view = searchParams.get('view')!;
    return Response.json(result);
  });
  global.fetch = read;
  const pages = await Promise.all([
    query('events', { event_name: 'Transfer' }), query('events', { event_name: 'transfer' }),
    query('events', { event_name: 'Transfer', offset: 3 }),
    query('notifications'), query('notifications', { view: 'summary' }),
  ]);
  expect(pages.every(item => item.result)).toBe(true);
  expect(read).toHaveBeenCalledTimes(5);
});
