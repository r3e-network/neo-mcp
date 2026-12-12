import { config } from '../src/config';
import { withExplorerSignal } from '../src/contracts/explorer-read';
import { n3BlockSummary } from '../src/handlers/n3-block-summary';
import { NeoNetwork, NeoService } from '../src/services/neo-service';
import { resolveRoute } from '../src/registry/tool-registry';

const hash = '0x' + 'b'.repeat(64);
const other = '0x' + 'c'.repeat(64);
const data = { view: 'summary-v1', network: 'testnet', hash, block_index: 12, primary_node: 0,
  tx_count: 2, witness_count: 1, size: 256, time_ms: 1760000000000 };
const rpc = { hash, index: 12, time: data.time_ms, primary: 0, size: 256, tx: [{}, {}], witnesses: [{}] };
const root = { network: 'testnet', blockHeight: 12, validatedRootIndex: 12, localRootIndex: 12,
  validated: true, root: { index: '12', roothash: other, witnesses: ['unused'] } };
const enabled = config.n3index.enabled;
const original = globalThis.fetch;
const stub = () => ({
  getNetwork: () => NeoNetwork.TESTNET,
  getBlock: jest.fn(async (_ref: number | string) => rpc),
  getStateRootValidation: jest.fn(async (_height: number) => root),
  getBlockHash: jest.fn(async (_height: number) => hash),
});
let service: ReturnType<typeof stub>;
let neo: NeoService;
beforeEach(() => {
  service = stub();
  neo = service as unknown as NeoService;
  config.n3index.enabled = true;
  globalThis.fetch = jest.fn(async () => Response.json({ data }));
});
afterEach(() => {
  config.n3index.enabled = enabled;
  globalThis.fetch = original;
});

test('get_block only accepts summary mode on N3', () => {
  const args = { hashOrHeight: 12, summaryOnly: true, includeStateRoot: true, network: 'testnet' };
  expect(resolveRoute('get_block', { chain: 'n3', ...args }).args).toEqual(args);
  expect(() => resolveRoute('get_block', { chain: 'neox', ...args })).toThrow(/summaryOnly/);
});
test.each([hash, 12])('compact evidence under %s', async ref => {
  const out = await n3BlockSummary(neo, ref, true);
  expect(globalThis.fetch).toHaveBeenCalledWith(expect.stringContaining('/testnet/blocks/' + ref + '?view=summary-v1'),expect.anything());
  expect(service.getBlock).not.toHaveBeenCalled();
  expect(service.getBlockHash).toHaveBeenCalledWith(12);
  expect(service.getStateRootValidation).toHaveBeenCalledWith(12);
  expect(out).toMatchObject({ source: 'fura', view: 'summary-v1', hash, index: 12, primary: 0, network: 'testnet',
    timeIso: new Date(data.time_ms).toISOString(), witnessCount: 1, txcount: 2, stateRootValidation: { root: { index: 12 } } });
  expect(JSON.stringify(out)).not.toMatch(/witnesses|"tx"|unused/);
});
test('reads a height and state in the same round and never waits for an unrelated RPC', async () => {
  let ready!: () => void;
  const gate = new Promise<void>(resolve => { ready = resolve; });
  globalThis.fetch = jest.fn(async () => { await gate; return Response.json({data}); });
  const result = n3BlockSummary(neo, 12, true);
  expect(service.getStateRootValidation).toHaveBeenCalledWith(12);
  expect(service.getBlockHash).toHaveBeenCalledWith(12);
  ready();
  await result;
});
test('header-only request does not call the state service', async () => {
  expect(await n3BlockSummary(neo, 12, false)).not.toHaveProperty('stateRootValidation');
  expect(service.getBlockHash).not.toHaveBeenCalled();
  expect(service.getStateRootValidation).not.toHaveBeenCalled();
});
test.each([
  {data:{...data,view:undefined}}, {data:{...data,network:'mainnet'}}, {data,evidence:{network:'mainnet'}},
  {data:{...data,hash:other}}, {data:{...data,block_index:14}}, {data:{...data,tx_count:-1}},
  {data:{...data,witness_count:null}}, {data:{...data,time_ms:null}}, null,
])('falls back on legacy, missing or inconsistent data %#', async payload => {
  globalThis.fetch = jest.fn(async () => Response.json(payload));
  expect(await n3BlockSummary(neo, 12, true)).toMatchObject({source:'rpc',txcount:2,hash});
  expect(service.getBlock).toHaveBeenCalledTimes(1);
});
test('does not attach a state root to a different canonical block', async () => {
  service.getBlockHash.mockResolvedValue(other);
  await expect(n3BlockSummary(neo,hash,true)).rejects.toThrow(/disagree/);
});
test('a disabled indexer never receives a request', async () => {
  config.n3index.enabled=false;
  const result=await n3BlockSummary(neo,12,true);
  expect(result.source).toBe('rpc');
  expect(globalThis.fetch).not.toHaveBeenCalled();
  expect(service.getBlockHash).not.toHaveBeenCalled();
  expect(result).not.toHaveProperty('tx');
});
test('abort does not spawn an RPC fallback', async () => {
  const controller=new AbortController();
  globalThis.fetch = jest.fn(async () => { controller.abort(); throw new Error('aborted'); });
  await expect(withExplorerSignal(controller.signal,()=>n3BlockSummary(neo,hash,true))).rejects.toThrow();
  expect(service.getBlock).not.toHaveBeenCalled();
  expect(service.getStateRootValidation).not.toHaveBeenCalled();
});
test('rejects a mismatched root', async () => {
  service.getStateRootValidation.mockResolvedValue({...root,root:{...root.root,index:'11'}});
  await expect(n3BlockSummary(neo,12,true)).rejects.toThrow(/boundary/);
});
test('rejects incomplete node results instead of reporting an empty block', async () => {
  config.n3index.enabled=false;
  service.getBlock.mockResolvedValue({...rpc,tx:null as any});
  await expect(n3BlockSummary(neo,12,true)).rejects.toThrow(/Incomplete/);
});
