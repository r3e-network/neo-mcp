import { fetchN3Index } from '../src/contracts/n3index-rest-client';
import { fetchBlockscout } from '../src/contracts/blockscout-client';
import { withExplorerSignal } from '../src/contracts/explorer-read';
import { NeoNetwork } from '../src/services/neo-service';

const network = NeoNetwork.MAINNET;
const response = () => new Response(JSON.stringify({ data: [{ value: 1 }] }));

function deferred() {
  let finish!: (value: Response) => void;
  const promise = new Promise<Response>(resolve => { finish = resolve; });
  return { promise, finish };
}

test('same reads share only pending work, retain per-reader ownership and honor refresh', async () => {
  const load = jest.fn(async () => response());
  const read = () => fetchN3Index<{ data: { value: number }[] }>(network, 'blocks', { limit: 20 }, undefined, load);
  const results = await Promise.all(Array.from({ length: 24 }, read));
  expect(load).toHaveBeenCalledTimes(1);
  results[0]!.data[0].value = 2;
  expect(results[1]!.data[0].value).toBe(1);
  await read();
  expect(load).toHaveBeenCalledTimes(2);
});

test('different networks, pages and adapters stay separate', async () => {
  const a = jest.fn(async () => response());
  const b = jest.fn(async () => response());
  await Promise.all([
    fetchN3Index(network, 'blocks', {}, undefined, a),
    fetchN3Index(NeoNetwork.TESTNET, 'blocks', {}, undefined, a),
    fetchN3Index(network, 'blocks', { offset: 1 }, undefined, a),
    fetchN3Index(network, 'blocks', {}, undefined, b),
    fetchBlockscout('neox-mainnet', 'blocks', {}, undefined, a),
  ]);
  expect(a).toHaveBeenCalledTimes(4);
  expect(b).toHaveBeenCalledTimes(1);
});

test('only the last abort stops a shared stream and an abandoned request cannot evict its replacement', async () => {
  const old = deferred();
  const fresh = deferred();
  const load = jest.fn().mockReturnValueOnce(old.promise).mockReturnValue(fresh.promise);
  const read = (signal?: AbortSignal) => withExplorerSignal(signal,
    () => fetchBlockscout('neox-mainnet', 'blocks', {}, undefined, load));
  const first = new AbortController();
  const second = new AbortController();
  const one = read(first.signal);
  const two = read(second.signal);
  first.abort();
  await expect(one).rejects.toThrow(/canceled/);
  expect(load.mock.calls[0][1].signal.aborted).toBe(false);
  second.abort();
  await expect(two).rejects.toThrow(/canceled/);
  expect(load.mock.calls[0][1].signal.aborted).toBe(true);
  const third = read();
  old.finish(response());
  await new Promise(resolve => setImmediate(resolve));
  const fourth = read();
  fresh.finish(response());
  await expect(Promise.all([third, fourth])).resolves.toHaveLength(2);
  expect(load).toHaveBeenCalledTimes(2);
});

test('already canceled reads do not dispatch and body cancellation releases the stream', async () => {
  const controller = new AbortController();
  const cancel = jest.fn();
  const load = jest.fn(async () => new Response(new ReadableStream({ cancel })));
  const read = () => fetchN3Index(network, 'blocks', {}, controller.signal, load);
  const pending = read();
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await expect(pending).rejects.toThrow(/canceled/);
  await expect(read()).rejects.toThrow(/canceled/);
  expect(load).toHaveBeenCalledTimes(1);
  expect(cancel).toHaveBeenCalledTimes(1);
});

test('failure is never cached and the deadline also covers stalled decoding', async () => {
  jest.useFakeTimers();
  try {
    const load = jest.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce({ ok: true, json: () => new Promise(() => {}) })
      .mockResolvedValueOnce(response());
    const read = () => fetchN3Index(network, 'blocks', {}, undefined, load);
    await expect(read()).rejects.toThrow(/503/);
    const stalled = expect(read()).rejects.toThrow(/timed out/);
    await jest.advanceTimersByTimeAsync(12000);
    await stalled;
    await expect(read()).resolves.toEqual({ data: [{ value: 1 }] });
    expect(load).toHaveBeenCalledTimes(3);
  } finally { jest.useRealTimers(); }
});

test('transfer history refuses absent or mismatched data', async () => {
  const hash = '0x' + 'a'.repeat(40);
  const load = jest.fn().mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(JSON.stringify([{
      network: 'testnet', txid: 'tx', contract_hash: hash, amount_raw: '1',
    }])));
  for (let i = 0; i < 2; i++) {
    await expect(fetchN3Index(network, `tokens/${hash}/transfers`, {}, undefined, load))
      .rejects.toThrow(/history unavailable/);
  }
});

test('carries large event integers exactly across the shared N3 response without changing normal fields', async () => {
  const large = '90071992547409931234567';
  const read = jest.fn(async () => new Response(
    `{"data":[{"event_data":{"value":${large},"delta":-${large},"count":42,"fraction":1.25},"state":[${large},"001"]}],"paging":{"offset":5}}`,
  ));
  const request = () => fetchN3Index(network, 'contracts/0x' + 'a'.repeat(40) + '/events', {offset:5}, undefined, read);
  const pages = await Promise.all([request(), request()]);
  expect(read).toHaveBeenCalledTimes(1);
  for (const page of pages) expect(page).toEqual({
    data: [{event_data:{value:large,delta:'-'+large,count:42,fraction:1.25},state:[large,'001']}],
    paging:{offset:5},
  });
  await expect(fetchN3Index(network, 'blocks', {}, undefined, read)).resolves.toMatchObject({
    data: [{event_data:{value:Number(large)}}],
  });
});
