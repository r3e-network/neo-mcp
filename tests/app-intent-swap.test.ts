import { clearAppIntentCatalogCache, dispatchAppIntentTool } from '../src/handlers/app-intent-tools';

const original = global.fetch;
const release = '2c39263dcabdb09d5fbe6d4de49f72b8fc06945a9432787f69c810385de4bf82';
afterEach(() => { global.fetch = original; clearAppIntentCatalogCache(); });

function catalog(digest = release) {
  global.fetch = jest.fn(async (url) => {
    const kind = String(url).includes('minigames.json') ? 'minigames' : 'miniapps';
    const apps = kind === 'minigames' ? [] : [{
      app_id: 'miniapp-neo-swap', version: '1.3.1-rc.12', release_sha256: digest,
      supported_networks: ['neo-n3-mainnet'],
      intent_capabilities: ['get_swap_quote', 'swap_tokens'].map(id => ({
        id, mode: id === 'swap_tokens' ? 'write' : 'read', chain: 'n3', networks: ['neo-n3-mainnet'],
        input_schema: {
          type: 'object', additionalProperties: false, required: ['from', 'to', 'amount'],
          properties: {
            from: { enum: ['neo3', 'gasn3', 'usdterc20', 'usdttrc20'] },
            to: { enum: ['neo3', 'gasn3', 'usdterc20', 'usdttrc20'] },
            amount: { type: 'string', minLength: 1, maxLength: 100 },
          },
        },
      })),
    }];
    return new Response(JSON.stringify({ kind, count: apps.length, apps }), { status: 200 });
  }) as typeof fetch;
}

const draft = (action: string, from: string, to: string, amount: string) =>
  dispatchAppIntentTool('draft_app_intent', { appId: 'miniapp-neo-swap', action,
    walletAddress: 'public-wallet-hint', network: 'neo-n3-mainnet', params: { from, to, amount } });

test.each(['swap_tokens', 'get_swap_quote'])('%s matches the signed swap release parser', async action => {
  catalog();
  for (const [from, to, amount] of [
    ['neo3', 'gasn3', '0.5'], ['gasn3', 'neo3', '0.000000001'], ['usdterc20', 'neo3', '0.0000001'],
    ['neo3', 'neo3', '1'], ['usdttrc20', 'usdterc20', '3'], ['neo3', 'gasn3', '0'],
    ['neo3', 'gasn3', '-1'], ['neo3', 'gasn3', '1e2'], ['neo3', 'gasn3', '1'.repeat(41)],
    ['neo3', 'gasn3', '1.0'], ['gasn3', 'neo3', '0.00000000'], ['neo3', 'gasn3', ' '.repeat(80) + '1'],
  ] as const) {
    expect(await draft(action, from, to, amount)).toMatchObject({
      validation: { valid: false, errors: [{ code: 'invalid_parameter' }] },
      canSign: false, canBroadcast: false, transaction: null,
    });
  }
  for (const [from, to, amount] of [
    ['neo3', 'gasn3', '12'], ['gasn3', 'neo3', '0.00000001'], ['usdttrc20', 'gasn3', '0.000001'],
    ['gasn3', 'neo3', '9007199254740993.12345678'],
    ['neo3', 'gasn3', '1'.repeat(40)], ['neo3', 'gasn3', ' '.repeat(79) + '1'],
  ] as const) {
    expect(await draft(action, from, to, amount)).toMatchObject({
      validation: { valid: true }, params: { from, to, amount }, canSign: false, canBroadcast: false, transaction: null,
    });
  }
});

test('report the currency precision without changing the draft or advertising an executable trade', async () => {
  catalog();
  expect(await draft('get_swap_quote', 'neo3', 'gasn3', '0.5')).toMatchObject({
    validation: { valid: false, errors: [{ field: 'amount', message: expect.stringContaining('whole number of NEO') }] },
    params: { amount: '0.5' }, canSign: false, canBroadcast: false, transaction: null,
  });
  expect(await draft('get_swap_quote', 'usdttrc20', 'usdterc20', '1')).toMatchObject({
    validation: { valid: false, errors: [{ field: 'to' }] },
  });
  expect(await draft('get_swap_quote', 'unknown', 'neo3', '1')).toMatchObject({
    validation: { valid: false, errors: [expect.objectContaining({ code: 'invalid_parameter' })] },
  });
});

test('a different release keeps its own schema', async () => {
  catalog('f'.repeat(64));
  expect(await draft('get_swap_quote', 'neo3', 'gasn3', '0.5')).toMatchObject({ validation: { valid: true } });
});
