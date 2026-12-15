import { checkAccountEvents, eventBoundary } from '../src/indexer/account-events';
import { resolveRoute } from '../src/registry/tool-registry';
const network = 'mainnet', address = 'NXV7ZhHiyM1aHXwpVsRZC6BwNFP2jghXAq';
const row = {
  txid: '0x' + 'a'.repeat(64), block_index: 0, timestamp_ms: 1, execution_index: 2, notification_index: 10,
  contract_hash: '0x' + 'b'.repeat(40), from_address: address, to_address: address, standard: 'nep17',
  amount_raw: '90071992547409931234567', decimals: 6,
};
const cursor = Buffer.from([network, address, 'all', '0:' + row.txid + ':2:10:nep17'].join('\0')).toString('base64url');
const meta = { address, network, standard: 'all', view: 'events-v1', limit: 1, count: 1, offset: 0, next_cursor: cursor };
const read = (patch = {}, fields = {}) =>
  checkAccountEvents({ data: [{ ...row, ...patch }], meta: { ...meta, ...fields } }, network, address, { limit: 1 });

test('continues by standard, execution and numeric notification index, including height zero', () => {
  read();
  expect(eventBoundary(network, address, 'all', cursor).notification_index).toBe(10);
  const next = (patch: object) => checkAccountEvents({
    data: [{ ...row, ...patch }], meta: { ...meta, cursor, offset: undefined, next_cursor: undefined },
  }, network, address, { cursor, limit: 1 });
  next({ standard: 'nep11', token_id_raw: 'AA==' });
  next({ notification_index: 9, from_address: '', amount_unknown: true });
  next({ execution_index: 1, notification_index: 30, to_address: '' });
  expect(() => next({})).toThrow();
  expect(() => next({ notification_index: 11 })).toThrow();
  expect(() => eventBoundary(network, address, 'nep17', cursor)).toThrow();
  expect(() => eventBoundary('testnet', address, 'all', cursor)).toThrow();
  expect(() => eventBoundary(network, address, 'all', cursor + '=')).toThrow();
});

test('rejects missing or mismatched transfer evidence', () => {
  for (const patch of [{ txid: 'bad' }, { from_address: '', to_address: '' }, { decimals: 256 },
    { amount_raw: 1 }, { standard: 'unknown' }, { token_id_raw: 'bad' }, { notification_index: -1 }]) {
    expect(() => read(patch)).toThrow();
  }
  for (const patch of [{ view: null }, { address: 'other' }, { network: 'testnet' }, { next_cursor: 'stale' }, { count: 2 }]) {
    expect(() => read({}, patch)).toThrow();
  }
});

test('explicit transfer filters and continuation are scoped to N3', () => {
  const tool = 'explorer_list_address_transfers';
  expect(resolveRoute(tool, { chain: 'n3', address, standard: 'nep11', cursor }).args).toEqual({ address, standard: 'nep11', cursor });
  expect(() => resolveRoute(tool, { chain: 'n3', address, cursor, skip: 0 })).toThrow();
  expect(() => resolveRoute(tool, { chain: 'neox', address, cursor })).toThrow();
  expect(() => resolveRoute(tool, { chain: 'neox', address, standard: 'nep17' })).toThrow();
});

test('checks committed transfer height, including empty, rewound and uninitialized ledgers', () => {
  const page = { meta: { ...meta, indexed_through: 0 }, data: [row] };
  const check = (changes: object) => checkAccountEvents({ ...page, ...changes }, network, address, { limit: 1 });
  expect(() => check({ data: [{ ...row, block_index: 1 }], meta: { ...page.meta, next_cursor: undefined } })).toThrow();
  expect(() => check({ network: 'testnet' })).toThrow();
  expect(() => check({ evidence: { network, degraded: true } })).toThrow();
  expect(() => check({ meta: { ...meta, indexed_through: -1 } })).toThrow();
  const empty = { data: [], meta: { ...meta, indexed_through: -1, count: 0, next_cursor: undefined } };
  expect(check(empty)).toEqual(empty);
  const evidence = { network, indexed_tip_block: 0, fresh: true };
  expect(check({ evidence })).toEqual({ ...page, evidence });
  expect(check({ evidence: { ...evidence, indexed_tip_block: 2 } })).toEqual({
    ...page, evidence: { network, fresh: null, as_of_block: 0 },
  });
});
