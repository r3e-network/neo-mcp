import { accountHistory, historyBoundary } from '../src/indexer/account-history';

const address = 'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr';
const network = 'mainnet';
const row = (n: number) => ({
  txid: '0x' + String(n).padStart(64, '0'), block_index: 0, block_time_ms: 0,
  sender_address: address, signed_by_address: false, vm_state: '', sys_fee: '0', net_fee: '12',
});
const cursor = Buffer.from([network, address, '0:' + row(2).txid].join('\0')).toString('base64url');
const meta = { address, network, count: 1, limit: 1, view: 'history-v1', offset: 0, next_cursor: cursor };
const read = (data: unknown, fields: object = {}) => accountHistory({ data, meta: { ...meta, ...fields } }, network, address, { limit: 1 });

test('scope and ordering extend through block zero and signer-only rows', () => {
  expect(read([row(2)]).meta.next_cursor).toBe(cursor);
  expect(historyBoundary(network, address, cursor)).toEqual({ height: 0, hash: row(2).txid });
  for (const invalid of [cursor + '=', cursor + 'x', {}, '']) {
    expect(() => historyBoundary(network, address, invalid)).toThrow();
  }
  expect(() => historyBoundary('testnet', address, cursor)).toThrow();
  expect(() => historyBoundary(network, 'other', cursor)).toThrow();
  const next = (n: number) => accountHistory({
    data: [{ ...row(n), sender_address: '', signed_by_address: true, fees_incomplete: true }],
    meta: { ...meta, offset: undefined, cursor, next_cursor: undefined },
  }, network, address, { limit: 1, cursor });
  expect(next(1).data[0].fees_incomplete).toBe(true);
  expect(() => next(2)).toThrow();
  expect(() => next(3)).toThrow();
});

test('rejects legacy, wrongly attributed, incomplete and misanchored results', () => {
  for (const patch of [{ view: 'legacy' }, { network: 'testnet' }, { offset: 1 }, { count: 2 }, { next_cursor: 'old' }]) {
    expect(() => read([row(2)], patch)).toThrow();
  }
  for (const patch of [{ script: '' }, { sender_address: '' }, { fees_incomplete: 1 }, { sys_fee: '1.2' }]) {
    expect(() => read([{ ...row(2), ...patch }])).toThrow();
  }
  expect(() => read([row(1)])).toThrow();
});

test('transaction history keeps the SQL boundary on empty and populated pages', () => {
  expect(read([row(2)], { indexed_through: 0 }).meta).toMatchObject({ indexed_through: 0 });
  expect(read([], { indexed_through: -1, count: 0, next_cursor: undefined }).meta).toMatchObject({ indexed_through: -1 });
  for (const indexed_through of [-1, -2, '0', null, 0.5, 0x100000000]) {
    expect(() => read([row(2)], { indexed_through })).toThrow();
  }
  const data = [{ ...row(2), block_index: 10 }];
  const page = { data, meta: { ...meta, next_cursor: undefined, indexed_through: 9 } };
  expect(() => accountHistory(page, network, address, { limit: 1 })).toThrow();
  for (const patch of [{ network: 'testnet' }, { degraded: true }, { evidence: { error: 'partial' } }]) {
    expect(() => accountHistory({ data: [row(2)], meta, ...patch }, network, address, { limit: 1 })).toThrow();
  }
});
