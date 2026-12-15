import { config } from '../src/config';
import type { ContractService } from '../src/contracts/contract-service';
import { withExplorerSignal } from '../src/contracts/explorer-read';
import { callTool } from '../src/handlers/tool-handler';
import { resolveRoute } from '../src/registry/tool-registry';
import { NeoNetwork, NeoService } from '../src/services/neo-service';

const network = NeoNetwork.TESTNET;
const hash = '0x' + 'b'.repeat(64);
const root = '0x' + 'c'.repeat(64);
const block = {
  hash, index: 42, time: 1760000000000, size: 320, primary: 1, tx: [{script:'AQ=='}], witnesses: [{}],
};
const data = {
  view: 'summary-v1', network, hash, block_index: block.index, time_ms: block.time, size: block.size,
  tx_count: 1, witness_count: 1, primary_node: 1,
};
const enabled = config.n3index.enabled;
const original = globalThis.fetch;
beforeEach(() => {
  config.n3index.enabled = false;
  globalThis.fetch = jest.fn(async () => Response.json({data}));
});
afterEach(() => {
  config.n3index.enabled = enabled;
  globalThis.fetch = original;
});

const state = {
  network, blockHeight: 42, localRootIndex: 43, validatedRootIndex: 42, validated: true,
  root: { index: 42, roothash: root, witnesses: ['signature'] },
};

function setup(wait?: {method: string; gate: Promise<void>}) {
  const calls = {
    getBlock: jest.fn(async () => {
      if (wait?.method === 'getBlock') await wait.gate;
      return structuredClone(block);
    }),
    getBlockHash: jest.fn(async () => {
      if (wait?.method === 'getBlockHash') await wait.gate;
      return hash;
    }),
    getStateRootValidation: jest.fn(async () => {
      if (wait?.method === 'getStateRootValidation') await wait.gate;
      return structuredClone(state);
    }),
  };
  const listener = {};
  function read(options: {
    ref?: string | number; selected?: NeoNetwork; urls?: string[]; scope?: object;
    summary?: boolean; state?: boolean; signal?: AbortSignal;
  } = {}) {
    const { selected = network, ref = 42, urls = ['rpc1', 'rpc2'], scope = listener } = options;
    // Simulate the fresh service instances constructed by each MCP HTTP request.
    const service = { ...calls, getNetwork: () => selected, getRpcUrls: () => urls } as unknown as NeoService;
    const route = resolveRoute('get_block', {
      chain: 'n3', hashOrHeight: ref, network: selected,
      summaryOnly: options.summary ?? true, includeStateRoot: options.state ?? true,
    });
    return withExplorerSignal(options.signal, () => callTool(route.internalName, route.args,
      new Map([[selected, service]]), new Map([[selected, {} as ContractService]]), undefined, scope));
  }
  return { calls, read };
}

describe('in-flight public N3 block reads', () => {
  it.each([true, false])('joins root and canonical reads on index success or fallback (ok=%s)', async ok => {
    config.n3index.enabled = true;
    if (!ok) globalThis.fetch = jest.fn(async () => new Response(null, {status:503}));
    const { calls, read } = setup();
    const rows = await Promise.all(Array.from({length: 16}, () => read()));
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(calls.getBlockHash).toHaveBeenCalledTimes(1);
    expect(calls.getStateRootValidation).toHaveBeenCalledTimes(1);
    expect(calls.getBlock).toHaveBeenCalledTimes(ok ? 0 : 1);
    for (const row of rows) {
      expect(row.result).toMatchObject({hash, source: ok ? 'fura' : 'rpc', txcount: 1,
        stateRootValidation: {root: {index: 42, roothash:root}}});
      expect(JSON.stringify(row)).not.toContain('signature');
    }
    const [first, second] = rows.map(row => row.result as {stateRootValidation: {root: object}});
    expect(first.stateRootValidation.root).not.toBe(second.stateRootValidation.root);
    await read();
    expect(calls.getStateRootValidation).toHaveBeenCalledTimes(2);
  });

  it('joins mixed full and compact RPC readers without exposing shared nested arrays', async () => {
    const gate = new Promise<void>(resolve => setImmediate(resolve));
    const { calls, read } = setup({ method: 'getStateRootValidation', gate });
    const [a, b, compact, short] = await Promise.all([
      read({summary:false}), read({summary:false}), read(), read({state:false}),
    ]);
    expect(calls.getBlock).toHaveBeenCalledTimes(1);
    expect(calls.getBlockHash).not.toHaveBeenCalled();
    expect(calls.getStateRootValidation).toHaveBeenCalledTimes(1);
    const [first, second] = [a,b].map(row => row.result as typeof block & {stateRootValidation: typeof state});
    expect(first.tx).toEqual(block.tx);
    first.tx[0].script = 'changed';
    first.stateRootValidation.root.witnesses.pop();
    expect(second.tx).toEqual(block.tx);
    expect(second.stateRootValidation.root.witnesses).toEqual(['signature']);
    expect(compact.result).not.toHaveProperty('tx');
    expect(short.result).not.toHaveProperty('stateRootValidation');
  });

  it('isolates networks, ordered RPC lists, listeners and block references', async () => {
    const { calls, read } = setup();
    await Promise.all([read(), read({scope:{}}), read({urls:['rpc2','rpc1']}),
      read({selected:NeoNetwork.MAINNET}), read({ref:hash}), read({ref:hash.slice(2).toUpperCase()})]);
    expect(calls.getBlock).toHaveBeenCalledTimes(5);
  });

  it('allows a fresh attempt after a shared failure', async () => {
    const { calls, read } = setup();
    calls.getBlock.mockRejectedValueOnce(new Error('timeout'));
    const opts = {summary:false};
    expect((await Promise.all([read(opts),read(opts)])).every(row => row.error)).toBe(true);
    expect(calls.getStateRootValidation).not.toHaveBeenCalled();
    expect((await read(opts)).result).toMatchObject({hash});
    expect(calls.getBlock).toHaveBeenCalledTimes(2);
  });

  it.each(['body', 'summary', 'root', 'hash'])('releases a reader during %s without waiting or affecting others', async phase => {
    config.n3index.enabled = phase === 'hash';
    const controller = new AbortController();
    const which = phase === 'root' ? 'getStateRootValidation' : phase === 'hash' ? 'getBlockHash' : 'getBlock';
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { calls, read } = setup({ method: which, gate });
    const opts = {summary:phase!=='body' && phase!=='root',ref: hash};
    const canceled = read({...opts, signal:controller.signal});
    const active = read(opts);
    await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    try {
      expect(await Promise.race([canceled, new Promise(resolve => setImmediate(resolve))])).toHaveProperty('error');
    } finally {
      release();
    }
    expect((await active).result).toMatchObject({hash});
    expect(calls[which]).toHaveBeenCalledTimes(1);
    expect(calls.getStateRootValidation).toHaveBeenCalledTimes(1);
    const stopped = await read({...opts,signal:controller.signal});
    expect(stopped).toHaveProperty('error');
    expect(calls[which]).toHaveBeenCalledTimes(1);
  });
  it('never starts a state lookup after the only full reader leaves', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { calls, read } = setup({ method: 'getBlock', gate });
    const controller = new AbortController();
    const canceled = read({summary:false,signal:controller.signal});
    controller.abort();
    release();
    expect(await canceled).toHaveProperty('error');
    expect(calls.getStateRootValidation).not.toHaveBeenCalled();
  });
});
