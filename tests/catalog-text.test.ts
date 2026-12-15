import { NeoMcpServer } from '../src/index';
import { createPublicToolDispatcher } from '../src/handlers/public-tool-dispatch';

const apps = [{
  appId: 'miniapp-example', name: 'Hello "Neo"\\\n世界', description: 'A  B\t C',
  supportedNetworks: ['neo-n3-testnet'], releaseSha256: '0a'.repeat(32),
}];
const payload = { count: 1, limit: 8, offset: 0, nextOffset: null, apps };

describe('paged catalog text on the MCP transport', () => {
  // Use the actual response adapter without opening any services or transports.
  function dispatchWith(result: unknown) {
    const adapter = NeoMcpServer.prototype;
    return createPublicToolDispatcher({
      initializeServices: async () => undefined,
      invoke: async () => result,
      success: (response: unknown, name: string) => adapter['formatDelegatedToolResponse'](response, name),
      failure: (error) => { throw error; },
    });
  }

  it('retains the exact page and digest without structural whitespace', async () => {
    const dispatch = dispatchWith({ result: payload });
    const response = await dispatch('list_apps', { limit: 8 });
    const { text } = response.content[0];
    expect(JSON.parse(text)).toEqual(payload);
    expect(text).toBe(JSON.stringify(payload));
    expect(Buffer.byteLength(text)).toBeLessThan(Buffer.byteLength(JSON.stringify(payload, null, 2)));
  });

  it('handles empty pages reached via an offset alone', async () => {
    const empty = { ...payload, offset: 8, apps: [] };
    const dispatch = dispatchWith({ result: empty });
    expect((await dispatch('list_apps', { offset: 8 })).content[0].text).toBe(JSON.stringify(empty));
  });

  it('leaves unpaged lists and other tools formatted as before', async () => {
    const full = { count: 1, apps: [{ appId: 'miniapp-example' }] };
    const complete = await dispatchWith({ result: full })('list_apps', { kind: 'miniapps' });
    expect(complete.content[0].text).toBe(JSON.stringify(full, null, 2));
    const other = await dispatchWith({ result: payload })('list_skills', {});
    expect(other.content[0].text).toBe(JSON.stringify(payload, null, 2));
  });

  it('leaves the error envelope unchanged', async () => {
    const error = { code: 123, message: 'unavailable' };
    const dispatch = dispatchWith({ error });
    expect(await dispatch('list_apps', { limit: 8 })).toEqual({
      isError: true, content: [{ type: 'text', text: JSON.stringify(error) }],
    });
  });
});
