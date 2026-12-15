import { callTool } from '../src/handlers/tool-handler';
import { resolveRoute } from '../src/registry/tool-registry';
import { withExplorerSignal } from '../src/contracts/explorer-read';

const txid = '0x' + 'ab'.repeat(32);
const other = '0x' + 'cd'.repeat(32);
const data = { network: 'mainnet', txid, block_index: 0, sys_fee: '9007199254740993', net_fee: '1', vm_state: 'FAULT' };
const realFetch = global.fetch;
afterEach(() => { global.fetch = realFetch; });

const invoke = (name: string, args: Record<string, unknown>) =>
  callTool(name, args, new Map(), new Map()) as Promise<{result?: unknown; error?: unknown}>;
function read(hash = txid, network = 'mainnet', extra = {}) {
  const route = resolveRoute('query_explorer', { chain: 'n3', network, endpoint: 'get_transaction', params: { txid: hash, ...extra } });
  return invoke(route.internalName, route.args);
}

test('canonicalizes every indexed transaction entry without sharing networks, hashes or settled results', async () => {
  const fetcher = jest.fn(async (input: RequestInfo | URL) => {
    const [, network, , txid] = new URL(String(input)).pathname.split('/');
    return Response.json({ data: { ...data, network, txid } });
  });
  global.fetch = fetcher;
  const [lower, noPrefix, dedicated, upperPrefix, testnet, second] = await Promise.all([
    read(), read(txid.slice(2).toUpperCase()),
    invoke('n3_get_transaction', { transactionHash: txid.toUpperCase(), network: 'mainnet' }),
    read('  ' + txid.toUpperCase() + '  '), read(txid, 'testnet'), read(other),
  ]);
  expect(lower).toEqual({ result: { data } });
  for (const alternate of [noPrefix, dedicated, upperPrefix]) expect(alternate).toEqual(lower);
  expect(testnet).toEqual({ result: { data: { ...data, network: 'testnet' } } });
  expect(second).toEqual({ result: { data: { ...data, txid: other } } });
  expect(fetcher).toHaveBeenCalledTimes(3);
  await read();
  expect(fetcher).toHaveBeenCalledTimes(4);
});

test('a canceled subscriber does not cancel a peer reading the same transaction', async () => {
  let finish!: (r: Response) => void;
  const fetcher = jest.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
  global.fetch = fetcher;
  const controller = new AbortController();
  const first = withExplorerSignal(controller.signal, () => read(txid.slice(2).toUpperCase()));
  const second = read();
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  finish(Response.json({ data }));
  expect((await first).error).toBeDefined();
  expect(await second).toEqual({ result: { data } });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test('returns null only for missing transactions and never dispatches invalid scope or hashes', async () => {
  const fetcher = jest.fn(async () => new Response(null, { status: 404 }));
  global.fetch = fetcher;
  expect(await read()).toEqual({ result: null });
  for (const result of [await read('abcd'), await read(txid, 'mainnet', { network: 'testnet' }),
    await read(txid, 'mainnet', { extra: true })]) expect(result.error).toBeDefined();
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test.each([
  null, {}, { data: null }, { data, chain: 'neox' }, { data, network: 'testnet' },
  { data, evidence: { network: 'testnet' } }, { data, meta: { network: 'testnet' } },
  { data: { ...data, txid: other } }, { data: { ...data, hash: other } }, { data: { ...data, network: 'testnet' } },
  { data: { ...data, block_index: -1 } }, { data: { ...data, sys_fee: 123 } },
  { data: { ...data, vm_state: 'HALT', exception: 'failed' } },
])('rejects mismatched indexed transaction body %#', async value => {
  global.fetch = jest.fn(async () => Response.json(value));
  expect((await read()).error).toBeDefined();
});
