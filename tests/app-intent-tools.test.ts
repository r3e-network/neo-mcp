import { handleError } from '../src/utils/error-handler';
import { dispatchAppIntentTool, clearAppIntentCatalogCache } from '../src/handlers/app-intent-tools';

const catalog = { apps: [{
  appId: 'demo', name: 'Demo', version: '1.0.0',
  supported_networks: ['neo-n3-testnet'], default_network: 'neo-n3-testnet',
  capabilities: [{ id: 'open', name: 'Open', mode: 'read' }, {
    id: 'pay', name: 'Pay', mode: 'write', required: ['recipient', 'amount'],
  }],
}] };

beforeEach(() => {
  clearAppIntentCatalogCache();
  (global.fetch as jest.Mock) = jest.fn(async (url: string) => new Response(JSON.stringify(
    String(url).includes('minigames.json') ? { apps: [] } : catalog,
  ), { status: 200 }));
});

test('lists apps and returns a deterministic non-executable open intent', async () => {
  const listed = await dispatchAppIntentTool('list_apps', { query: 'demo' });
  expect(listed).toMatchObject({ count: 1 });
  const first = await dispatchAppIntentTool('draft_app_intent', { appId: 'demo', action: 'open', network: 'neo-n3-testnet' });
  const second = await dispatchAppIntentTool('draft_app_intent', { appId: 'demo', action: 'open', network: 'neo-n3-testnet' });
  expect(first).toMatchObject({ status: 'draft', execution: 'open_app', canSign: false, canBroadcast: false, transaction: null });
  expect(first.intentId).toBe(second.intentId);
});

test('returns declarative skills only when they reference declared capabilities', async () => {
  clearAppIntentCatalogCache();
  const skill = { id: 'payment-flow', name: 'Payment flow', description: 'Prepare a reviewed payment.', capability_ids: ['pay'], audience: ['user', 'assistant'] };
  (global.fetch as jest.Mock)
    .mockImplementationOnce(async () => new Response(JSON.stringify({ apps: [{ ...catalog.apps[0], skills: [skill] }] }), { status: 200 }))
    .mockImplementationOnce(async () => new Response(JSON.stringify({ apps: [] }), { status: 200 }));
  const result = await dispatchAppIntentTool('get_app_capabilities', { appId: 'demo' });
  expect(result).toMatchObject({ skillSchemaVersion: 'neoos.skill-manifest/v1', skills: [skill], canSign: false, canBroadcast: false });
  clearAppIntentCatalogCache();
  (global.fetch as jest.Mock).mockResolvedValue(new Response(JSON.stringify({ apps: [{ ...catalog.apps[0], skills: [{ ...skill, capability_ids: ['missing'] }] }] })));
  await expect(dispatchAppIntentTool('get_app_capabilities', { appId: 'demo' })).rejects.toThrow('invalid_skills');
});

test('lists skills through the same trusted catalog and never exposes execution authority', async () => {
  clearAppIntentCatalogCache();
  const skill = { id: 'payment-flow', name: 'Payment flow', description: 'Prepare a reviewed payment.', capability_ids: ['pay'], keywords: ['send'] };
  (global.fetch as jest.Mock).mockResolvedValue(new Response(JSON.stringify({ apps: [{ ...catalog.apps[0], skills: [skill] }] })));
  const result = await dispatchAppIntentTool('list_skills', { appId: 'demo', query: 'send' });
  expect(result).toMatchObject({ skillSchemaVersion: 'neoos.skill-manifest/v1', count: 1, readOnly: true, canSign: false, canBroadcast: false });
  expect((result.skills as Array<{ skill: typeof skill }>)[0].skill).toEqual(skill);
});

test('requires declared write action parameters and wallet metadata', async () => {
  const draft = await dispatchAppIntentTool('draft_app_intent', { appId: 'demo', action: 'pay', network: 'neo-n3-testnet', params: {} });
  expect(draft).toMatchObject({ status: 'needs_clarification', requiresUserSignature: true });
  expect((draft.validation as { missing: string[] }).missing).toEqual(expect.arrayContaining(['recipient', 'amount']));
  await expect(dispatchAppIntentTool('draft_app_intent', { appId: 'demo', action: 'unknown', network: 'neo-n3-testnet' })).rejects.toThrow('action_not_declared');
});

test('refuses catalog redirects before leaving the trusted host', async () => {
  (global.fetch as jest.Mock).mockImplementation(async (_url, options) => {
    expect(options.redirect).toBe('error');
    throw new TypeError('fetch failed');
  });
  await expect(dispatchAppIntentTool('list_apps', {})).rejects.toThrow('fetch failed');
});

test('rejects an oversized catalog before parsing it', async () => {
  const response = new Response('untrusted body', {
    headers: { 'content-length': String(4 * 1024 * 1024 + 1) },
  });
  (global.fetch as jest.Mock).mockResolvedValue(response);
  await expect(dispatchAppIntentTool('list_apps', {})).rejects.toThrow('response exceeds');
  expect(response.bodyUsed).toBe(true);
});

test('rejects a malformed catalog instead of reporting an empty app fleet', async () => {
  (global.fetch as jest.Mock).mockImplementation(async () => Response.json({ error: 'unavailable' }));
  await expect(dispatchAppIntentTool('list_apps', {})).rejects.toThrow('catalog_invalid_apps');
});

const paymentSchema = {
  type: 'object', additionalProperties: false, required: ['recipient', 'amount', 'route'],
  properties: {
    recipient: { type: 'string', pattern: '^N[a-zA-Z0-9]{4}$' },
    amount: { type: 'integer', minimum: 1, maximum: 100 },
    route: { type: 'object', additionalProperties: false, required: ['token'], properties: { token: { type: 'string', enum: ['GAS', 'NEO'] } } },
  },
};
const validPayment = { recipient: 'Nabcd', amount: 2, route: { token: 'GAS' } };

function mockCapability(capability: Record<string, unknown>, appOverrides: Record<string, unknown> = {}) {
  (global.fetch as jest.Mock).mockResolvedValue(new Response(JSON.stringify({ apps: [{
    ...catalog.apps[0], ...appOverrides, capabilities: [{ id: 'pay', mode: 'write', ...capability }],
  }] })));
}
function draft(params: unknown = validPayment, extra: Record<string, unknown> = {}) {
  return dispatchAppIntentTool('draft_app_intent', { appId: 'demo', action: 'pay', walletAddress: 'public-wallet-hint', params, ...extra });
}

test.each([
  {},
  { ...validPayment, amount: '2' },
  { ...validPayment, amount: 0 },
  { ...validPayment, amount: 101 },
  { ...validPayment, amount: 1.5 },
  { ...validPayment, recipient: 'wrong' },
  { ...validPayment, extra: true },
  { ...validPayment, route: {} },
  { ...validPayment, route: { token: 'FAKE' } },
  { ...validPayment, route: { token: 'GAS', extra: true } },
])('rejects schema-invalid payment %#', async (params) => {
  mockCapability({ input_schema: paymentSchema });
  expect(await draft(params)).toMatchObject({ validation: { valid: false }, status: 'needs_clarification', transaction: null });
});

test('accepts schema-valid parameters without modifying them or enabling execution', async () => {
  mockCapability({ input_schema: paymentSchema });
  expect(await draft()).toMatchObject({ validation: { valid: true }, params: validPayment, canSign: false, canBroadcast: false, requiresUserReview: true, transaction: null });
});

test.each([
  null,
  { type: 'object', properties: { amount: { type: 'made-up-type' } } },
  { type: 'object', unsupportedConstraint: true },
  { type: 'object', properties: { amount: { type: 'string', format: 'unknown-format' } } },
  { $ref: 'https://untrusted.example/schema.json' },
  { $schema: 'https://untrusted.example/dialect', type: 'object' },
])('fails closed for invalid or unsupported schema %#', async (input_schema) => {
  mockCapability({ input_schema });
  await expect(draft()).rejects.toThrow(/intent_schema_must_be_closed/);
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

test.each([undefined, 'http://json-schema.org/draft-07/schema#', 'https://json-schema.org/draft/2019-09/schema', 'https://json-schema.org/draft/2020-12/schema'])('supports declared dialect %s', async ($schema) => {
  mockCapability({ input_schema: { ...paymentSchema, $schema } });
  expect(await draft()).toMatchObject({ validation: { valid: true } });
});

test('does not fill defaults to satisfy required parameters', async () => {
  mockCapability({ input_schema: { type: 'object', additionalProperties: false, required: ['amount'], properties: { amount: { type: 'integer', default: 1 } } } });
  expect(await draft({})).toMatchObject({ params: {}, validation: { valid: false, missing: ['amount'] } });
});

test.each([null, [], 'amount=2', { amount: NaN }, { amount: Infinity }, { amount: undefined }, { amount: BigInt(2) }, { amount: 'x'.repeat(16385) }])('rejects malformed or oversized parameter payload %# before fetching', async (params) => {
  await expect(draft(params)).rejects.toThrow('bounded JSON object');
  expect(global.fetch).not.toHaveBeenCalled();
});

test('rejects cyclic and overly nested parameters', async () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  await expect(draft(cyclic)).rejects.toThrow('bounded JSON object');
  let nested: Record<string, unknown> = {};
  for (let i = 0; i < 18; i++) nested = { nested };
  await expect(draft(nested)).rejects.toThrow('bounded JSON object');
});

test('snapshots nested parameters before asynchronous catalog loading', async () => {
  mockCapability({ input_schema: paymentSchema });
  const params = { ...validPayment, route: { ...validPayment.route } };
  const pending = draft(params);
  params.amount = 999;
  params.route.token = 'FAKE';
  expect(await pending).toMatchObject({ params: validPayment, validation: { valid: true } });
});

test('fingerprint ignores object property insertion order', async () => {
  mockCapability({ input_schema: paymentSchema });
  const first = await draft();
  const second = await draft({ route: { token: 'GAS' }, amount: 2, recipient: 'Nabcd' });
  expect(first.intentId).toBe(second.intentId);
});

test('capability cannot expand application networks', async () => {
  mockCapability({ networks: ['neo-n3-mainnet'] });
  await expect(draft(validPayment, { network: 'neo-n3-mainnet' })).rejects.toThrow('network_not_supported');
});

test('rejects an application default outside the capability intersection', async () => {
  mockCapability({ networks: ['neo-n3-testnet'] }, { default_network: 'neo-n3-mainnet', supported_networks: ['neo-n3-mainnet', 'neo-n3-testnet'] });
  await expect(draft()).rejects.toThrow('network_not_supported');
  expect(await draft(validPayment, { network: 'neo-n3-testnet' })).toMatchObject({ network: 'neo-n3-testnet' });
});

test('rejects unsupported tool names before reading the catalog', async () => {
  await expect(dispatchAppIntentTool('sign_app_intent', {})).rejects.toThrow('unknown_app_intent_tool');
  expect(global.fetch).not.toHaveBeenCalled();
});

test('reports disabled transactions and refuses a schema-valid write draft', async () => {
  mockCapability({ input_schema: paymentSchema }, { platform: { transactions: false } });
  const capabilities = await dispatchAppIntentTool('get_app_capabilities', { appId: 'demo' });
  expect(capabilities).toMatchObject({ transactionsEnabled: false, canSign: false, canBroadcast: false });
  expect(await draft()).toMatchObject({ status: 'needs_clarification', validation: { valid: false, errors: expect.arrayContaining([expect.objectContaining({ code: 'transactions_disabled' })]) }, transaction: null });
});

test('keeps read-only quote drafts available when transactions are disabled', async () => {
  mockCapability({ input_schema: paymentSchema, mode: 'read' }, { platform: { transactions: false } });
  expect(await draft()).toMatchObject({ validation: { valid: true }, requiresUserSignature: false, canSign: false, canBroadcast: false });
});

test.each([['n3', 'neo-x-mainnet'], ['neox', 'neo-n3-mainnet']])('rejects %s capability on %s even if the app supports it', async (chain, network) => {
  mockCapability({ chain }, { supported_networks: [network], default_network: network });
  await expect(draft()).rejects.toThrow('network_not_supported');
});

test('accepts a matching chain and refuses an unknown chain declaration', async () => {
  mockCapability({ chain: 'n3' });
  expect(await draft()).toMatchObject({ validation: { valid: true } });
  clearAppIntentCatalogCache();
  mockCapability({ chain: 'unknown' });
  await expect(draft()).rejects.toThrow('invalid_capability_chain');
});

test('write drafts ask for in-app confirmation while reads stay reviewable', async () => {
  const write = await draft();
  expect(write).toMatchObject({ execution: 'requires_user_confirmation', requiresUserSignature: true,
    canSign: false, canBroadcast: false, transaction: null });

  // The handler caches the catalog, so clear it before switching the capability mode.
  clearAppIntentCatalogCache();
  mockCapability({ input_schema: paymentSchema, mode: 'read' }, { platform: { transactions: true } });
  const read = await draft();
  expect(read).toMatchObject({ execution: 'requires_app_review', requiresUserSignature: false,
    canSign: false, canBroadcast: false, transaction: null });
});

test('describes game display and sync from the verified manifest without additional reads or draft fields', async () => {
  const game = {
    app_id: 'minigame-white', kind: 'minigames', slug: 'white', version: '1.0.0',
    supported_networks: ['neo-n3-mainnet'], release_sha256: '0123456789abcdef'.repeat(4),
    entry_url: 'https://cdn.neoos.network/minigames/white/1.0.0/0123456789abcdef/index.html',
    manifest_url: 'https://cdn.neoos.network/minigames/white/1.0.0/0123456789abcdef/neo-manifest.json',
  };
  let reads = 0;
  const release = {
    id: game.app_id, version: game.version,
    runtime: { orientation: 'landscape', source_entry: 'ignored' },
    game_state: { version: 1, cloud_sync: false, extra: 'ignored' },
  };
  (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
    if (url === game.manifest_url) {
      reads++;
      return new Response(JSON.stringify(release));
    }
    return new Response(JSON.stringify({ apps: url.includes('minigames.json') ? [game] : [] }));
  });
  const load = () => dispatchAppIntentTool('get_app_capabilities', { appId: game.app_id });
  const [first, second] = await Promise.all([load(), load()]);
  expect(first.gameRuntime).toEqual({ orientation: 'landscape', cloudSync: false });
  (first.gameRuntime as Record<string, unknown>).orientation = 'portrait';
  expect(second.gameRuntime).toEqual({ orientation: 'landscape', cloudSync: false });
  expect((await load()).gameRuntime).toEqual(second.gameRuntime);
  const draft = await dispatchAppIntentTool('draft_app_intent', {
    appId: game.app_id, action: 'open_app', network: 'neo-n3-mainnet',
  });
  expect(draft).not.toHaveProperty('gameRuntime');
  expect(reads).toBe(1);
  clearAppIntentCatalogCache();
  release.runtime.orientation = 'unrecognized';
  release.game_state.version = 2;
  expect(await load()).not.toHaveProperty('gameRuntime');
});

test('discovers a published game from the game catalog and derives only safe reads', async () => {
  clearAppIntentCatalogCache();
  const game = {
    app_id: 'minigame-demo', kind: 'minigames', slug: 'demo', version: '1.0.0',
    supported_networks: ['neo-n3-mainnet'], release_sha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    entry_url: 'https://cdn.neoos.network/minigames/demo/1.0.0/0123456789abcdef/index.html',
    manifest_url: 'https://cdn.neoos.network/minigames/demo/1.0.0/0123456789abcdef/neo-manifest.json',
  };
  (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
    if (url.includes('minigames.json')) return new Response(JSON.stringify({ kind: 'minigames', apps: [game] }));
    if (url.includes('neo-manifest.json')) return new Response(JSON.stringify({ id: 'minigame-demo', version: '1.0.0', permissions: ['payments'] }));
    return new Response(JSON.stringify({ kind: 'miniapps', apps: [] }));
  });
  const capabilities = await dispatchAppIntentTool('get_app_capabilities', { appId: 'minigame-demo' });
  expect(capabilities).toMatchObject({ kind: 'minigames', capabilitySource: 'derived-safe-default', canSign: false, canBroadcast: false });
  expect((capabilities.capabilities as Array<Record<string, unknown>>).every((cap) => cap.mode === 'read')).toBe(true);
  expect(await dispatchAppIntentTool('draft_app_intent', { appId: 'minigame-demo', action: 'open_app', network: 'neo-n3-mainnet' })).toMatchObject({ execution: 'open_app', requiresUserSignature: false, canBroadcast: false });
});

test('rejects a game manifest whose identity differs from the catalog', async () => {
  clearAppIntentCatalogCache();
  const game = { app_id: 'minigame-demo', kind: 'minigames', slug: 'demo', version: '1.0.0', supported_networks: ['neo-n3-mainnet'], entry_url: 'https://cdn.neoos.network/minigames/demo/1.0.0/0123456789abcdef/index.html', manifest_url: 'https://cdn.neoos.network/minigames/demo/1.0.0/0123456789abcdef/neo-manifest.json' };
  (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
    if (url.includes('minigames.json')) return new Response(JSON.stringify({ kind: 'minigames', apps: [game] }));
    if (url.includes('neo-manifest.json')) return new Response(JSON.stringify({ id: 'minigame-other', version: '1.0.0' }));
    return new Response(JSON.stringify({ kind: 'miniapps', apps: [] }));
  });
  await expect(dispatchAppIntentTool('get_app_capabilities', { appId: 'minigame-demo' })).rejects.toThrow('manifest_app_id_mismatch');
});

test('keeps verified declarations independent and rechecks a new manifest after a catalog 304', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(1000);
  const capability = { id: 'open_app', name: 'Open', mode: 'read', chain: 'n3',
    input_schema: { type: 'object', additionalProperties: false } };
  const game = {
    app_id: 'minigame-demo', kind: 'minigames', slug: 'demo', version: '1.0.0',
    supported_networks: ['neo-n3-mainnet'], release_sha256: '0123456789abcdef'.repeat(4),
    entry_url: 'https://cdn.neoos.network/minigames/demo/1.0.0/0123456789abcdef/index.html',
    manifest_url: 'https://cdn.neoos.network/minigames/demo/1.0.0/0123456789abcdef/neo-manifest.json',
    intent_capabilities: [capability],
  };
  const inspect = (network: string) => dispatchAppIntentTool('get_app_capabilities', { appId: game.app_id, network });
  const fetch = global.fetch as jest.Mock;
  try {
    fetch.mockImplementation(async (url: string, opts: RequestInit) => {
      if (url.includes('neo-manifest.json')) return Response.json({
        id: game.app_id, version: game.version, intent_capabilities: [capability],
      });
      const games = url.includes('minigames.json');
      const headers = { etag: games ? '"games"' : '"apps"' };
      if (new Headers(opts.headers).get('If-None-Match') === headers.etag) {
        return new Response(null, { status: 304, headers });
      }
      return Response.json({ apps: games ? [game] : [] }, { headers });
    });
    const first = await inspect('neo-n3-mainnet');
    (first.capabilities as typeof capability[])[0].input_schema.type = 'changed';
    await expect(inspect('neo-x-testnet')).resolves.toMatchObject({
      capabilities: [capability], networkScope: { appSupported: false, capabilityIds: [] },
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    clock.mockReturnValue(62000);
    capability.name = 'New declaration';
    await expect(inspect('neo-n3-mainnet')).rejects.toThrow('manifest_capabilities_mismatch');
    expect(fetch).toHaveBeenCalledTimes(6);
  } finally { clock.mockRestore(); }
});

test('rejects a published manifest whose capabilities differ from the catalog declaration', async () => {
  clearAppIntentCatalogCache();
  const game = {
    app_id: 'minigame-demo', kind: 'minigames', slug: 'demo', version: '1.0.0',
    supported_networks: ['neo-n3-mainnet'], release_sha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    entry_url: 'https://cdn.neoos.network/minigames/demo/1.0.0/0123456789abcdef/index.html',
    manifest_url: 'https://cdn.neoos.network/minigames/demo/1.0.0/0123456789abcdef/neo-manifest.json',
    intent_capabilities: [{ id: 'open_app', name: 'Open', mode: 'read', chain: 'n3', input_schema: { type: 'object', additionalProperties: false } }],
  };
  (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
    if (url.includes('minigames.json')) return new Response(JSON.stringify({ kind: 'minigames', apps: [game] }));
    if (url.includes('neo-manifest.json')) return new Response(JSON.stringify({
      id: 'minigame-demo', version: '1.0.0', intent_capabilities: [{ id: 'withdraw', name: 'Withdraw', mode: 'write', chain: 'n3', input_schema: { type: 'object', additionalProperties: false } }],
    }));
    return new Response(JSON.stringify({ kind: 'miniapps', apps: [] }));
  });
  await expect(dispatchAppIntentTool('get_app_capabilities', { appId: 'minigame-demo' })).rejects.toThrow('manifest_capabilities_mismatch');
});

test('normalizes legacy nullable capability metadata without weakening the closed schema', async () => {
  clearAppIntentCatalogCache();
  const capability = { id: 'quote', name: 'Quote', mode: 'read', chain: 'n3', contract: null, input_schema: { type: 'object', additionalProperties: false } };
  const game = {
    app_id: 'minigame-legacy', kind: 'minigames', slug: 'legacy', version: '1.0.0', supported_networks: ['neo-n3-mainnet'],
    release_sha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    entry_url: 'https://cdn.neoos.network/minigames/legacy/1.0.0/0123456789abcdef/index.html',
    manifest_url: 'https://cdn.neoos.network/minigames/legacy/1.0.0/0123456789abcdef/neo-manifest.json',
    capabilities: [capability],
  };
  (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
    if (url.includes('minigames.json')) return new Response(JSON.stringify({ kind: 'minigames', apps: [game] }));
    if (url.includes('neo-manifest.json')) return new Response(JSON.stringify({ id: 'minigame-legacy', version: '1.0.0', capabilities: [capability] }));
    return new Response(JSON.stringify({ kind: 'miniapps', apps: [] }));
  });
  await expect(dispatchAppIntentTool('get_app_capabilities', { appId: 'minigame-legacy' })).resolves.toMatchObject({ capabilitySource: 'declared', capabilities: [{ id: 'quote', mode: 'read' }] });
});

test('does not reuse a manifest cached for a different application', async () => {
  clearAppIntentCatalogCache();
  const release = '0123456789abcdef';
  const app = (appId: string, slug: string) => ({
    app_id: appId, kind: 'minigames', slug, version: '1.0.0', supported_networks: ['neo-n3-mainnet'],
    release_sha256: `${release}${'0'.repeat(48)}`,
    entry_url: `https://cdn.neoos.network/minigames/${slug}/1.0.0/${release}/index.html`,
    manifest_url: `https://cdn.neoos.network/minigames/${slug}/1.0.0/${release}/neo-manifest.json`,
  });
  (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
    if (url.includes('minigames.json')) return new Response(JSON.stringify({ kind: 'minigames', apps: [app('minigame-one', 'one'), app('minigame-two', 'two')] }));
    if (url.includes('neo-manifest.json')) return new Response(JSON.stringify({ id: 'minigame-one', version: '1.0.0' }));
    return new Response(JSON.stringify({ kind: 'miniapps', apps: [] }));
  });
  await expect(dispatchAppIntentTool('get_app_capabilities', { appId: 'minigame-one' })).resolves.toMatchObject({ appId: 'minigame-one' });
  await expect(dispatchAppIntentTool('get_app_capabilities', { appId: 'minigame-two' })).rejects.toThrow('manifest_app_id_mismatch');
});

test('coalesces concurrent catalog reads and searches localized descriptions', async () => {
  (global.fetch as jest.Mock).mockImplementation(async (url: string) => Response.json({
    apps: url.includes('minigames') ? [] : [
      { ...catalog.apps[0], description_zh: '链上查询' },
      { appId: 'miniapp-neo-convert' }, { appId: 'miniapp-gas-sponsor', status: 'active' },
      ...['delisted', 'pending', 'blocked', 'retired'].map(status => ({ appId: status, status })),
    ],
  }));
  const [localized, all] = await Promise.all([
    dispatchAppIntentTool('list_apps', { query: '链上查询' }),
    dispatchAppIntentTool('list_apps', {}),
  ]);
  expect(localized).toMatchObject({ count: 1, apps: [{ appId: 'demo' }] });
  expect(all).toMatchObject({ count: 1 });
  expect(global.fetch).toHaveBeenCalledTimes(2);
});

test('withdrawal follows the exact release, not an application or a digest prefix', async () => {
  const hash = '1544d665f6e3a163a429e402754c6e8cfb2ccf4883932fcaa9e4767d4817a88a';
  const row = { ...catalog.apps[0], appId: 'miniapp-explorer', version: '1.1.0', release_sha256: hash };
  (global.fetch as jest.Mock).mockImplementation(async (url: string) => Response.json({
    apps: url.includes('minigames') ? [] : [row],
  }));
  expect(await dispatchAppIntentTool('list_apps', {})).toMatchObject({ count: 0 });
  clearAppIntentCatalogCache();
  row.release_sha256 = hash.slice(0, 16) + 'f'.repeat(48);
  expect(await dispatchAppIntentTool('list_apps', {})).toMatchObject({ count: 1 });
});

test('a failed catalog request does not poison later discovery', async () => {
  (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('offline'));
  await expect(dispatchAppIntentTool('get_app_capabilities', { appId: 'demo' })).rejects.toThrow('offline');
  await expect(dispatchAppIntentTool('get_app_capabilities', { appId: 'demo' })).resolves.toMatchObject({ appId: 'demo' });
});

test('catalog pagination follows filtering and leaves legacy discovery unpaged', async () => {
  (global.fetch as jest.Mock).mockImplementation(async (url: string) => Response.json({
    apps: url.includes('minigames') ? Array.from({ length: 6 }, (_, i) => ({
      app_id: 'game-' + i, name: 'Test', name_ja: '星のゲーム', description_fr: 'Café',
      category: 'puzzle', supported_networks: [i % 2 ? 'neo-n3-testnet' : 'neo-x-mainnet'],
    })) : catalog.apps,
  }));
  const filter = { kind: 'minigames', limit: 2, category: 'Puzzle', network: 'neo-n3-testnet', query: '星' };
  expect(await dispatchAppIntentTool('list_apps', filter)).toMatchObject({
    count: 3, nextOffset: 2, offset: 0, apps: [{ appId: 'game-1' }, { appId: 'game-3' }],
  });
  expect(await dispatchAppIntentTool('list_apps', { ...filter, offset: 2 })).toMatchObject({
    count: 3, nextOffset: null, apps: [{ appId: 'game-5' }],
  });
  expect(await dispatchAppIntentTool('list_apps', { ...filter, offset: 4 })).toMatchObject({
    count: 3, nextOffset: null, apps: [],
  });
  expect(global.fetch).toHaveBeenCalledTimes(1);
  expect(await dispatchAppIntentTool('list_apps', { query: 'cafe\u0301' })).toMatchObject({ count: 6 });
  const full = await dispatchAppIntentTool('list_apps', {});
  expect(full.apps).toHaveLength(7);
  expect(full).not.toHaveProperty('nextOffset');
  expect(global.fetch).toHaveBeenCalledTimes(2);
});

test('ranks exact IDs, slugs and localized names before incidental matches across pages', async () => {
  const apps = [
    { app_id: 'runner', description: 'Learn to jump' },
    { app_id: 'local', name_zh: 'Jump' },
    { app_id: 'slugged', slug: 'jump', name: 'Jump Blocks' },
    { app_id: 'jump', name: 'Arcade' },
    { app_id: 'second', name_fr: 'Jump' },
    { app_id: 'description', tags: ['jump'] },
    { app_id: 'other', name: 'Chair' },
  ];
  global.fetch = jest.fn(async () => Response.json({ apps }));
  const search = async (input = {}) => {
    const result = await dispatchAppIntentTool('list_apps', { kind: 'minigames', ...input });
    return (result.apps as { appId: string }[]).map(row => row.appId);
  };
  const order = ['jump', 'slugged', 'local', 'second', 'runner', 'description'];
  expect(await search({ query: 'JUMP' })).toEqual(order);
  for (const offset of [0, 2, 4, 6]) {
    expect(await search({ query: 'jump', limit: 2, offset })).toEqual(order.slice(offset, offset + 2));
  }
  expect(await search()).toEqual(apps.map(row => row.app_id));
  expect(await search({ query: 'runner\nlearn' })).toEqual([]);
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

test('projects each supported network once without losing later labels or page order', async () => {
  const supported = ['neo-x-testnet', 'neo-n3-mainnet', 'neo-x-mainnet', 'neo-n3-testnet'];
  const apps = [
    { appId: 'a', supported_networks: [...Array(700).fill(supported[0]), ...supported, supported[1]] },
    { appId: 'b', supportedNetworks: [null, supported[3], 'unknown', supported[3]] },
    { appId: 'c', supported_networks: [], supportedNetworks: supported },
  ];
  global.fetch = jest.fn(async () => Response.json({ apps }));
  const page = (offset: number) => dispatchAppIntentTool('list_apps', {
    kind: 'miniapps', network: supported[3], limit: 1, offset,
  });
  const first = await page(0);
  expect(first).toMatchObject({ count: 2, nextOffset: 1, apps: [{ appId: 'a', supportedNetworks: supported }] });
  (first.apps as { supportedNetworks: string[] }[])[0].supportedNetworks.pop();
  expect(await page(1)).toMatchObject({
    count: 2, nextOffset: null, apps: [{ appId: 'b', supportedNetworks: [supported[3]] }],
  });
  const detail = await dispatchAppIntentTool('get_app_capabilities', { appId: 'a', network: supported[3] });
  expect(detail).toMatchObject({ supportedNetworks: supported, networkScope: { appSupported: true } });
  (detail.supportedNetworks as string[]).length = 0;
  expect(await dispatchAppIntentTool('list_apps', { kind: 'miniapps' })).toMatchObject({
    apps: [{ supportedNetworks: supported }, { supportedNetworks: [supported[3]] }, { supportedNetworks: [] }],
  });
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

test('checks the entire declaration even after all known networks have appeared', async () => {
  const labels = ['neo-n3-mainnet', 'neo-n3-testnet', 'neo-x-testnet', 'neo-x-mainnet', 'invalid'];
  global.fetch = jest.fn(async () => Response.json({ apps: [{ appId: 'a', supported_networks: labels }] }));
  await expect(dispatchAppIntentTool('list_apps', { kind: 'miniapps' })).rejects.toThrow('catalog_networks_invalid');
});

test('reports the requested network intersection without filtering or rewriting declarations', async () => {
  const supported = ['neo-n3-mainnet', 'neo-n3-testnet', 'neo-x-mainnet'];
  const capabilities = [
    { id: 'native', mode: 'read', chain: 'n3' },
    { id: 'sidechain', mode: 'read', chain: 'neox' },
    { id: 'specific', mode: 'read', chain: 'both', networks: ['neo-n3-testnet', 'neo-x-testnet'] },
    { id: 'contradiction', mode: 'read', chain: 'n3', networks: ['neo-x-mainnet'] },
  ];
  global.fetch = jest.fn(async () => Response.json({ apps: [
    { app_id: 'sample', supported_networks: supported, capabilities },
  ] }));
  const inspect = (network?: string) =>
    dispatchAppIntentTool('get_app_capabilities', { appId: 'sample', network });
  const plain = await inspect();
  expect(plain).toMatchObject({ capabilities, supportedNetworks: supported, readOnly: true });
  expect(plain).not.toHaveProperty('networkScope');
  (plain.supportedNetworks as string[]).length = 0;
  for (const [network, capabilityIds] of Object.entries({
    'neo-n3-mainnet': ['native'], 'neo-n3-testnet': ['native', 'specific'],
    'neo-x-mainnet': ['sidechain'], 'neo-x-testnet': [],
  })) {
    const result = await inspect(network);
    expect(result).toMatchObject({
      supportedNetworks: supported, capabilities,
      networkScope: { network, appSupported: supported.includes(network), capabilityIds },
    });
    (result.capabilities as { networks?: string[] }[])[2].networks!.length = 0;
  }
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

test('detaches skill capability IDs returned by read-only lookups from the cached release', async () => {
  const skill = { id: 'browse', name: 'Browse', description: 'Inspect release', capability_ids: ['open'] };
  global.fetch = jest.fn(async () => Response.json({ apps: [{ ...catalog.apps[0], skills: [skill] }] }));
  const inspect = () => dispatchAppIntentTool('get_app_capabilities', { appId: 'demo' });
  const first = await inspect();
  (first.skills as typeof skill[])[0].capability_ids[0] = 'changed';
  expect(await inspect()).toMatchObject({ skills: [skill] });
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

test.each([{ limit: 0 }, { limit: 51 }, { offset: 0.1 }, { offset: -1 }, { offset: 4001 }, { kind: 'game' }])(
  'rejects invalid list arguments before reading the catalogs %j', async input => {
    await expect(dispatchAppIntentTool('list_apps', input)).rejects.toThrow();
    expect(global.fetch).not.toHaveBeenCalled();
  },
);

test('revalidates by source, preserves digests and drops the combined index after a change', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(1000);
  const list = () => dispatchAppIntentTool('list_apps', { limit: 1, offset: 1 });
  const fetch = global.fetch as jest.Mock;
  try {
    fetch.mockImplementation(async (url: string) => url.includes('minigames')
      ? Response.json({ apps: [{ appId: 'game' }] }, { headers: { etag: '"games"' } })
      : Response.json(catalog, { headers: { etag: '"apps"' } }));
    const initial = await list();
    expect(initial).toMatchObject({ count: 2, apps: [{ appId: 'game' }] });
    clock.mockReturnValue(62000);
    fetch.mockImplementation(async (url: string, opts: RequestInit) => {
      const etag = url.includes('minigames') ? '"games"' : '"apps"';
      expect(new Headers(opts.headers).get('If-None-Match')).toBe(etag);
      return new Response(null, { status: 304, headers: { etag } });
    });
    for (const result of await Promise.all(Array.from({ length: 10 }, list))) expect(result).toEqual(initial);
    expect(fetch).toHaveBeenCalledTimes(4);
    clock.mockReturnValue(125000);
    fetch.mockImplementationOnce(async () => Response.json({ apps: [{ appId: 'game' }] }, { headers: { etag: '"changed"' } }));
    await expect(list()).rejects.toThrow('catalog_duplicate_app_id');
    clearAppIntentCatalogCache();
    fetch.mockResolvedValue(new Response(null, { status: 304, headers: { etag: '"games"' } }));
    await expect(dispatchAppIntentTool('list_apps', { kind: 'minigames' })).rejects.toThrow('catalog_304');
  } finally { clock.mockRestore(); }
});

test('an unmatched 304 cannot promote an expired publication', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(1000);
  const fetch = global.fetch as jest.Mock;
  const list = () => dispatchAppIntentTool('list_apps', { kind: 'miniapps' });
  try {
    fetch.mockResolvedValueOnce(Response.json(catalog, { headers: { etag: '"apps"' } }));
    await list();
    clock.mockReturnValue(62000);
    fetch.mockResolvedValueOnce(new Response(null, { status: 304, headers: { etag: '"other"' } }));
    await expect(list()).rejects.toThrow('catalog_304');
    fetch.mockResolvedValueOnce(Response.json({ apps: [] }, { headers: { etag: '"empty"' } }));
    await expect(list()).resolves.toMatchObject({ count: 0, apps: [] });
  } finally { clock.mockRestore(); }
});

test('filtered pages stay isolated across readers, kind, eviction and publication changes', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(1000);
  let published = true;
  (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
    const game = url.includes('minigames');
    return Response.json({ apps: [
      { app_id: game ? 'one-game' : 'one-app', name: 'Café', supported_networks: ['neo-n3-mainnet'],
        status: game && !published ? 'delisted' : 'active' },
    ] });
  });
  const input = { query: 'café', network: 'neo-n3-mainnet', limit: 1 };
  const find = (opts = {}) => dispatchAppIntentTool('list_apps', { ...input, ...opts });
  try {
    const first = await find();
    (first.apps as { supportedNetworks: string[] }[])[0].supportedNetworks.length = 0;
    expect(await find()).toMatchObject({ count: 2, apps: [{ appId: 'one-app', supportedNetworks: ['neo-n3-mainnet'] }] });
    expect(await find({ offset: 1 })).toMatchObject({ count: 2, apps: [{ appId: 'one-game' }] });
    expect(await find({ kind: 'minigames' })).toMatchObject({ count: 1, apps: [{ appId: 'one-game' }] });
    expect(await find({ network: 'neo-n3-testnet' })).toMatchObject({ count: 0 });
    for (let i = 0; i < 32; i++) await find({ category: 'other-' + i });
    expect(await find({ query: 'CAFE\u0301' })).toMatchObject({ count: 2 });
    expect(global.fetch).toHaveBeenCalledTimes(2);
    published = false;
    clock.mockReturnValue(62000);
    expect(await find()).toMatchObject({ count: 1, nextOffset: null, apps: [{ appId: 'one-app' }] });
    expect(await find({ kind: 'minigames' })).toMatchObject({ count: 0, apps: [] });
    expect(global.fetch).toHaveBeenCalledTimes(4);
  } finally {
    clock.mockRestore();
  }
});

function mockSkillGames(slugs: string[], manifest: (slug: string) => Promise<Response>) {
  const apps = slugs.map(slug => ({
    app_id: 'minigame-' + slug, slug, version: '1.0.0', supported_networks: ['neo-n3-mainnet'],
    manifest_url: `https://cdn.neoos.network/minigames/${slug}/1.0.0/0123456789abcdef/neo-manifest.json`,
  }));
  (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
    if (url.endsWith('/miniapps.json')) return Response.json({ apps: [] });
    if (url.endsWith('/minigames.json')) return Response.json({ apps });
    return manifest(new URL(url).pathname.split('/')[2]);
  });
}

describe('published manifest identity', () => {
  const appId = 'minigame-probe';
  const version = '1.0.0';
  const digest = '0123456789abcdef'.repeat(4);
  const inspect = () => dispatchAppIntentTool('get_app_capabilities', { appId });

  test('binds discovery pages and failed previews to the published digest without loading an extra manifest', async () => {
    const row = {
      app_id: appId, slug: 'probe', version, release_sha256: digest.toUpperCase(),
      manifest_url: `https://cdn.neoos.network/minigames/probe/1.0.0/${digest.slice(0, 16)}/neo-manifest.json`,
    };
    (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
      if (url.endsWith('/miniapps.json')) return Response.json({ apps: [] });
      if (url.endsWith('/minigames.json')) return Response.json({ apps: [row] });
      return Response.json({ id: 'different', version, release_sha256: 'b'.repeat(64) });
    });
    // A publisher can reuse the same version and short path for a different package.
    for (const hash of [digest, digest.slice(0, 16) + 'a'.repeat(48)]) {
      clearAppIntentCatalogCache();
      row.release_sha256 = hash.toUpperCase();
      const before = (global.fetch as jest.Mock).mock.calls.length;
      for (const pagination of [{ limit: 1 }, { offset: 0 }]) {
        const page = await dispatchAppIntentTool('list_apps', { kind: 'minigames', ...pagination });
        expect(page.apps).toMatchObject([{ appId, kind: 'minigames', version, releaseSha256: hash }]);
        expect(JSON.stringify(page.apps)).not.toMatch(/neo-manifest|manifest_url|release_sha256/);
      }
      const legacy = await dispatchAppIntentTool('list_apps', { kind: 'minigames' });
      expect(legacy.apps).not.toContainEqual(expect.objectContaining({ releaseSha256: expect.anything() }));
      expect(global.fetch).toHaveBeenCalledTimes(before + 1);
      for (const tool of ['get_app_capabilities', 'draft_app_intent', 'list_skills']) {
        const failure = await dispatchAppIntentTool(tool, { appId, action: 'open_app' })
          .then(() => { throw new Error('expected rejection'); }, error => handleError(error).error);
        expect(failure.catalogEntry).toEqual({ appId, kind: 'minigames', name: appId, version, releaseSha256: hash });
        expect(JSON.stringify(failure)).not.toMatch(/different|neo-manifest|open_app|b{64}/);
      }
      expect(global.fetch).toHaveBeenCalledTimes(before + 5);
    }
  });

  test('rejects a non-string package digest even if it stringifies to a full SHA-256', async () => {
    (global.fetch as jest.Mock).mockImplementation(async () =>
      Response.json({ apps: [{ app_id: appId, version, release_sha256: [digest] }] }));
    await expect(dispatchAppIntentTool('list_apps', { kind: 'minigames', limit: 1 }))
      .rejects.toThrow('catalog_release_digest_invalid');
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('does not infer a release digest from a URL prefix or the enclosing catalog', async () => {
    mockSkillGames(['probe'], async () => new Response(null, { status: 404 }));
    const page = await dispatchAppIntentTool('list_apps', { kind: 'minigames', limit: 1 });
    expect((page.apps as unknown[])[0]).not.toHaveProperty('releaseSha256');
    const failure = await inspect().catch(error => handleError(error).error);
    expect(failure.catalogEntry).toEqual({ appId, kind: 'minigames', name: appId, version });
    expect(failure.reason).toBe('manifest_not_found');
  });

  test.each([
    { id: appId }, { app_id: appId }, { appId }, { id: appId, app_id: appId, appId },
  ])('accepts consistent aliases %j and case-insensitive release hashes', async ids => {
    const row = {
      app_id: appId, slug: 'probe', version, release_sha256: digest,
      manifest_url: `https://cdn.neoos.network/minigames/probe/1.0.0/${digest.slice(0, 16)}/neo-manifest.json`,
    };
    (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
      if (url.endsWith('/miniapps.json')) return Response.json({ apps: [] });
      if (url.endsWith('/minigames.json')) return Response.json({ apps: [row] });
      return Response.json({ ...ids, version, release_sha256: digest.toUpperCase() });
    });
    await expect(inspect()).resolves.toMatchObject({ appId });
  });

  test.each<[Record<string, unknown>, string]>([
    [{}, 'manifest_app_id_missing'],
    [{ success: false, errors: [{ code: 10429 }] }, 'manifest_unavailable'],
    [{ result: null, errors: [{ code: 10000 }] }, 'manifest_unavailable'],
    [{ id: appId, app_id: 'other' }, 'manifest_app_id_mismatch'],
    [{ id: appId, appId: 'other' }, 'manifest_app_id_mismatch'],
    [{ app_id: appId, appId: 'other' }, 'manifest_app_id_mismatch'],
    [{ id: null, appId }, 'manifest_app_id_mismatch'],
    [{ id: appId, appId: null }, 'manifest_app_id_mismatch'],
    [{ id: [appId] }, 'manifest_app_id_mismatch'],
    [{ id: appId, release_sha256: null }, 'manifest_release_digest_mismatch'],
    [{ id: appId, release_sha256: [digest] }, 'manifest_release_digest_mismatch'],
    [{ id: appId, release_sha256: '' }, 'manifest_release_digest_mismatch'],
    [{ id: appId, version: [version] }, 'manifest_version_mismatch'],
  ])('rejects ambiguous or malformed fields %j without caching them', async (fields, code) => {
    let reads = 0;
    mockSkillGames(['probe'], async () => Response.json(++reads === 1 ? { version, ...fields } : { version, appId }));
    await expect(inspect()).rejects.toThrow(code);
    await expect(inspect()).resolves.toMatchObject({ appId });
    expect(reads).toBe(2);
  });

  test('does not read or cache a partial HTTP response even if the body contains complete JSON', async () => {
    const partial = Response.json({ id: appId, version }, { status: 206 });
    const cancel = jest.spyOn(partial.body!, 'cancel');
    let reads = 0;
    mockSkillGames(['probe'], async () => ++reads === 1 ? partial : Response.json({ id: appId, version }));
    await expect(inspect()).rejects.toThrow('manifest_unavailable');
    expect(cancel).toHaveBeenCalledTimes(1);
    await expect(inspect()).resolves.toMatchObject({ appId });
    expect(reads).toBe(2);
  });
});

function skillManifest(slug: string, label = slug) {
  return Response.json({
    id: 'minigame-' + slug, version: '1.0.0',
    capabilities: [{ id: 'view', name: label, mode: 'read', chain: 'n3' }],
    skills: [{ id: 'guide', name: label, description: 'Learn to play', capability_ids: ['view'] }],
  });
}

test('global skill discovery skips only failed entries, preserves order and limits concurrent loads', async () => {
  let active = 0, peak = 0;
  const slugs = ['first', 'missing', 'second', 'anonymous', 'third', 'malformed', 'last'];
  mockSkillGames(slugs, async slug => {
    peak = Math.max(peak, ++active);
    await new Promise<void>(resolve => setTimeout(resolve, slug === 'first' ? 15 : 1));
    active--;
    if (slug === 'missing') return new Response('absent', { status: 404 });
    if (slug === 'anonymous') return Response.json({ version: '1.0.0' });
    if (slug === 'malformed') return Response.json({ id: 'minigame-malformed', version: '1.0.0', skills: [{}] });
    return skillManifest(slug);
  });
  const result = await dispatchAppIntentTool('list_skills', { query: 'PLAY' });
  expect(peak).toBe(4);
  expect(result).toMatchObject({
    partial: true, count: 4, scannedAppCount: 7, failedAppCount: 3, failuresTruncated: false,
    readOnly: true, canSign: false, canBroadcast: false,
    failures: [
      { appId: 'minigame-missing', kind: 'minigames', code: 'manifest_404' },
      { appId: 'minigame-anonymous', kind: 'minigames', code: 'manifest_app_id_missing' },
      { appId: 'minigame-malformed', kind: 'minigames', code: 'invalid_skills' },
    ],
  });
  expect((result.skills as { appId: string }[]).map(row => row.appId))
    .toEqual(['minigame-first', 'minigame-second', 'minigame-third', 'minigame-last']);
  await expect(dispatchAppIntentTool('list_skills', { appId: 'minigame-anonymous' })).rejects.toThrow('manifest_app_id_missing');
  await expect(dispatchAppIntentTool('get_app_capabilities', { appId: 'minigame-missing' })).rejects.toThrow('manifest_404');
  await expect(dispatchAppIntentTool('draft_app_intent', { appId: 'minigame-missing', action: 'open_app' })).rejects.toThrow('manifest_404');
});

test('failed global reads expose bounded stable codes and cannot masquerade as a healthy empty list', async () => {
  const slugs = Array.from({ length: 25 }, (_, i) => 'game-' + i);
  mockSkillGames(slugs, async () => { throw new Error('upstream detail'); });
  const result = await dispatchAppIntentTool('list_skills', {});
  expect(result).toMatchObject({ count: 0, partial: true, scannedAppCount: 25, failedAppCount: 25, failuresTruncated: true });
  expect(result.failures).toEqual(slugs.slice(0, 20).map(slug => ({
    appId: 'minigame-' + slug, kind: 'minigames', code: 'manifest_unavailable',
  })));
  expect(JSON.stringify(result)).not.toContain('upstream detail');
});

test('shared pending manifests release a failed request for the next retry', async () => {
  let reads = 0;
  mockSkillGames(['shared'], async slug => ++reads === 1 ? new Response(null, { status: 404 }) : skillManifest(slug));
  const appId = 'minigame-shared';
  const [globalResult, targeted] = await Promise.all([
    dispatchAppIntentTool('list_skills', {}),
    dispatchAppIntentTool('get_app_capabilities', { appId }).catch(error => error.message),
  ]);
  expect(globalResult).toMatchObject({ partial: true, failedAppCount: 1 });
  expect(targeted).toBe('manifest_404');
  expect(reads).toBe(1);
  await expect(dispatchAppIntentTool('list_skills', { query: 'unmatched' })).resolves.toMatchObject({
    partial: false, count: 0, failedAppCount: 0, failures: [], failuresTruncated: false,
  });
  expect(reads).toBe(2);
});

test('cache reset isolates both active and queued work from a superseded skill scan', async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const slugs = ['one', 'two', 'three', 'four', 'five'];
  let reads = 0;
  mockSkillGames(slugs, async slug => {
    const old = ++reads <= 4;
    if (old) await held;
    return skillManifest(slug, old ? 'old' : 'new');
  });
  const prior = dispatchAppIntentTool('list_skills', {});
  await new Promise<void>(resolve => setImmediate(resolve));
  clearAppIntentCatalogCache();
  const refreshed = await dispatchAppIntentTool('list_skills', {});
  expect(reads).toBe(9);
  release();
  await prior;
  const cached = await dispatchAppIntentTool('list_skills', {});
  expect(cached).toEqual(refreshed);
  expect(reads).toBe(10);
});

test('skill discovery still rejects invalid catalogs and invalid explicit IDs', async () => {
  await expect(dispatchAppIntentTool('list_skills', { appId: ' ' })).rejects.toThrow('app_id_invalid');
  (global.fetch as jest.Mock).mockImplementation(async () => Response.json({ error: 'offline' }));
  await expect(dispatchAppIntentTool('list_skills', {})).rejects.toThrow('catalog_invalid_apps');
});

test('skill queries still match phrases spanning fields in both discovery modes', async () => {
  mockSkillGames(['puzzle', 'racing'], async slug => skillManifest(slug));
  const query = 'PUZZLE learn';
  const appId = 'minigame-puzzle';
  for (const input of [{ query }, { query, appId }]) {
    await expect(dispatchAppIntentTool('list_skills', input)).resolves.toMatchObject({
      count: 1, skills: [{ appId, skill: { id: 'guide' } }],
    });
  }
});

test('rejects a failed storage response even if an ID and version were backfilled', async () => {
  const appId = 'minigame-unavailable';
  mockSkillGames(['unavailable'], async () => Response.json({
    id: appId, version: '1.0.0', success: false, result: null, errors: [{ code: 10429 }],
  }));
  await expect(dispatchAppIntentTool('get_app_capabilities', { appId })).rejects.toThrow('manifest_unavailable');
  await expect(dispatchAppIntentTool('draft_app_intent', { appId, action: 'open_app' })).rejects.toThrow('manifest_unavailable');
});

test('failed reads and drafts return only the public catalog identity for preview', async () => {
  mockSkillGames(['missing', 'wrong'], async slug => slug === 'missing'
    ? new Response('unavailable', { status: 404 })
    : Response.json({ id: 'unrelated', name: 'other title', version: '2.0.0', skills: ['other'] }));
  for (const slug of ['missing', 'wrong']) {
    const appId = 'minigame-' + slug;
    for (const tool of ['get_app_capabilities', 'draft_app_intent', 'list_skills']) {
      const failure = await dispatchAppIntentTool(tool, { appId, action: 'open_app', params: { note: 'unrelated' } })
        .then(() => { throw new Error('expected rejection'); }, error => handleError(error).error);
      expect(failure.category).toBe('app_release_unverified');
      expect(failure).toMatchObject({
        reason: slug === 'missing' ? 'manifest_not_found' : 'manifest_app_id_mismatch',
        retryable: false,
      });
      expect(failure.catalogEntry).toEqual({ appId, kind: 'minigames', version: '1.0.0', name: appId });
      expect(JSON.stringify(failure)).not.toMatch(/unrelated|other title|neo-manifest|open_app/);
    }
  }
});

test.each([
  { status: 200, code: 10000, reason: 'manifest_unavailable' },
  { status: 200, code: 10429, reason: 'manifest_unavailable' },
  { status: 503, code: 10429, reason: 'manifest_unavailable' },
  { status: 429, code: 10000, reason: 'manifest_rate_limited' },
])('shared HTTP $status failure ($code) allows a later check without exposing upstream details', async ({ status, code, reason }) => {
  let checks = 0;
  mockSkillGames(['probe'], async slug => ++checks === 1
    ? Response.json({ success: false, result: null, errors: [{ code, message: 'provider detail' }] }, { status })
    : skillManifest(slug));
  const appId = 'minigame-probe';
  const read = () => dispatchAppIntentTool('get_app_capabilities', { appId });
  const failures = await Promise.all([
    read(), dispatchAppIntentTool('draft_app_intent', { appId, action: 'open_app' }),
    dispatchAppIntentTool('list_skills', { appId }),
  ].map(result => result.then(() => { throw new Error('expected rejection'); }, error => handleError(error).error)));
  expect(checks).toBe(1);
  for (const failure of failures) {
    expect(failure).toMatchObject({
      category: 'app_release_unverified', reason, retryable: true,
      catalogEntry: { appId, kind: 'minigames', version: '1.0.0' },
    });
    expect(JSON.stringify(failure)).not.toMatch(/10000|10429|provider detail|neo-manifest|open_app/);
  }
  await expect(read()).resolves.toMatchObject({ appId, version: '1.0.0' });
  await expect(read()).resolves.toMatchObject({ appId, version: '1.0.0' });
  expect(checks).toBe(2);
});

test('does not reuse a future catalog or manifest after a wall clock correction', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(90_000);
  let checks = 0;
  mockSkillGames(['probe'], async slug => ++checks === 1 ? skillManifest(slug) : new Response(null, { status: 404 }));
  const read = () => dispatchAppIntentTool('get_app_capabilities', { appId: 'minigame-probe' });
  try {
    await read();
    clock.mockReturnValue(30_000);
    await expect(read()).rejects.toThrow('manifest_404');
    const calls = (global.fetch as jest.Mock).mock.calls;
    expect(calls.filter(([url]) => url.endsWith('/minigames.json'))).toHaveLength(2);
    expect(checks).toBe(2);
  } finally { clock.mockRestore(); }
});

test('detaches pending work across a clock correction and ignores its late completion', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(90_000);
  let resume!: (response: Response) => void;
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const pending = new Promise<Response>(resolve => { resume = resolve; });
  let checks = 0;
  mockSkillGames(['probe'], async slug => {
    if (++checks > 1) return skillManifest(slug, 'fresh');
    started();
    return pending;
  });
  const read = () => dispatchAppIntentTool('get_app_capabilities', { appId: 'minigame-probe' });
  try {
    const a = read();
    await entered;
    clock.mockReturnValue(10_000);
    const b = read();
    resume(skillManifest('probe', 'previous'));
    await a;
    await expect(b).resolves.toMatchObject({ capabilities: [expect.objectContaining({ name: 'fresh' })] });
    await expect(read()).resolves.toMatchObject({ capabilities: [expect.objectContaining({ name: 'fresh' })] });
    expect(checks).toBe(2);
  } finally { clock.mockRestore(); }
});

test('a rollback during a manifest read prevents publishing this read to future callers', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(90_000);
  let checks = 0;
  mockSkillGames(['probe'], async slug => {
    checks++;
    clock.mockReturnValue(10_000);
    return skillManifest(slug);
  });
  try {
    for (let i = 0; i < 3; i++) await dispatchAppIntentTool('get_app_capabilities', { appId: 'minigame-probe' });
    expect(checks).toBe(2);
  } finally { clock.mockRestore(); }
});

test('releases expired manifest generations without extending valid entries on a read', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(1_000);
  const inspect = (slug: string) => dispatchAppIntentTool('get_app_capabilities', { appId: 'minigame-' + slug });
  const reads: string[] = [];
  mockSkillGames(['first', 'second', 'third'], async slug => {
    reads.push(slug);
    return skillManifest(slug);
  });
  try {
    // A refetch alone does not prove that old, never-requested keys are
    // released. Locate the completed map on its first write, then restore
    // Map immediately so no test-only observer is needed in the dispatcher.
    const writes = jest.spyOn(Map.prototype, 'set');
    let completed: Map<string, unknown>;
    try {
      await inspect('first');
      const i = writes.mock.calls.findIndex(([key, value]) =>
        typeof key === 'string' && key.startsWith('minigame-first|') && value?.expiresAt === 61_000);
      completed = writes.mock.contexts[i] as Map<string, unknown>;
    } finally {
      writes.mockRestore();
    }
    expect(completed.size).toBe(1);
    clock.mockReturnValue(30_000);
    await inspect('second');
    clock.mockReturnValue(60_999);
    await inspect('first');
    expect(reads).toEqual(['first', 'second']);
    clock.mockReturnValue(61_000);
    await inspect('third');
    expect(completed.size).toBe(2);
    expect([...completed.keys()].some(key => key.startsWith('minigame-first|'))).toBe(false);
    await inspect('second');
    expect(reads).toEqual(['first', 'second', 'third']);
    clock.mockReturnValue(90_000);
    await Promise.all([inspect('second'), inspect('second')]);
    expect(reads).toEqual(['first', 'second', 'third', 'second']);
    expect(completed.size).toBe(2);
  } finally { clock.mockRestore(); }
});

test('overlapping global searches share pending scans without retaining a failed provider result', async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let recovered = false, failedReads = 0;
  mockSkillGames(['offline', 'alpha', 'beta', 'gamma', 'delta', 'epsilon'], async slug => {
    if (slug === 'offline' && !recovered) {
      failedReads++;
      return Response.json({ success: false, errors: [{ code: 10429 }] });
    }
    if (slug !== 'offline') await held;
    return skillManifest(slug);
  });
  const first = dispatchAppIntentTool('list_skills', { query: 'alpha' });
  await new Promise<void>(resolve => setImmediate(resolve));
  const second = dispatchAppIntentTool('list_skills', { query: 'beta' });
  const third = dispatchAppIntentTool('list_skills', {});
  await new Promise<void>(resolve => setImmediate(resolve));
  release();
  const [a, b, c] = await Promise.all([first, second, third]);
  expect(failedReads).toBe(1);
  expect(a).toMatchObject({ count: 1, partial: true, skills: [{ appId: 'minigame-alpha' }] });
  expect(b).toMatchObject({ count: 1, partial: true, skills: [{ appId: 'minigame-beta' }] });
  expect(c).toMatchObject({ count: 5, partial: true, failedAppCount: 1 });
  const rows = (response: Record<string, unknown>) => response.skills as { skill: { capability_ids: string[] } }[];
  rows(a)[0].skill.capability_ids.length = 0;
  expect(rows(c)[0].skill.capability_ids).toEqual(['view']);
  recovered = true;
  await expect(dispatchAppIntentTool('list_skills', {})).resolves.toMatchObject({
    count: 6, partial: false, failedAppCount: 0,
  });
});

test('a foreground capability lookup can recover a failed manifest during a blocked global scan', async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  mockSkillGames(['retry', 'a', 'b', 'c', 'd'], async slug => {
    if (slug === 'retry') return ++reads === 1 ? new Response(null, { status: 404 }) : skillManifest(slug);
    await held;
    return skillManifest(slug);
  });
  const started = dispatchAppIntentTool('list_skills', {});
  await new Promise<void>(resolve => setImmediate(resolve));
  try {
    await expect(dispatchAppIntentTool('get_app_capabilities', { appId: 'minigame-retry' }))
      .resolves.toMatchObject({ appId: 'minigame-retry', skills: [{ id: 'guide' }] });
  } finally { release(); }
  expect((await started).failedAppCount).toBe(1);
  expect((await dispatchAppIntentTool('list_skills', {})).failedAppCount).toBe(0);
  expect(reads).toBe(2);
});

test('a revalidated catalog cannot join an older scan across a manifest expiry', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(1_000);
  let release!: () => void, started!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  let reads = 0, revalidations = 0;
  const apps = ['fast', 'slow'].map(slug => ({
    app_id: 'minigame-' + slug, slug, version: '1.0.0',
    manifest_url: `https://cdn.neoos.network/minigames/${slug}/1.0.0/0123456789abcdef/neo-manifest.json`,
  }));
  (global.fetch as jest.Mock).mockImplementation(async (url: string, options: RequestInit) => {
    if (url.includes('/catalog/')) {
      const headers = { etag: '"revision"' };
      if (new Headers(options.headers).has('if-none-match')) {
        revalidations++;
        return new Response(null, { status: 304, headers });
      }
      return Response.json({ apps: url.endsWith('miniapps.json') ? [] : apps }, { headers });
    }
    if (url.includes('/fast/')) return skillManifest('fast', ++reads === 1 ? 'earlier' : 'later');
    started();
    await held;
    return skillManifest('slow');
  });
  try {
    await dispatchAppIntentTool('list_skills', { appId: 'minigame-fast' });
    clock.mockReturnValue(60_900);
    const earlier = dispatchAppIntentTool('list_skills', { query: 'earlier' });
    await entered;
    clock.mockReturnValue(61_000);
    const later = dispatchAppIntentTool('list_skills', { query: 'later' });
    await new Promise<void>(resolve => setImmediate(resolve));
    release();
    await expect(earlier).resolves.toMatchObject({ count: 1 });
    await expect(later).resolves.toMatchObject({ count: 1 });
    expect(revalidations).toBe(2);
    expect(reads).toBe(2);
  } finally {
    release();
    clock.mockRestore();
  }
});
