import { config } from '../src/config';
import { ContractService } from '../src/contracts/contract-service';
import { withExplorerSignal } from '../src/contracts/explorer-read';
import { callTool } from '../src/handlers/tool-handler';
import { tryGetAddressFromScriptHash } from '../src/metadata/known-accounts';
import { NEO_NETWORK_MAGIC, NeoNetwork, NeoService } from '../src/services/neo-service';

const hash = '0x' + 'ab'.repeat(20);
const other = '0x' + 'cd'.repeat(20);
const address = tryGetAddressFromScriptHash(hash)!;
const main = NeoNetwork.MAINNET;
const test = NeoNetwork.TESTNET;
const endpoints = [1, 2, 3].map(port => 'http://127.0.0.1:' + port);
const index = 'http://127.0.0.1:4';
const state = { id: -5, updatecounter: 0, hash, manifest: { name: 'DemoManifest', abi: { methods: [{ name: 'owner' }] } } };
const row = { contract_hash: hash, network: main, display_name: 'Demo', symbol: 'DMO' };
const rpc = (result: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result });
const missing = (message: string) => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -102, message } });
const down = () => new Response(null, { status: 503 });
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

type Read = { method: string; url: string; script?: string };
function fixture(respond?: (entry: Read) => Response | void | Promise<Response | void>) {
  const calls: Read[] = [];
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    const request = init?.body ? JSON.parse(String(init.body)) : null;
    const method = request?.method ?? (url.includes('contract_hash=eq.') ? 'metadata' : 'name');
    const read = { method, url, script: request?.params[0] };
    calls.push(read);
    const response = await respond?.(read);
    if (response) return response;
    if (method === 'metadata' || method === 'name') return Response.json([row]);
    if (method === 'getversion') return rpc({ protocol: { network: NEO_NETWORK_MAGIC.mainnet } });
    if (method === 'getcontractstate') return rpc({ ...state, hash: read.script });
    throw new Error('Unexpected read ' + method);
  });
  return (method: string) => calls.filter(call => call.method === method);
}

function contractService(urls = [endpoints[0]], network = main, rpcTimeoutMs = 3000) {
  return new ContractService(urls, network, { rpcTimeoutMs });
}

describe('N3 public contract evidence', () => {
  const original = { ...config.n3index };
  beforeEach(() => {
    Object.assign(config.n3index, { enabled: true, baseUrl: index });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    Object.assign(config.n3index, original);
  });

  it('overlaps metadata with the node, preserving address/hash references and independent results across tools', async () => {
    const hold = gate();
    const reads = fixture(async ({ method }) => { if (method === 'metadata') await hold.wait; });
    const scope = {};
    const first = contractService();
    const second = contractService();
    const upper = hash.slice(2).toUpperCase();
    const results = Promise.all([first.getContractInfo(upper, scope), second.getContractStatus(address, scope)]);
    await tick();
    hold.release();
    expect(reads('metadata')).toHaveLength(1);
    expect(reads('getversion')).toHaveLength(1);
    expect(reads('getcontractstate')).toEqual([{ method: 'getcontractstate', url: endpoints[0], script: hash }]);
    const [info, status] = await results;
    expect(info).toMatchObject({ available: true, scriptHash: hash, status: {
      reference: upper, referenceType: 'script_hash', name: 'Demo', manifestName: 'DemoManifest',
    } });
    expect(status).toMatchObject({ deployed: true, operationCount: 1, reference: address, referenceType: 'address', symbol: 'DMO' });
    (status.contractState as typeof state).manifest.name = 'changed';
    expect(info.status).toMatchObject({ contractState: state });
    expect(first.getContractScriptHash('DemoManifest')).toBe(hash);
    expect(second.getContractScriptHash('DemoManifest')).toBe(hash);
    await first.getContractStatus(hash, scope);
    expect(reads('getcontractstate')).toHaveLength(2);
    expect(reads('metadata')).toHaveLength(2);
  });

  it('resolves concurrent names once without overwriting each original reference', async () => {
    const reads = fixture();
    const scope = {};
    const a = contractService();
    const b = contractService();
    const [status, info] = await Promise.all([a.getContractStatus('DMO', scope), b.getContractInfo('dmo', scope)]);
    expect(reads('name')).toHaveLength(1);
    expect(reads('metadata')).toHaveLength(0);
    expect(reads('getcontractstate')).toHaveLength(1);
    expect(status).toMatchObject({ reference: 'DMO', referenceType: 'n3index_metadata', scriptHash: hash });
    expect(info.status).toMatchObject({ reference: 'dmo', referenceType: 'n3index_metadata', scriptHash: hash });
    expect(a.getContractScriptHash('DMO')).toBe(hash);
    expect(b.getContractScriptHash('dmo')).toBe(hash);
  });

  it('separates listeners, scripts, network, ordered node URLs and deadline policies', async () => {
    const reads = fixture(({ method, url }) => {
      if (method === 'getversion' && url === endpoints[2]) return rpc({ protocol: { network: NEO_NETWORK_MAGIC.testnet } });
    });
    const scope = {};
    const jobs = [
      contractService().getContractStatus(hash, scope),
      contractService().getContractStatus(other, scope),
      contractService().getContractStatus(hash, {}),
      contractService([endpoints[0]], main, 9000).getContractStatus(hash, scope),
      contractService(endpoints.slice(0, 2)).getContractStatus(hash, scope),
      contractService(endpoints.slice(0, 2).reverse()).getContractStatus(hash, scope),
      contractService([endpoints[2]], test).getContractStatus(hash, scope),
    ];
    const statuses = await Promise.all(jobs);
    expect(reads('getcontractstate')).toHaveLength(jobs.length);
    expect(reads('metadata')).toHaveLength(4);
    expect(statuses[1].scriptHash).toBe(other);
    expect(statuses[6]).toMatchObject({ network: test, deployed: true, manifestName: 'DemoManifest' });
    expect(statuses[6].symbol).toBeUndefined();
  });

  it.each(['name', 'metadata', 'getversion', 'getcontractstate'])('releases a canceled reader during %s without aborting its peer', async stage => {
    const hold = gate();
    const reached = gate();
    const reads = fixture(async ({ method }) => {
      if (method === stage) {
        reached.release();
        await hold.wait;
      }
    });
    const first = contractService();
    const second = contractService();
    const ref = stage === 'name' ? 'DMO' : hash;
    const controller = new AbortController();
    const scope = {};
    const canceled = withExplorerSignal(controller.signal, () => first.getContractStatus(ref, scope));
    const peer = second.getContractInfo(ref, scope);
    await reached.wait;
    controller.abort();
    const released = await Promise.race([canceled.then(() => false, () => true), tick().then(() => false)]);
    hold.release();
    expect(released).toBe(true);
    await expect(peer).resolves.toMatchObject({ available: true, scriptHash: hash });
    expect(first.getContractScriptHash.bind(first, 'DemoManifest')).toThrow();
    expect(second.getContractScriptHash('DemoManifest')).toBe(hash);
    expect(reads(stage)).toHaveLength(1);
    expect(reads('getcontractstate')).toHaveLength(1);
  });

  it('starts no reads for a canceled caller and no new RPC after canceling name resolution', async () => {
    const hold = gate();
    const reads = fixture(async () => hold.wait);
    const controller = new AbortController();
    const service = contractService();
    const pending = withExplorerSignal(controller.signal, () => service.getContractStatus('DMO'));
    controller.abort();
    hold.release();
    await expect(pending).rejects.toThrow(/cancel|abort/i);
    await expect(withExplorerSignal(controller.signal, () => service.getContractStatus(hash))).rejects.toThrow();
    expect(reads('name')).toHaveLength(1);
    expect(reads('getversion')).toHaveLength(0);
    expect(reads('metadata')).toHaveLength(0);
    expect(() => service.getContractScriptHash('DMO')).toThrow();
  });

  it.each([
    null, {}, [], { ...state, hash: other }, { ...state, scriptHash: other }, { ...state, hash: [hash] },
    { ...state, chain: 'neox' }, { ...state, network: test }, { ...state, deployed: false },
    { ...state, success: false }, { ...state, error: 'index incomplete' },
  ])('does not mark inconclusive evidence deployed or remember its names (%j)', async result => {
    let invalid = true;
    fixture(({ method }) => { if (invalid && method === 'getcontractstate') return rpc(result); });
    const service = contractService();
    await expect(service.getContractInfo('DMO')).rejects.toThrow(/matching N3 contract state/);
    expect(() => service.getContractScriptHash('DemoManifest')).toThrow();
    expect(() => service.getContractScriptHash('DMO')).toThrow();
    invalid = false;
    await expect(service.getContractStatus('DMO')).resolves.toMatchObject({ status: 'deployed' });
  });

  it('keeps explicit missing results distinct from inconclusive transport or parameter failures', async () => {
    let response = missing('Unknown contract');
    fixture(({ method }) => { if (method === 'getcontractstate') return response; });
    const service = contractService();
    await expect(service.getContractInfo(hash)).resolves.toMatchObject({ available: false,
      status: { status: 'not_deployed', deployed: false, error: 'Unknown contract' } });
    response = missing('Unknown contract parameter');
    await expect(service.getContractStatus(hash)).rejects.toThrow('Unknown contract parameter');
    response = down();
    await expect(service.getContractStatus(hash)).rejects.toThrow('503');
    response = rpc({ ...state, hash: hash.slice(2).toUpperCase(), script_hash: hash });
    await expect(service.getContractStatus(hash)).resolves.toMatchObject({ status: 'deployed' });
  });

  it('does not interpret a getversion rejection as evidence of absence', async () => {
    const reads = fixture(({ method }) => { if (method === 'getversion') return missing('Unknown contract'); });
    await expect(contractService().getContractStatus(hash)).rejects.toThrow('Unknown contract');
    expect(reads('getcontractstate')).toHaveLength(0);
  });

  it('does not join in-flight index reads after the indexer is disabled', async () => {
    const hold = gate();
    const reads = fixture(async ({ method }) => { if (method === 'metadata') await hold.wait; });
    const scope = {};
    const a = contractService();
    const b = contractService();
    const pending = a.getContractStatus(hash, scope);
    await tick();
    config.n3index.enabled = false;
    const later = b.getContractStatus(hash, scope);
    hold.release();
    expect((await pending).symbol).toBe('DMO');
    expect((await later).symbol).toBeUndefined();
    expect(reads('metadata')).toHaveLength(1);
    await expect(b.getContractStatus('DMO', scope)).rejects.toThrow(/N3INDEX_ENABLED/);
    expect(reads('name')).toHaveLength(0);
  });

  it('allows index enrichment to fail without hiding a matching deployment', async () => {
    fixture(({ method }) => { if (method === 'metadata') return down(); });
    await expect(contractService().getContractInfo(hash)).resolves.toMatchObject({ available: true,
      status: { manifestName: 'DemoManifest', name: 'DemoManifest', operationCount: 1 } });
  });

  it('verifies the actual fallback node, skips the wrong network and retries an inconclusive probe', async () => {
    let magic = NEO_NETWORK_MAGIC.testnet;
    const reads = fixture(({ method, url }) => {
      if (method === 'getcontractstate' && url === endpoints[0]) return down();
      if (method === 'getversion' && url === endpoints[1]) return rpc({ protocol: { network: magic } });
    });
    const service = contractService(endpoints.slice(0, 2));
    await expect(service.getContractStatus(hash)).rejects.toThrow(/network/i);
    expect(reads('getcontractstate').map(r => r.url)).toEqual([endpoints[0]]);
    magic = NEO_NETWORK_MAGIC.mainnet;
    await expect(service.getContractStatus(hash)).resolves.toMatchObject({ deployed: true, network: main });
    await expect(service.getContractStatus(hash)).resolves.toMatchObject({ deployed: true, network: main });
    expect(reads('getversion').map(r => r.url)).toEqual([endpoints[0], endpoints[1], endpoints[1]]);
  });

  it('refuses dispatch with an inconsistent service network before issuing any reads', async () => {
    const reads = fixture();
    const result = await callTool('get_contract_status', { contract: hash, network: main },
      new Map([[main, {} as NeoService]]), new Map([[main, contractService(undefined, test)]]));
    expect(result.error).toBeDefined();
    expect(reads('metadata')).toHaveLength(0);
    expect(reads('getversion')).toHaveLength(0);
  });
});
