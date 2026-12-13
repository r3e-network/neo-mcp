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
