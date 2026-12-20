import type { ContractService } from '../src/contracts/contract-service';
import { withExplorerSignal } from '../src/contracts/explorer-read';
import { callTool } from '../src/handlers/tool-handler';
import { resolveRoute } from '../src/registry/tool-registry';
import { NEO_NETWORK_MAGIC, NeoNetwork, NeoService } from '../src/services/neo-service';

const { MAINNET, TESTNET } = NeoNetwork;
const endpoints = [1, 2, 3].map(port => 'http://127.0.0.1:' + port);
const validators = [{ publickey: '02aa', votes: 101 }];
const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result });
const version = (network: NeoNetwork) => reply({ protocol: { network: NEO_NETWORK_MAGIC[network] } });
const unsupported = () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } });
const unavailable = () => new Response(null, { status: 503 });

function fixture(override?: (method: string, index: number, signal: AbortSignal) => Response | Promise<Response> | undefined) {
  const calls: string[][] = [[], [], []];
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const index = endpoints.indexOf(String(url));
    const { method } = JSON.parse(String(init?.body));
    calls[index].push(method);
    const response = override?.(method, index, init?.signal!);
    if (response) return response;
    if (method === 'getversion') return version(MAINNET);
    if (method === 'getblockcount') return reply(84);
    if (method === 'getnextblockvalidators') return reply(validators);
    throw new Error('Unexpected RPC ' + method);
  });

  const listener = {};
  function read(options: {
    height?: boolean; network?: NeoNetwork; urls?: string[]; scope?: object; signal?: AbortSignal; timeout?: number;
  } = {}) {
    const { network = MAINNET, urls = [endpoints[0]], scope = listener } = options;
    // As in stateless MCP HTTP, each incoming request gets a new service.
    const service = new NeoService(urls, network, { rpcTimeoutMs: options.timeout });
    const route = resolveRoute(options.height ? 'get_block_height' : 'get_chain_info', { chain: 'n3', network });
    return withExplorerSignal(options.signal, () => callTool(route.internalName, route.args,
      new Map([[network, service]]), new Map([[network, {} as ContractService]]), undefined, scope));
  }
  return { calls, read };
}

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('public N3 chain status', () => {
  it('shares a pending summary with heights, isolates mutable results, and samples a new tip on the next call', async () => {
    const { calls, read } = fixture();
    const rows = await Promise.all([...Array.from({ length: 16 }, () => read()), read({ height: true })]);
    expect(calls[0]).toEqual(['getversion', 'getblockcount', 'getnextblockvalidators']);
    expect(rows.pop()!.result).toEqual({ network: MAINNET, blockCount: 84, height: 83 });
    for (const row of rows) expect(row.result).toEqual({ network: MAINNET, blockCount: 84, height: 83, validators });
    (rows[0].result as { validators: typeof validators }).validators[0].votes = 0;
    expect(rows[1].result).toMatchObject({ validators });
    await read();
    expect(calls[0]).toHaveLength(6);
  });

  it('separates listeners, ordered endpoints and requested networks', async () => {
    const { calls, read } = fixture();
    const urls = endpoints.slice(0, 2);
    const rows = await Promise.all([read({ urls }), read({ urls, scope: {} }), read({ urls: [...urls].reverse() }),
      read({ urls, network: TESTNET })]);
    expect(rows.slice(0, 3).every(row => row.result)).toBe(true);
    expect(rows[3]).toHaveProperty('error');
    expect(calls[0].filter(method => method === 'getversion')).toHaveLength(3);
    expect(calls[1]).toEqual(['getversion', 'getblockcount', 'getnextblockvalidators']);
  });

  it('never reuses a completed tip or its slow validators for a later observation', async () => {
    let count = 84;
    let release!: (value: Response) => void;
    const held = new Promise<Response>(resolve => { release = resolve; });
    const { read } = fixture(method => {
      if (method === 'getblockcount') return reply(count);
      if (method === 'getnextblockvalidators' && count === 84) return held;
    });
    const earlier = read();
    const height = await read({ height: true });
    expect(height.result).toMatchObject({ blockCount: 84 });
    count++;
    try {
      expect((await read()).result).toMatchObject({ blockCount: 85, validators });
    } finally {
      release(reply([]));
    }
    expect((await earlier).result).toMatchObject({ blockCount: 84, validators: [] });
  });

  it.each([true, false])('releases one canceled caller without waiting or disturbing the other (height=%s)', async height => {
    const abort = new AbortController();
    let release!: (value: Response) => void;
    const held = new Promise<Response>(resolve => { release = resolve; });
    const { read, calls } = fixture(method => method === 'getblockcount' ? held : undefined);
    const leaving = read({ height, signal: abort.signal });
    const staying = read();
    abort.abort();
    try {
      expect(await Promise.race([leaving, new Promise(resolve => setImmediate(resolve))])).toHaveProperty('error');
      expect(await read({ signal: abort.signal })).toHaveProperty('error');
    } finally {
      release(reply(91));
    }
    expect((await staying).result).toMatchObject({ blockCount: 91, validators });
    expect(calls[0].filter(method => method === 'getblockcount')).toHaveLength(1);
  });
});

describe('N3 chain status node selection', () => {
  it.each([true, false])('rejects a foreign failover node before reading any data (height=%s)', async height => {
    const { read, calls } = fixture((method, index) => {
      if (index === 0 && method !== 'getversion') return unavailable();
      if (index === 1 && method === 'getversion') return version(TESTNET);
    });
    expect(await read({ height, urls: endpoints.slice(0, 2) })).toHaveProperty('error');
    expect(calls[1]).toEqual(['getversion']);
    expect((await read({ height, urls: endpoints })).result).toMatchObject({ network: MAINNET, height: 83 });
    expect(calls[1]).toEqual(['getversion', 'getversion']);
    expect(calls[2]).toEqual(['getversion', 'getblockcount', ...(height ? [] : ['getnextblockvalidators'])]);
  });

  it('keeps a verified height when only validators require a foreign fallback', async () => {
    const { read, calls } = fixture((method, index) => {
      if (index === 0 && method === 'getnextblockvalidators') return unavailable();
      if (index === 1 && method === 'getversion') return version(TESTNET);
    });
    expect((await read({ urls: endpoints.slice(0, 2) })).result).toMatchObject({ height: 83, validators: [] });
    expect(calls[1]).toEqual(['getversion']);
  });

  it('asks a legacy node only when its modern method is unsupported', async () => {
    const { calls, read } = fixture(method => {
      if (method === 'getnextblockvalidators') return unsupported();
      if (method === 'getvalidators') return reply(validators);
    });
    expect((await read()).result).toMatchObject({ validators });
    expect(calls[0]).toEqual(['getversion', 'getblockcount', 'getnextblockvalidators', 'getvalidators']);
  });

  it('bounds both validator attempts by a single deadline, including the legacy transport', async () => {
    jest.useFakeTimers();
    let aborted = false;
    const { calls, read } = fixture((method, _, signal) => {
      if (method === 'getnextblockvalidators') return new Promise(resolve => setTimeout(() => resolve(unsupported()), 35));
      if (method === 'getvalidators') return new Promise((_, reject) => signal.addEventListener('abort', () => {
        aborted = true;
        reject(new Error('aborted'));
      }));
    });
    const pending = read({ timeout: 50 });
    await jest.advanceTimersByTimeAsync(36);
    expect(calls[0]).toEqual(['getversion', 'getblockcount', 'getnextblockvalidators', 'getvalidators']);
    expect(aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(15);
    expect(aborted).toBe(true);
    expect((await pending).result).toMatchObject({ height: 83, validators: [] });
    expect(jest.getTimerCount()).toBe(0);
  });
});
