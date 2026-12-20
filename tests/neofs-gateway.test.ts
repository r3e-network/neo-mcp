import { dispatchEcosystemMetaTool, NEOFS_REST_GATEWAY } from '../src/handlers/ecosystem-tools';

const limit = 1024 * 1024;
const containerId = '3'.repeat(44);
const address = 'NiUs458jFbTH1DA3b9QyeDhMaD282h3iJg';
const query = (operation = 'network_info') =>
  dispatchEcosystemMetaTool('query_neofs', { network: 'testnet', operation, containerId, address });

function respond(parts: Uint8Array[], init: ResponseInit = {}) {
  const cancel = jest.fn();
  let count = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (count < parts.length) controller.enqueue(parts[count++]);
      else controller.close();
    },
    cancel,
  }, { highWaterMark: 0 });
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(stream, init));
  return { cancel, fetch, stream, pulled: () => count };
}

describe('NeoFS gateway reads', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test.each([
    ['network_info', '/v1/network-info'],
    ['container', '/v1/containers/' + containerId],
    ['account_balance', '/v1/accounting/balance/' + address],
  ])('preserves %s results, a UTF-8 BOM and split characters at the exact byte limit', async (operation, path) => {
    const body = Buffer.alloc(limit, 0x20);
    body.write('\uFEFF{"name":"节点"}');
    const split = body.indexOf('节') + 1;
    const { fetch, cancel } = respond([body.subarray(0, split), body.subarray(split)]);
    await expect(query(operation)).resolves.toMatchObject({
      result: { operation, n3Network: 'testnet', data: { name: '节点' } },
    });
    expect(fetch).toHaveBeenCalledWith(NEOFS_REST_GATEWAY + path, expect.anything());
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
  });

  test.each([null, '256'])('stops after the first excess byte with Content-Length %s', async length => {
    const headers = new Headers();
    if (length) headers.set('Content-Length', length);
    const { pulled, cancel, stream } = respond([
      Buffer.alloc(limit, 0x20), Buffer.from('1'), Buffer.from('2'),
    ], { headers });
    await expect(query()).rejects.toThrow('NeoFS gateway response exceeds the size limit');
    expect(pulled()).toBe(2);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  });

  test.each([
    [403, 'NeoFS gateway returned HTTP 403'],
    [200, 'NeoFS gateway response exceeds the size limit'],
  ] as const)('cancels a rejected HTTP %d response without reading its body', async (status, message) => {
    const { pulled, cancel } = respond([Buffer.from('{}')], {
      status, headers: { 'Content-Length': String(limit + 1) },
    });
    await expect(query()).rejects.toThrow(message);
    expect(pulled()).toBe(0);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  test.each([true, false])('does not await slow upstream cleanup after exceeding the limit (declared %s)', async declared => {
    const headers = new Headers();
    if (declared) headers.set('Content-Length', String(limit + 1));
    const { cancel } = respond([Buffer.alloc(limit + 1)], { headers });
    let release!: () => void;
    cancel.mockReturnValue(new Promise<void>(resolve => { release = resolve; }));
    try {
      const status = query().then(() => 'unexpected success', (error: Error) => error.message);
      const nextTurn = new Promise<string>(resolve => setImmediate(() => resolve('still pending')));
      expect(await Promise.race([status, nextTurn])).toBe('NeoFS gateway response exceeds the size limit');
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      release();
    }
  });

  test('the same ten-second deadline cancels a stalled body', async () => {
    jest.useFakeTimers();
    const cancel = jest.fn();
    const stream = new ReadableStream<Uint8Array>({ cancel });
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(stream));
    const result = expect(query()).rejects.toThrow('NeoFS gateway request timed out');
    await jest.advanceTimersByTimeAsync(10_000);
    expect(cancel).toHaveBeenCalledTimes(1);
    await result;
    expect(stream.locked).toBe(false);
  });
});
