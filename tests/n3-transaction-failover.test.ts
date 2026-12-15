import * as neonJs from '@cityofzion/neon-js';
import { handleN3TransactionStatus, readApplicationLogDetail } from '../src/handlers/n3-transaction-status';
import { NEO_NETWORK_MAGIC, NeoNetwork, NeoService } from '../src/services/neo-service';
import { createRpcClient, withTransactionNetwork } from '../src/utils/rpc-client';

const hash = '0x' + '34'.repeat(32);
const network = NeoNetwork.MAINNET;
const { mainnet, testnet } = NEO_NETWORK_MAGIC;
const endpoints = [1, 2, 3].map(port => 'http://127.0.0.1:' + port);
const log = { txid: hash, executions: [{ trigger: 'Application', vmstate: 'HALT' }] };
const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result });
const version = (magic: unknown) => reply({ protocol: { network: magic } });

function fixture(unavailable: string[], backupMagic: unknown, count = 2) {
  const calls: string[][] = [[], [], []];
  const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const index = endpoints.indexOf(String(url));
    const { method } = JSON.parse(String(init?.body));
    calls[index].push(method);
    if (index === 0 && unavailable.includes(method)) return new Response(null, { status: 503 });
    if (method === 'getversion') return version(index === 1 ? backupMagic : mainnet);
    if (method === 'getapplicationlog') return reply(log);
    if (method === 'getrawtransaction') return reply({ hash, confirmations: 2 });
    if (method === 'getblockcount') return reply(500);
    throw new Error('Unexpected RPC ' + method);
  });
  const service = new NeoService(endpoints.slice(0, count), network);
  const detail = () => readApplicationLogDetail(service, network, hash, true);
  const status = () => handleN3TransactionStatus({ network, hash }, service);
  return { calls, detail, status, fetchMock, recover() { backupMagic = mainnet; } };
}

describe('N3 transaction evidence on multiple RPC endpoints', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it.each([testnet, String(mainnet), null])('rejects an unverified log endpoint (%j) and retries later', async magic => {
    const { calls, detail, recover } = fixture(['getapplicationlog'], magic);
    await expect(detail()).rejects.toThrow(/network/i);
    expect(calls).toEqual([['getversion', 'getapplicationlog'], ['getversion'], []]);
    recover();
    await expect(detail()).resolves.toMatchObject({ network, txid: hash });
    await expect(detail()).resolves.toMatchObject({ network, txid: hash });
    expect(calls[1]).toEqual(['getversion', 'getversion', 'getapplicationlog', 'getapplicationlog']);
  });

  it('does not report a transaction supplied by a different network', async () => {
    const { calls, status } = fixture(['getrawtransaction'], testnet);
    await expect(status()).resolves.toMatchObject({ error: expect.anything() });
    expect(calls).toEqual([['getversion', 'getrawtransaction'], ['getversion'], []]);
  });

  it('preserves only confirmed inclusion when the tip and log would come from a different network', async () => {
    const { calls, status } = fixture(['getapplicationlog', 'getblockcount'], testnet);
    await expect(status()).resolves.toMatchObject({
      result: { status: 'confirmed', blockNumber: null, succeeded: null, vmState: null },
    });
    expect(calls[1]).toEqual(['getversion']);
  });

  it('shares one probe for parallel reads and skips the wrong node in favor of a verified one', async () => {
    const { calls, status } = fixture(['getapplicationlog', 'getblockcount'], testnet, 3);
    await expect(status()).resolves.toMatchObject({
      result: { status: 'confirmed', blockNumber: 498, succeeded: true },
    });
    expect(calls[0].filter(method => method === 'getversion')).toHaveLength(1);
    expect(calls[1]).toEqual(['getversion']);
    expect(calls[2][0]).toBe('getversion');
    expect(calls[2].slice(1).sort()).toEqual(['getapplicationlog', 'getblockcount']);
  });

  it('ties initial getversion to its actual URL even if it was served by a backup', async () => {
    const { calls, detail, fetchMock } = fixture([], mainnet);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(detail()).resolves.toMatchObject({ network, txid: hash });
    expect(calls).toEqual([['getversion', 'getapplicationlog'], ['getversion'], []]);
  });

  it('keeps definitive transaction errors from verified nodes and does not ask the next one', async () => {
    const { calls, status, fetchMock } = fixture([], mainnet);
    fetchMock.mockResolvedValueOnce(version(mainnet)).mockResolvedValueOnce(
      Response.json({ jsonrpc: '2.0', id: 2, error: { code: -100, message: 'Unknown transaction' } }),
    );
    await expect(status()).resolves.toMatchObject({ result: { status: 'unknown' } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(calls[1]).toEqual([]);
  });

  it('does not change unrelated block count readers using the same client', async () => {
    const fetchMock = jest.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(reply(500));
    const client = createRpcClient(endpoints.slice(0, 2), 500, fetchMock, mainnet);
    await expect(client.getBlockCount()).resolves.toBe(500);
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).method)).toEqual(['getblockcount', 'getblockcount']);
  });

  it('charges verification to the same hop and lets a shorter reader leave a shared probe', async () => {
    jest.useFakeTimers();
    const methods: string[] = [];
    const fetchMock: typeof fetch = async (url, init) => {
      const { method } = JSON.parse(String(init?.body));
      methods.push(method);
      if (method === 'getversion') {
        await new Promise(resolve => setTimeout(resolve, 35));
        return version(mainnet);
      }
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('abort'))));
    };
    const client = createRpcClient(endpoints.slice(0, 2), 50, fetchMock, mainnet);
    const query = () => new neonJs.rpc.Query({ method: 'getblockcount', params: [] });
    const read = (timeout: number) => withTransactionNetwork(() => client.execute(query(), { timeout }));
    const first = expect(read(50)).rejects.toMatchObject({ name: 'RpcDeadlineError' });
    const short = expect(read(10)).rejects.toMatchObject({ name: 'RpcDeadlineError' });
    await jest.advanceTimersByTimeAsync(11);
    await short;
    expect(methods).toEqual(['getversion']);
    await jest.advanceTimersByTimeAsync(40);
    await first;
    expect(methods).toEqual(['getversion', 'getblockcount']);
    expect(jest.getTimerCount()).toBe(0);
  });
});
