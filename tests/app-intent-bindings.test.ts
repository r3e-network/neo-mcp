import { dispatchAppIntentTool as dispatch, clearAppIntentCatalogCache } from '../src/handlers/app-intent-tools';
import { handleError } from '../src/utils/error-handler';
import { NeoMcpServer } from '../src/index';
import { callTool } from '../src/handlers/tool-handler';
import { createPublicToolDispatcher } from '../src/handlers/public-tool-dispatch';

const originalFetch = global.fetch;
const main = 'neo-n3-mainnet';
const testnet = 'neo-n3-testnet';
const supported = [main, testnet];
const appId = 'miniapp-demo';
const version = '1.0.0';
const mainHash = '0x' + 'ab'.repeat(20);
const testHash = '0x' + 'cd'.repeat(20);
const contracts = { [main]: mainHash, [testnet]: testHash };
const manifestUrl = 'https://cdn.neoos.network/miniapps/demo/1.0.0/0123456789abcdef/neo-manifest.json';
const actions = [
  { id: 'query', mode: 'read', chain: 'n3' },
  { id: 'create', mode: 'write', chain: 'n3', contract: mainHash },
  { id: 'check', mode: 'read', chain: 'n3', contract: testHash },
];
const skill = (id: string, refs: string[]) => ({
  id, name: id, description: 'Review a published operation.', capability_ids: refs,
});
const skills = [skill('review', ['query', 'create']), skill('inspect', ['query', 'check']),
  skill('unavailable', ['create', 'check'])];

function publish(app: Record<string, unknown> = {}, release: Record<string, unknown> = {}) {
  const manifest = {
    id: appId, version, contracts, supported_networks: supported, intent_capabilities: actions, skills, ...release,
  };
  const entry = {
    app_id: appId, slug: 'demo', version, supported_networks: supported, default_network: main,
    release_sha256: '0123456789abcdef'.repeat(4), manifest_url: manifestUrl,
    contracts, skills, intent_capabilities: manifest.intent_capabilities, ...app,
  };
  global.fetch = jest.fn(async (url) => {
    if (String(url) === manifestUrl) return Response.json(manifest);
    const games = String(url).endsWith('/minigames.json');
    return Response.json({ kind: games ? 'minigames' : 'miniapps', apps: games ? [] : [entry] });
  }) as typeof fetch;
}

const inspect = (network?: string) => dispatch('get_app_capabilities', { appId, network });
const draft = (action: string, network?: string) => dispatch('draft_app_intent', { appId, action, network });
beforeEach(() => clearAppIntentCatalogCache());
afterEach(() => {
  clearAppIntentCatalogCache();
  global.fetch = originalFetch;
  jest.restoreAllMocks();
});

test.each([true, false])('binds each fixed address to its own network, projected=%s', async projected => {
  publish(projected ? {} : { intent_capabilities: undefined, skills: undefined });
  const networks = { query: supported, create: [main], check: [testnet] };
  const first = await inspect(testnet);
  expect(first).toMatchObject({
    capabilities: actions, supportedNetworks: supported, capabilityNetworks: networks,
    networkScope: { appSupported: true, capabilityIds: ['query', 'check'] },
  });
  (first.capabilityNetworks as Record<string, string[]>).create.push(testnet);
  expect(await inspect(main)).toMatchObject({
    capabilities: actions, capabilityNetworks: networks,
    networkScope: { appSupported: true, capabilityIds: ['query', 'create'] },
  });
  await expect(draft('create', testnet)).rejects.toThrow('network_not_supported');
  await expect(draft('check', main)).rejects.toThrow('network_not_supported');
  await expect(draft('create', main)).resolves.toMatchObject({ network: main, canSign: false, canBroadcast: false });
  await expect(draft('check', testnet)).resolves.toMatchObject({ network: testnet });
  expect(global.fetch).toHaveBeenCalledTimes(2);
});

test('MCP exposes compact network options and actionable errors without loading chain services', async () => {
  publish({ default_network: testnet });
  const adapter = NeoMcpServer.prototype;
  const call = createPublicToolDispatcher({
    initializeServices: async () => { throw Error('Unexpected chain service initialization'); },
    invoke: route => callTool(route.internalName, route.args, new Map(), new Map()),
    success: (result, name) => adapter['formatDelegatedToolResponse'](result, name),
    failure: error => { throw error; },
  });
  const { text } = (await call('get_app_capabilities', { appId, network: testnet })).content[0];
  const data = JSON.parse(text);
  expect(data.networkScope.capabilityIds).toEqual(['query', 'check']);
  expect(data.capabilityNetworks.create).toEqual([main]);
  expect(text).toBe(JSON.stringify(data));
  const denied = await call('draft_app_intent', { appId, action: 'create' });
  expect(denied).toMatchObject({ isError: true });
  expect(denied.content[0].text).toContain(main);
  expect(denied.content[0].text).not.toContain(testnet);
  const scoped = await call('list_skills', { appId, network: testnet });
  expect(JSON.parse(scoped.content[0].text).skills).toMatchObject([{ skill: { id: 'inspect' } }]);
  expect(global.fetch).toHaveBeenCalledTimes(2);
});

test('never silently selects another chain when the default excludes a write action', async () => {
  publish({ default_network: testnet });
  const err = await draft('create').then(() => null, error => error);
  expect(err).toBeInstanceOf(Error);
  const { error } = handleError(err);
  expect(error.message).toContain('network_not_supported');
  expect(error.message).toContain(main);
  expect(error.message).not.toContain(testnet);
  expect(await draft('create', main)).toMatchObject({ network: main, canSign: false, canBroadcast: false });
});

test('requires an explicit network for writes without a default on multi-network apps', async () => {
  publish({ default_network: undefined });
  await expect(draft('create')).rejects.toThrow('network_required');
  await expect(draft('create', main)).resolves.toMatchObject({ network: main });
  await expect(draft('query')).resolves.toMatchObject({ network: main });
});

test('an exact action ID outranks a method alias bound to a different network', async () => {
  publish({}, { intent_capabilities: [{ ...actions[0], method: 'create' }, ...actions.slice(1)] });
  await expect(draft('create', testnet)).rejects.toThrow('network_not_supported');
  await expect(draft('create', main)).resolves.toMatchObject({ requiresUserSignature: true });
});

test('requires an action ID if several networks publish the same method', async () => {
  publish({}, { intent_capabilities: [actions[0], ...actions.slice(1).map(a => ({ ...a, method: 'invoke' }))] });
  await expect(draft('invoke', main)).rejects.toThrow('action_ambiguous');
  await expect(draft('check', testnet)).resolves.toMatchObject({ network: testnet });
});

test('intersects release, explicit action, contract and app scopes without changing the declaration', async () => {
  const narrowed = [actions[0], { ...actions[1], networks: [testnet] }, actions[2]];
  publish({}, { intent_capabilities: narrowed, supported_networks: [main] });
  expect(await inspect(testnet)).toMatchObject({
    supportedNetworks: supported, capabilities: narrowed,
    capabilityNetworks: { query: [main], create: [], check: [] },
    networkScope: { appSupported: false, capabilityIds: [] },
  });
  await expect(draft('create')).rejects.toThrow('network_not_supported');
  await expect(draft('check', testnet)).rejects.toThrow('network_not_supported');
});

test('the same nonzero hash can be valid on both networks', async () => {
  const both = { [main]: mainHash, [testnet]: mainHash };
  publish({ contracts: both }, { contracts: { [main]: mainHash.toUpperCase(), [testnet]: mainHash.slice(2) } });
  expect(await inspect()).toMatchObject({ capabilityNetworks: { create: supported, check: [] } });
  for (const network of supported) expect(await draft('create', network)).toMatchObject({ network });
});

test.each([
  [{ contracts: { [main]: testHash } }, {}],
  [{}, { contracts: { [main]: testHash } }],
  [{ contracts: undefined }, { contracts: undefined }],
  [{ contracts: {} }, {}],
  [{}, { contracts: { [testnet]: testHash } }],
])('an unverified contract binding cannot produce an eligible app action %#', async (app, release) => {
  publish(app, release);
  expect(await inspect(main)).toMatchObject({ capabilityNetworks: { query: supported, create: [] } });
  await expect(draft('create', main)).rejects.toThrow('network_not_supported');
  expect(await draft('query', main)).toMatchObject({ network: main });
});

test.each(['0x' + '0'.repeat(40), '0x123', '0x' + 'z'.repeat(40)])('invalid fixed contract %s stays unavailable', async contract => {
  const declarations = [actions[0], { ...actions[1], contract }, actions[2]];
  publish({}, { intent_capabilities: declarations });
  await expect(draft('create', main)).rejects.toThrow('network_not_supported');
});

test('only lists skills whose entire sequence fits the chosen network, even across shared scans', async () => {
  publish();
  const scan = (network?: string, targeted = false) => dispatch('list_skills', {
    network, ...(targeted ? { appId } : {}),
  });
  const [one, two, all] = await Promise.all([scan(main), scan(testnet), scan()]);
  expect(one).toMatchObject({ count: 1, skills: [{ skill: skills[0], supportedNetworks: [main] }] });
  expect(two).toMatchObject({ count: 1, skills: [{ skill: skills[1], supportedNetworks: [testnet] }] });
  expect(all).toMatchObject({ count: 3, skills: [
    { supportedNetworks: [main] }, { supportedNetworks: [testnet] }, { supportedNetworks: [] },
  ] });
  ((one.skills as Array<{ supportedNetworks: string[] }>)[0].supportedNetworks).length = 0;
  expect(await scan(main, true)).toMatchObject({ count: 1, skills: [{ supportedNetworks: [main] }] });
  expect(await scan(main)).toMatchObject({ count: 1, skills: [{ supportedNetworks: [main] }] });
  expect(await scan('neo-x-mainnet')).toMatchObject({ count: 0, skills: [] });
  expect(global.fetch).toHaveBeenCalledTimes(3);
});

test.each(['list_apps', 'list_skills', 'get_app_capabilities', 'draft_app_intent'])(
  '%s rejects non-string network choices before any fetch',
  async name => {
    publish();
    await expect(dispatch(name, { appId, action: 'create', network: [main] })).rejects.toThrow('network_invalid');
    expect(global.fetch).not.toHaveBeenCalled();
  },
);
