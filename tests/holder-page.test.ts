import { checkRankedPage } from '../src/indexer/ranked-page';
import { assertAllowedN3Endpoint, buildN3EndpointRequest } from '../src/indexer/n3-rest-guard';
import { resolveRoute } from '../src/registry/tool-registry';

const hash = '0x' + 'a'.repeat(40);
const cursor = 'c_'.repeat(384);
const params = { hash, cursor, limit: 1, view: 'ranks-v1' };
const meta = { network: 'mainnet', contract_hash: hash, view: 'ranks-v1', limit: 1, count: 1, cursor, next_cursor: 'more' };
const data = [{ address: 'NA', balance_raw: '2345678901234567890123' }];

test('both holder tools carry an opaque N3 cursor independently of offset pagination', () => {
  const desc = assertAllowedN3Endpoint('list_token_holders');
  expect(buildN3EndpointRequest(desc, params).params).toEqual({ cursor, limit: 1, view: 'ranks-v1' });
  for (const change of [{ offset: 0 }, { cursor: '' }, { cursor: ' ' }, { cursor: cursor + 'z' }, { view: 'other' }]) {
    expect(() => buildN3EndpointRequest(desc, { ...params, ...change })).toThrow();
  }
  expect(() => buildN3EndpointRequest(desc, { hash, offset: 10001 })).toThrow();
  const request = { chain: 'n3', contractHash: hash, cursor };
  const route = (changes: object) => resolveRoute('explorer_list_token_holders', { ...request, ...changes });
  expect(route({}).args).toMatchObject({ cursor });
  expect(() => route({ skip: 0 })).toThrow();
  expect(() => route({ chain: 'neox' })).toThrow();
});

test('a continuation must match the requested page and cannot repeat the boundary', () => {
  const read = (changes: object) => checkRankedPage({ meta: { ...meta, ...changes }, data }, 'mainnet', hash, params);
  expect(() => read({})).not.toThrow();
  for (const change of [{ view: undefined }, { offset: 0 }, { total: 1 }, { cursor: 'old' }, { count: 0 },
    { network: 'testnet' }, { contract_hash: 'x' }, { next_cursor: cursor }, { next_cursor: ' ' }]) {
    expect(() => read(change)).toThrow();
  }
  expect(() => checkRankedPage({ data }, 'mainnet', hash, params)).toThrow();
  expect(() => checkRankedPage({ data }, 'mainnet', hash, { offset: 0 })).not.toThrow();
});

test('N3 asset pages require the requested account, explicit page marker and exact contract balances', () => {
  const address = 'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr';
  const query = { view: 'assets-v1', limit: 1 };
  const page = { ...query, network: 'mainnet', address, count: 1, offset: 0, next_cursor: cursor };
  const rows = [{ contract_hash: hash, balance_raw: '123456789012345678901' }];
  const read = (changes: object) => checkRankedPage({ meta: { ...page, ...changes }, data: rows }, 'mainnet', address, query);
  expect(() => read({})).not.toThrow();
  for (const change of [{ view: undefined }, { offset: 1 }, { address: 'other' }, { total: 1 }]) {
    expect(() => read(change)).toThrow();
  }
  const route = (changes: object) => resolveRoute('explorer_list_address_assets', { chain: 'n3', address, cursor, ...changes });
  expect(route({}).args).toMatchObject({ cursor });
  expect(() => route({ skip: 0 })).toThrow();
  expect(() => route({ chain: 'neox' })).toThrow();
  const desc = assertAllowedN3Endpoint('list_address_balances');
  expect(buildN3EndpointRequest(desc, { address, cursor }).params).toEqual({ cursor });
  expect(() => buildN3EndpointRequest(desc, { address, cursor, offset: 0 })).toThrow();
  expect(() => buildN3EndpointRequest(desc, { address, view: 'ranks-v1' })).toThrow();
  expect(() => checkRankedPage({ meta: page, data }, 'mainnet', address, query)).toThrow();
});

test('N3 token reads bind the requested standard, including continuations', () => {
  for (const endpoint of ['get_token', 'list_token_holders']) {
    const desc = assertAllowedN3Endpoint(endpoint);
    expect(buildN3EndpointRequest(desc, { hash, standard: 'nep17' }).params).toEqual({ standard: 'nep17' });
    expect(() => buildN3EndpointRequest(desc, { hash, standard: 'other' })).toThrow();
  }
  const route = (chain: string) => resolveRoute('explorer_list_token_holders', { chain, contractHash: hash, standard: 'nep11' });
  expect(route('n3').args).toMatchObject({ standard: 'nep11' });
  expect(() => route('neox')).toThrow();
  const read = (standard?: string) => checkRankedPage({ meta: { ...meta, standard }, data }, 'mainnet', hash,
    { ...params, standard: 'nep17' });
  expect(() => read('NEP17')).not.toThrow();
  expect(() => read('NEP11')).toThrow();
  expect(() => read()).toThrow();
  expect(() => checkRankedPage({ data }, 'mainnet', hash, { standard: 'nep11' })).toThrow();
});
