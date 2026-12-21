import { clearAppIntentCatalogCache, dispatchAppIntentTool } from '../src/handlers/app-intent-tools';

const original = global.fetch;
afterEach(() => { global.fetch = original; clearAppIntentCatalogCache(); });

const anchors = [
  ['miniapp-profitanchor', '2.0.1-rc.8', '06dd8139ca09e223d8b95abf32d7e63aed11a4cf077b7c2fac5c4fa7a6107a5b'],
  ['miniapp-profitanchor-admin', '1.0.1-rc.10', '437696a5c5714a25df7aa9b42f4b4c2a4ff9bf1e99f4f84944c47106919e7818'],
  ['miniapp-trustanchor', '2.0.1-rc.8', '0d9ae9fad520f0fda9349bf3b5899fd28163b1bb101aa562c0fce141c8b572b6'],
  ['miniapp-trustanchor-admin', '1.0.1-rc.9', 'dbe7661c955630cad0e1189b876f61aebc19eee0873c97bf127d5e11ddac9227'],
] as const;
const capsule = ['miniapp-time-capsule', '1.1.4', '396fcb3f6be34e15e872b34511f60031598cb44d3a3774a1812bca8c771bc168'] as const;

function install([appId, version, release]: readonly string[], action: string) {
  const seal = action === 'seal_capsule';
  global.fetch = jest.fn(async url => {
    const kind = String(url).includes('minigames.json') ? 'minigames' : 'miniapps';
    const apps = kind === 'minigames' ? [] : [{
      app_id: appId, version, release_sha256: release, supported_networks: ['neo-n3-mainnet'],
      intent_capabilities: [{
        id: action, mode: seal ? 'write' : 'read', chain: 'n3', networks: ['neo-n3-mainnet'],
        input_schema: seal
          ? { type: 'object', additionalProperties: false, required: ['title', 'content'], properties: {
            title: { type: 'string', maxLength: 100, pattern: '\\S' }, content: { type: 'string' },
          } }
          : { type: 'object', additionalProperties: false, properties: {
            [action === 'query_balances' ? 'accountAddress' : 'walletAddress']: { type: 'string', pattern: '^(?:0[xX][0-9a-fA-F]{40}|N[1-9A-HJ-NP-Za-km-z]{33})$' },
          } },
      }],
    }];
    return Response.json({ kind, count: apps.length, apps });
  }) as typeof fetch;
  return (params: Record<string, string>) => dispatchAppIntentTool('draft_app_intent', {
    appId, action, network: 'neo-n3-mainnet', params, walletAddress: 'public-wallet-hint',
  });
}

test.each(anchors)('%s validates the optional account like the signed reader', async (id, version, digest) => {
  const draft = install([id, version, digest], 'query_anchor_stats');
  const params = { walletAddress: 'N' + '1'.repeat(33) };
  await expect(draft(params)).resolves.toMatchObject({
    params, validation: { valid: false, errors: [{ code: 'invalid_parameter', field: 'walletAddress' }] },
    canSign: false, canBroadcast: false, transaction: null,
  });
  for (const valid of [{}, { walletAddress: 'NPWh11tQFxwYyxfrov7Coe1TZV9zrSAZEr' },
    { walletAddress: '0X' + 'A5'.repeat(20) }]) {
    await expect(draft(valid)).resolves.toMatchObject({ validation: { valid: true } });
  }
});

test('the capsule title uses trimmed UTF-16 length and never truncates the original draft', async () => {
  const draft = install(capsule, 'seal_capsule');
  const params = { title: '🎈'.repeat(51), content: 'A message' };
  await expect(draft(params)).resolves.toMatchObject({
    params, validation: { valid: false, errors: [{ code: 'invalid_parameter', field: 'title' }] },
    canSign: false, canBroadcast: false, transaction: null,
  });
  await expect(draft({ ...params, title: ' ' + '🎈'.repeat(50) + ' ' })).resolves.toMatchObject({
    validation: { valid: true },
  });
});

test('a new digest, version, action or app does not inherit release-specific validation', async () => {
  const [appId, version, hash] = anchors[0];
  for (const [id, v, digest, action] of [
    [appId, version, 'a'.repeat(64), 'query_anchor_stats'],
    [appId, '2.1.0', hash, 'query_anchor_stats'],
    [appId, version, hash, 'read_metadata'],
    ['miniapp-example', version, hash, 'query_anchor_stats'],
  ]) {
    clearAppIntentCatalogCache();
    const draft = install([id, v, digest], action);
    await expect(draft({ walletAddress: 'N' + '1'.repeat(33) })).resolves.toMatchObject({ validation: { valid: true } });
  }
});


test('wallet health checks the queried account separately from the connected wallet hint', async () => {
  const draft = install(['miniapp-wallet-health', '1.1.2-rc.11',
    '0d9d4d5c96de725a934167d958d903015e688d3833ea6992cb2cd9079e24e5c3'], 'query_balances');
  await expect(draft({ accountAddress: 'N' + '1'.repeat(33) })).resolves.toMatchObject({
    validation: { valid: false, errors: [{ code: 'invalid_parameter', field: 'accountAddress' }] },
    canSign: false, canBroadcast: false, transaction: null,
  });
  await expect(draft({ accountAddress: 'NPWh11tQFxwYyxfrov7Coe1TZV9zrSAZEr' })).resolves.toMatchObject({
    validation: { valid: true },
  });
});
