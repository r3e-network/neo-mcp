import { assertAllowedN3Endpoint, buildN3EndpointRequest } from '../src/indexer/n3-rest-guard';
import { nftItemSnapshot } from '../src/indexer/nft-item';

const hash = '0x' + 'ab'.repeat(20);
const id = '+/8=';
const row = { contract_hash: hash, token_id_raw: id, owner_count: 2, supply_raw: '90071992547409931234567', address: 'example' };
const paging = { limit: 1, offset: 0, count: 1, total: 1 };
const evidence = { network: 'mainnet', fresh: true, as_of_block: 800, indexed_tip_block: 800 };
const response = { ...evidence, token_id_raw: id, contract_hash: hash, data: [row], paging, evidence };
const read = (patch = {}) => nftItemSnapshot({ ...response, ...patch }, 'mainnet', hash.toUpperCase(), id);

test('preserves raw IDs and requires a single exact selector', () => {
  const desc = assertAllowedN3Endpoint('get_nft_item');
  for (const raw of [id, '+/A=', '+/a=', '1500', 'MTUwMA==', 'a'.repeat(512)]) {
    expect(buildN3EndpointRequest(desc, { hash, token_id_raw: raw }).params).toEqual({ token_id_raw: raw });
  }
  for (const raw of [undefined, '', ' bad', 1500, 'a'.repeat(513), '\0']) {
    expect(() => buildN3EndpointRequest(desc, { hash, token_id_raw: raw })).toThrow();
  }
});

test('keeps precise supply and missing rows distinct without naming an owner', () => {
  expect(read()).toMatchObject({ indexed_holders: 2, supply_raw: row.supply_raw, active_item_indexed: true });
  expect(read()).not.toHaveProperty('address');
  expect(read({ data: [], paging: { ...paging, count: 0, total: 0 } })).toMatchObject({
    active_item_indexed: false, indexed_holders: null, supply_raw: null,
  });
  expect(read({ evidence: { ...evidence, fresh: false } }).index_fresh).toBe(false);
});

test('rejects unrelated, incomplete or ambiguous snapshots', () => {
  for (const patch of [{ network: 'testnet' }, { contract_hash: 'other' }, { token_id_raw: undefined },
    { data: [] }, { data: [row, row] }, { paging: { ...paging, offset: 1 } }, { evidence: { ...evidence, network: 'testnet' } },
    { evidence: { ...evidence, as_of_block: 900 } }, ...[{ token_id_raw: '+/a=' }, { owner_count: -1 }, { supply_raw: 1 },
      { supply_raw: '0' }, { contract_hash: 'other' }].map(change => ({ data: [{ ...row, ...change }] }))]) {
    expect(() => read(patch)).toThrow();
  }
});
