import { wallet } from '@cityofzion/neon-js';
import { callTool } from '../src/handlers/tool-handler';
import { NeoService, NeoNetwork } from '../src/services/neo-service';
import { ContractService } from '../src/contracts/contract-service';
import { config } from '../src/config';

// The analytical indexer + Neo X tools route straight to their HTTP clients and
// never touch NeoService/ContractService, so empty service maps are sufficient.
const emptyNeoServices = new Map<NeoNetwork, NeoService>();
const emptyContractServices = new Map<NeoNetwork, ContractService>();

const VALID_N3_ADDRESS = 'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr';
const VALID_N3_TARGET = 'NSkSDp2FjS4G3ngP5Rryi77qa6yWFuR8LK';
const VALID_N3_TOKEN_HASH = '0xd2a4cff31913016155e38e474a2c06d08be276cf';
const VALID_EVM_ADDRESS = '0x1111111111111111111111111111111111111111';

// The live n3index REST base. The N3 analytical tools are mainnet-only (no network field on
// the newer ones; resolveIndexerNetwork defaults to mainnet), so every request targets this.
const N3_MAINNET = 'https://api.n3index.dev/mainnet';

function jsonResponse(body: unknown, init: { ok?: boolean; status?: number } = {}) {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    headers: { get: () => null },
    body: null,
    json: async () => body,
  } as any;
}

describe('callTool analytical dispatch', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  // ── Neo N3 analytical tools → live n3index REST API ──────────────────────────
  // Each vetted endpoint KEY + typed params is rebuilt into a concrete REST path by the guard
  // and GET-fetched at `${N3_MAINNET}/<path>` — never a model-authored path (SSRF/traversal-proof).

  const snapshot = { data: {
    view: 'activity-v1', network: 'mainnet', address: VALID_N3_ADDRESS, tx_total: 3,
    is_capped: false, first_tx_block: 0, last_tx_block: 20,
    has_nep17_transfers: true, has_nep11_transfers: false,
  } };

  test('converts a script hash and rejects unconfirmed or inconsistent summaries', async () => {
    const address = '0x' + wallet.getScriptHashFromAddress(VALID_N3_ADDRESS);
    const read = () => callTool('n3_get_address', { address }, emptyNeoServices, emptyContractServices);
    global.fetch = jest.fn().mockResolvedValue(jsonResponse({ data: { ...snapshot.data, nep17_net_raw: '99' } }));
    expect((await read()).result).toEqual(snapshot);
    for (const patch of [
      { view: undefined }, { address: VALID_N3_TARGET }, { network: 'testnet' }, { is_capped: true },
      { tx_total: 0 }, { tx_total: 10001 }, { first_tx_block: 21 }, { last_tx_block: null },
    ]) {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({ data: { ...snapshot.data, ...patch } }));
      expect((await read()).error).toBeDefined();
    }
  });

  describe('indexed account boundary', () => {
    const data = { ...snapshot.data, indexed_through: 20 };
    const evidence = { network: 'mainnet', indexed_tip_block: 20, as_of_block: 20, fresh: true };
    const read = (body: object) => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse(body));
      return callTool('n3_get_address', { address: VALID_N3_ADDRESS }, emptyNeoServices, emptyContractServices);
    };

    test.each([
      { data, degraded: true }, { data, network: 'testnet' }, { data, error: 'unavailable' },
      { data: { ...data, degraded: true } }, { data, evidence: { ...evidence, error: 'partial' } },
      ...[19, -1, '20', null, 20.5, 0x100000000].map(indexed_through => ({ data: { ...data, indexed_through } })),
    ])('refuses a contradictory summary %#', async body => {
      expect((await read(body)).error).toBeDefined();
    });

    test('retains the query boundary but never renews it with unrelated evidence', async () => {
      expect((await read({ data, evidence })).result).toEqual({ data, evidence });
      for (const patch of [{ indexed_tip_block: 22 }, { indexed_tip_block: 19 }, { network: null },
        { freshness_seconds: -1 }, { lag_blocks: -1 }, { data_source: 'unavailable' }]) {
        const out = await read({ data, evidence: { ...evidence, ...patch } });
        expect(out.result).toMatchObject({ data, evidence: { fresh: null } });
      }
    });
  });

  test('routes n3_get_address to the n3index REST API with a validated base58 address', async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      jsonResponse(snapshot),
    );
    global.fetch = fetchMock as any;

    const response = await callTool(
      'n3_get_address',
      { address: VALID_N3_ADDRESS, network: 'mainnet' },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${N3_MAINNET}/accounts/${VALID_N3_ADDRESS}?view=activity-v1`);
    expect(init.method).toBe('GET');
    expect(response.result).toEqual(snapshot);
  });

  test('query_indexer routes a vetted endpoint to the mainnet REST path with a substituted segment', async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      jsonResponse(snapshot),
    );
    global.fetch = fetchMock as any;

    const response = await callTool(
      'query_indexer',
      { method: 'get_address_summary', params: { address: VALID_N3_ADDRESS } },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    // Mainnet only: no network param on the tool, resolveIndexerNetwork -> mainnet.
    expect(url).toBe(`${N3_MAINNET}/accounts/${VALID_N3_ADDRESS}?view=activity-v1`);
    expect(init.method).toBe('GET');
    expect(response.result).toEqual(snapshot);
  });

  test.each(['Market & pool', VALID_N3_TOKEN_HASH])('filters the paginated N3 registry by %s', async (search) => {
    const result = { data: [], paging: { total: 12, count: 0, limit: 20, offset: 20 } };
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse(result));
    global.fetch = fetchMock as any;
    const response = await callTool(
      'query_indexer',
      { method: 'list_contracts', params: { search, limit: 20, offset: 20 } },
      emptyNeoServices,
      emptyContractServices,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(fetchMock.mock.calls[0][0]);
    expect(url.pathname).toBe('/mainnet/contracts');
    expect(Object.fromEntries(url.searchParams)).toEqual({ search, limit: '20', offset: '20' });
    expect(response.result).toEqual(result);
  });

  test.each([
    [{ days: '90' }, 90],
    [{ limit: 60, offset: 0 }, 60],
    [{ days: 700 }, 365],
    [{ days: 0 }, 1],
  ])('sends a UTC daily window %j and separates fee coverage', async (params, days) => {
    const data = [
      { day: '2026-12-02', network: 'testnet', system_fee_raw: '9007199254740993', network_fee_raw: '7', fee_burned: '9007199254740993' },
      { day: '2026-12-01', network: 'testnet', fee_burned: '500' },
    ];
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({ data: data.slice(0, days), paging: { days } }));
    global.fetch = fetchMock as any;
    const response = await callTool('query_indexer', { method: 'analytics_daily', network: 'testnet', params },
      emptyNeoServices, emptyContractServices);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toEqual('https://api.n3index.dev/testnet/analytics/daily?days=' + days);
    expect(response.result).toEqual({ data: [data[0], { ...data[1], fee_burned: null }].slice(0, days), paging: { days } });
  });

  test.each([{ days: 30, limit: 90 }, { days: 5, offset: 4 }, { days: -1 }])(
    'never sends unsupported daily arguments %j', async params => {
      const fetchMock = jest.fn();
      global.fetch = fetchMock as any;
      const response = await callTool('query_indexer', { method: 'analytics_daily', params },
        emptyNeoServices, emptyContractServices);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(response.result).toBeUndefined();
    },
  );

  test.each([
    { data: [], paging: { days: 30 } },
    { data: Array.from({ length: 61 }, () => ({ network: 'mainnet' })) },
    { data: [{ network: 'testnet' }] },
    { data: [], evidence: { network: 'testnet' } },
  ])('rejects a daily response for a different window or network', async body => {
    global.fetch = jest.fn().mockResolvedValue(jsonResponse(body)) as any;
    const response = await callTool('query_indexer', { method: 'analytics_daily', params: { days: 60 } },
      emptyNeoServices, emptyContractServices);
    expect(response.result).toBeUndefined();
  });

  describe('sampled N3 governance', () => {
    const address = 'NVHt5YtAnadMwntAVAJLUy36M2nLYKHUeK';
    const network = 'mainnet';
    const row = { publicKey: '036b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296',
      address, votes: '900719925474099312340', active: true };
    const meta = { basis: 'governance_snapshot', count: 1, total: 1, limit: 1, offset: 0, address };
    const snapshot = { network, blockIndex: 123, totalVotes: row.votes, committeeCount: 1 };
    const page = { data: [row], network, evidence: { network }, snapshot, meta };
    const get = (params: Record<string, unknown> = { address }, method = 'get_candidate_by_address') =>
      callTool('query_indexer', { method, network, params }, emptyNeoServices, emptyContractServices);
    test.each([page, { ...page, data: [], meta: { ...meta, count: 0 } },
      { ...page, data: [{ ...row, votes: '0' }], snapshot: { ...snapshot, totalVotes: '0' } },
      { ...page, data: [], snapshot: null, meta: { ...meta, count: 0, total: null, basis: 'unavailable' } }
    ])('keeps registration and observation distinct %#', async body => {
      const mock = jest.fn().mockResolvedValue(jsonResponse(body));
      global.fetch = mock as any;
      expect((await get()).result).toEqual(body);
      expect(mock.mock.calls[0][0]).toBe('https://api.n3index.dev/mainnet/governance/candidates?address=' + address);
    });
    test('checks arbitrary offsets and global totals', async () => {
      const body = { ...page, meta: { ...meta, address: undefined, total: 4, limit: 2, offset: 3 } };
      global.fetch = jest.fn().mockResolvedValue(jsonResponse(body)) as any;
      expect((await get({ limit: 2, offset: 3 }, 'list_candidates')).result).toEqual(body);
      expect((await get({ limit: 2 }, 'list_candidates')).result).toBeUndefined();
    });
    test.each([{ evidence: { network: 'testnet' } }, { snapshot: null }, { meta: { ...meta, address: undefined } },
      ...[{ votes: 1 }, { votes: '1' }, { publicKey: '02' + row.publicKey.slice(2) }, { active: false },
        { address: 'NLveEWWA7cAAKZ2pQMZraQ9TqMJbtMiGSm' }].map(change => ({ data: [{ ...row, ...change }] }))
    ])('rejects inconsistent result %#', async change => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({ ...page, ...change })) as any;
      expect((await get()).result).toBeUndefined();
    });
    test('rejects mixed modes and invalid addresses before fetching', async () => {
      global.fetch = jest.fn() as any;
      for (const params of [{}, { address, offset: 0 }, { address: address.slice(0, -1) + 'A' }]) {
        expect((await get(params)).result).toBeUndefined();
      }
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  describe('fee_snapshot', () => {
    const data = { network: 'testnet', window_count: 999, sample_count: 43, block_index: 55,
      p25: '1', p50: '480000', p75: '90071992547409931234567' };
    const get = (params = {}) => callTool('query_indexer', { method: 'fee_snapshot', network: 'testnet', params },
      emptyNeoServices, emptyContractServices);
    test('reads one aggregate and preserves fixed8 precision', async () => {
      const fetchMock = jest.fn().mockResolvedValue(jsonResponse({ data: { ...data, txid: 'unused' },
        evidence: { network: 'testnet', indexed_tip_block: 56, fresh: false } }));
      global.fetch = fetchMock as any;
      expect((await get()).result).toEqual({
        data: { ...data, p25_gas: '0.00000001', p50_gas: '0.00480000', p75_gas: '900719925474099.31234567' },
        evidence: { network: 'testnet', indexed_tip_block: 56, fresh: false },
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe('https://api.n3index.dev/testnet/transactions?view=fees');
    });
    test('distinguishes the fee sample height, committed tip and independently observed evidence', async () => {
      const evidence = { network: 'testnet', indexed_tip_block: 56, fresh: true };
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({ data: { ...data, indexed_through: 57 }, evidence }));
      expect((await get()).result).toMatchObject({
        data: { block_index: 55, indexed_through: 57 }, evidence,
      });
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });
    test.each([
      { indexed_tip_block: -1, fresh: false, lag_blocks: -1 },
      { indexed_tip_block: 56, fresh: true, freshness_seconds: -1 },
      { indexed_tip_block: 56, fresh: false, lag_blocks: -1 },
      { indexed_tip_block: 56, fresh: true, data_source: 'unavailable' },
      { indexed_tip_block: 57, fresh: true },
    ])('does not certify a fee window with unrelated or unknown evidence %j', async patch => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({
        data: { ...data, indexed_through: 56 }, evidence: { network: 'testnet', ...patch },
      }));
      expect((await get()).result).toMatchObject({ data: { p50: '480000' }, evidence: { fresh: null } });
    });
    test('does not certify a legacy sample above the observed tip', async () => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({
        data, evidence: { network: 'testnet', indexed_tip_block: 54, fresh: true },
      }));
      expect((await get()).result).toMatchObject({ data: { block_index: 55 }, evidence: { fresh: null } });
    });
    test('represents an unindexed network without inventing an observation', async () => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({
        data: { ...data, window_count: 0, sample_count: 0, block_index: null, indexed_through: -1,
          p25: null, p50: null, p75: null },
        evidence: { network: 'testnet', indexed_tip_block: -1, fresh: false },
      }));
      expect((await get()).result).toMatchObject({
        data: { indexed_through: -1, p50_gas: null }, evidence: { fresh: null, indexed_tip_block: null },
      });
    });
    test.each([
      { data, degraded: true }, { data, error: 'partial' }, { data, evidence: { degraded: true } },
      ...[54, 55.5, -1, null, '55', Number.MAX_SAFE_INTEGER + 1]
        .map(indexed_through => ({ data: { ...data, indexed_through } })),
    ])('rejects degraded or uncommitted fee samples %j', async body => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse(body));
      expect((await get()).result).toBeUndefined();
    });
    test('represents empty samples without manufacturing a median', async () => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({ data: { ...data, sample_count: 0,
        p25: null, p50: null, p75: null } })) as any;
      expect((await get()).result).toMatchObject({ data: { p50_gas: null }, evidence: { fresh: null } });
    });
    test.each([{ data: [] }, { data, evidence: { network: 'mainnet' } },
      ...[{ sample_count: 1000 }, { window_count: 1001 }, { network: 'mainnet' }, { p50: '0' },
        { p75: '12' }, { p25: 1 }, { p25: '3.2' }, { block_index: -1 }, { sample_count: 0 }]
        .map(change => ({ data: { ...data, ...change } }))])('rejects inconsistent data %j', async body => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse(body)) as any;
      expect((await get()).result).toBeUndefined();
    });
    test('takes no pagination or view parameters', async () => {
      global.fetch = jest.fn() as any;
      for (const params of [{ limit: 10 }, { view: 'export' }, { offset: 0 }]) {
        expect((await get(params)).result).toBeUndefined();
      }
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  test('query_indexer routes account graph reads to the selected network', async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      jsonResponse({ data: { address: VALID_N3_ADDRESS, coverage: { complete: false } } }),
    );
    global.fetch = fetchMock as any;

    const response = await callTool(
      'query_indexer',
      {
        method: 'analyze_account_graph',
        params: { address: VALID_N3_ADDRESS, limit: 20 },
        network: 'testnet',
      },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      `https://api.n3index.dev/testnet/accounts/${VALID_N3_ADDRESS}/graph?limit=20`,
    );
    expect(init.method).toBe('GET');
    expect(response.result).toEqual({
      data: { address: VALID_N3_ADDRESS, coverage: { complete: false } },
    });
  });

  test('query_indexer routes consensus health reads to the selected network', async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      jsonResponse({ data: { network: 'testnet', status: 'healthy', engine_version: 'n3-consensus-health/v1' } }),
    );
    global.fetch = fetchMock as any;

    const response = await callTool(
      'query_indexer',
      {
        method: 'analyze_consensus_health',
        network: 'testnet',
        params: {
          lookback: 32,
          streak_threshold: 5,
          duration_threshold_s: 120,
          max_data_age_s: 180,
          max_clock_skew_s: 30,
        },
      },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://api.n3index.dev/testnet/consensus/health?lookback=32&streak_threshold=5&duration_threshold_s=120&max_data_age_s=180&max_clock_skew_s=30',
    );
    expect(init.method).toBe('GET');
    expect(response.result).toEqual({
      data: { network: 'testnet', status: 'healthy', engine_version: 'n3-consensus-health/v1' },
    });
  });

  test('query_indexer routes bounded address intelligence to the selected N3 network', async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      jsonResponse({ data: { address: VALID_N3_ADDRESS, engine_version: 'n3-address-intelligence/v2' } }),
    );
    global.fetch = fetchMock as any;

    const response = await callTool(
      'query_indexer',
      {
        method: 'analyze_address',
        network: 'testnet',
        params: { address: VALID_N3_ADDRESS, sample: 100, limit: 12 },
      },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe(
      `https://api.n3index.dev/testnet/accounts/${VALID_N3_ADDRESS}/intelligence?sample=100&limit=12`,
    );
    expect(response.result).toEqual({
      data: { address: VALID_N3_ADDRESS, engine_version: 'n3-address-intelligence/v2' },
    });
  });

  test('query_indexer routes bounded address connection evidence without a model-authored path', async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      jsonResponse({
        data: {
          source: { address: VALID_N3_ADDRESS },
          target: { address: VALID_N3_TARGET },
          status: 'indirect',
          evidence: [],
          engine_version: 'n3-address-connection/v1',
          sample: { exhaustive: false },
        },
      }),
    );
    global.fetch = fetchMock as any;

    const response = await callTool(
      'query_indexer',
      {
        method: 'analyze_address_connection',
        network: 'testnet',
        params: {
          address: VALID_N3_ADDRESS,
          target: VALID_N3_TARGET,
          sample: 80,
          limit: 6,
        },
      },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe(
      `https://api.n3index.dev/testnet/accounts/${VALID_N3_ADDRESS}/connection`
      + `?target=${VALID_N3_TARGET}&sample=80&limit=6`,
    );
    expect(response.result).toEqual(expect.objectContaining({
      data: expect.objectContaining({
        status: 'indirect',
        engine_version: 'n3-address-connection/v1',
      }),
    }));
  });

  test('query_indexer routes deterministic transaction analysis to the selected N3 network', async () => {
    const txid = `0x${'ab'.repeat(32)}`;
    const fetchMock = jest.fn().mockResolvedValue(
      jsonResponse({
        data: {
          txid,
          engine_version: 'n3-transaction-analysis/v1',
          transfers: [{ amount_raw: '7086000000', amount: '70.86', decimals_known: true }],
        },
      }),
    );
    global.fetch = fetchMock as any;

    const response = await callTool(
      'query_indexer',
      {
        method: 'analyze_transaction',
        network: 'testnet',
        params: { txid },
      },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      `https://api.n3index.dev/testnet/transactions/${txid}/analysis`,
    );
    expect(response.result).toEqual({
      data: {
        txid,
        engine_version: 'n3-transaction-analysis/v1',
        transfers: [{ amount_raw: '7086000000', amount: '70.86', decimals_known: true }],
      },
    });
  });

  test('query_indexer routes a canonical multi-transaction investigation set', async () => {
    const txA = `0x${'a'.repeat(64)}`;
    const txB = `0x${'b'.repeat(64)}`;
    const fetchMock = jest.fn().mockResolvedValue(
      jsonResponse({
        data: {
          network: 'testnet',
          investigation_id: 'investigation:abc',
          requested_txids: [txA, txB],
          engine_version: 'n3-transaction-investigation/v1',
          timeline: [],
          relationships: [],
        },
      }),
    );
    global.fetch = fetchMock as any;

    const response = await callTool(
      'query_indexer',
      {
        method: 'investigate_transactions',
        network: 'testnet',
        params: { txids: [txB, txA] },
      },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      `https://api.n3index.dev/testnet/investigations/transactions?txids=${txA}%2C${txB}`,
    );
    expect(response.result).toEqual(expect.objectContaining({
      data: expect.objectContaining({
        investigation_id: 'investigation:abc',
        engine_version: 'n3-transaction-investigation/v1',
      }),
    }));
  });

  test('query_indexer routes deterministic contract analysis to the selected N3 network', async () => {
    const hash = `0x${'ab'.repeat(20)}`;
    const fetchMock = jest.fn().mockResolvedValue(
      jsonResponse({
        data: {
          contract_hash: hash,
          engine_version: 'n3-contract-analysis/v1',
          findings: [{
            code: 'wildcard_contract_permission',
            severity: 'medium',
            evidence_refs: ['permission:1'],
          }],
        },
      }),
    );
    global.fetch = fetchMock as any;

    const response = await callTool(
      'query_indexer',
      {
        method: 'analyze_contract',
        network: 'testnet',
        params: { hash },
      },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      `https://api.n3index.dev/testnet/contracts/${hash}/analysis`,
    );
    expect(response.result).toEqual({
      data: {
        contract_hash: hash,
        engine_version: 'n3-contract-analysis/v1',
        findings: [{
          code: 'wildcard_contract_permission',
          severity: 'medium',
          evidence_refs: ['permission:1'],
        }],
      },
    });
  });

  test('query_indexer routes paginated contract code inspection to the selected N3 network', async () => {
    const hash = `0x${'ab'.repeat(20)}`;
    const fetchMock = jest.fn().mockResolvedValue(
      jsonResponse({
        data: {
          contract_hash: hash,
          engine_version: 'n3-contract-opcodes/v1',
          code: { parse_status: 'complete', instruction_count: 301 },
          instructions: [{ evidence_id: 'opcode:100', offset: 100, opcode: 'RET' }],
        },
        paging: { limit: 50, offset: 100, count: 1, total: 301 },
      }),
    );
    global.fetch = fetchMock as any;

    const response = await callTool(
      'query_indexer',
      {
        method: 'inspect_contract_code',
        network: 'testnet',
        params: { hash, limit: 50, offset: 100 },
      },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      `https://api.n3index.dev/testnet/contracts/${hash}/opcodes?limit=50&offset=100`,
    );
    expect(response.result).toEqual({
      data: {
        contract_hash: hash,
        engine_version: 'n3-contract-opcodes/v1',
        code: { parse_status: 'complete', instruction_count: 301 },
        instructions: [{ evidence_id: 'opcode:100', offset: 100, opcode: 'RET' }],
      },
      paging: { limit: 50, offset: 100, count: 1, total: 301 },
    });
  });

  test('query_indexer routes contract upgrade analysis without hiding partial history', async () => {
    const hash = `0x${'ab'.repeat(20)}`;
    const fetchMock = jest.fn().mockResolvedValue(
      jsonResponse({
        data: {
          contract_hash: hash,
          engine_version: 'n3-contract-upgrades/v1',
          coverage: {
            status: 'partial',
            expected_versions: 3,
            captured_versions: 1,
            missing_counters: [0, 1],
          },
          transitions: [],
        },
      }),
    );
    global.fetch = fetchMock as any;

    const response = await callTool(
      'query_indexer',
      {
        method: 'analyze_contract_upgrades',
        network: 'testnet',
        params: { hash },
      },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      `https://api.n3index.dev/testnet/contracts/${hash}/upgrades`,
    );
    expect(response.result).toEqual({
      data: {
        contract_hash: hash,
        engine_version: 'n3-contract-upgrades/v1',
        coverage: {
          status: 'partial',
          expected_versions: 3,
          captured_versions: 1,
          missing_counters: [0, 1],
        },
        transitions: [],
      },
    });
  });

  test('query_indexer routes reproducible source evidence to the selected N3 network', async () => {
    const hash = `0x${'ab'.repeat(20)}`;
    const fetchMock = jest.fn().mockResolvedValue(
      jsonResponse({
        data: {
          network: 'testnet',
          contract_hash: hash,
          status: 'verified',
          current_update_counter: 2,
          current_verification: {
            evidence_id: 'source-verification:2:123456789abc',
            update_counter: 2,
            source_bundle_sha256: '12'.repeat(32),
          },
          engine_version: 'n3-contract-source-verification/v1',
        },
      }),
    );
    global.fetch = fetchMock as any;

    const response = await callTool(
      'query_indexer',
      {
        method: 'get_contract_source_verification',
        network: 'testnet',
        params: { hash },
      },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      `https://api.n3index.dev/testnet/contracts/${hash}/source-verification`,
    );
    expect(response.result).toEqual({
      data: {
        network: 'testnet',
        contract_hash: hash,
        status: 'verified',
        current_update_counter: 2,
        current_verification: {
          evidence_id: 'source-verification:2:123456789abc',
          update_counter: 2,
          source_bundle_sha256: '12'.repeat(32),
        },
        engine_version: 'n3-contract-source-verification/v1',
      },
    });
  });

  test('query_indexer surfaces a 404 as an empty/not-found result (result: null), not an error', async () => {
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse(null, { status: 404 }));
    global.fetch = fetchMock as any;

    const response = await callTool(
      'query_indexer',
      { method: 'get_transaction', params: { txid: `0x${'ab'.repeat(32)}` } },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(`${N3_MAINNET}/transactions/0x${'ab'.repeat(32)}`);
    expect(response.error).toBeUndefined();
    expect(response.result).toBeNull();
  });

  test('query_indexer rejects a non-allowlisted endpoint with NO network call', async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock as any;

    const response = await callTool(
      'query_indexer',
      { method: 'DropDatabase', params: {} },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(response.error).toBeDefined();
  });

  test('query_indexer rejects a legacy JSON-RPC method name (backend is now REST) with NO network call', async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock as any;

    const response = await callTool(
      'query_indexer',
      { method: 'GetAddressByAddress', params: { address: VALID_N3_ADDRESS } },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(response.error).toBeDefined();
  });

  test('query_indexer rejects an unknown param (injection-proof) with NO network call', async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock as any;

    const response = await callTool(
      'query_indexer',
      { method: 'get_address_summary', params: { address: VALID_N3_ADDRESS, evil: { $where: '1' } } },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(response.error).toBeDefined();
  });

  test('query_indexer rejects a path-traversal path param (SSRF-proof) with NO network call', async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock as any;

    const response = await callTool(
      'query_indexer',
      { method: 'get_address_summary', params: { address: '../../../../etc/passwd' } },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(response.error).toBeDefined();
  });

  test('query_indexer rejects a raw REST path passed as the endpoint key with NO network call', async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock as any;

    const response = await callTool(
      'query_indexer',
      { method: 'accounts/{address}', params: { address: VALID_N3_ADDRESS } },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(response.error).toBeDefined();
  });

  test('query_indexer clamps pagination limit to 100 on a paginated endpoint', async () => {
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({ data: [] }));
    global.fetch = fetchMock as any;

    await callTool(
      'query_indexer',
      { method: 'list_token_holders', params: { hash: VALID_N3_TOKEN_HASH, limit: 5000 } },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      `${N3_MAINNET}/tokens/${VALID_N3_TOKEN_HASH}/holders?limit=100&view=ranks-v1`,
    );
  });

  test('n3_list_transactions_by_address maps skip->offset and clamps limit to 100', async () => {
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({ data: [], meta: {
      view: 'history-v1', network: 'mainnet', address: VALID_N3_ADDRESS, limit: 100, offset: 10, count: 0,
    } }));
    global.fetch = fetchMock as any;

    const response = await callTool(
      'n3_list_transactions_by_address',
      { address: VALID_N3_ADDRESS, limit: 5000, skip: 10 },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(response.result).toHaveProperty('data', []);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      `${N3_MAINNET}/accounts/${VALID_N3_ADDRESS}/transactions?limit=100&offset=10&view=history-v1`,
    );
  });

  test('n3_get_block resolves a block height into the {blockRef} segment', async () => {
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({ data: { index: 42 } }));
    global.fetch = fetchMock as any;

    await callTool(
      'n3_get_block',
      { block: '42' },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(`${N3_MAINNET}/blocks/42`);
  });

  describe('contract transfer page integrity', () => {
    const row = {
      network: 'mainnet', contract_hash: VALID_N3_TOKEN_HASH, txid: '0x' + 'b'.repeat(64),
      block_index: 20, timestamp_ms: 1700000000000, execution_index: 1,
      notification_index: 2, amount_raw: '90071992547409931234567',
    };
    async function read(rows: unknown[]) {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse(rows)) as any;
      return callTool('n3_list_nep17_transfers_by_contract',
        { contractHash: VALID_N3_TOKEN_HASH, limit: 20, skip: 0 }, emptyNeoServices, emptyContractServices);
    }
    const event = (index: number) => ({ ...row, notification_index: index });
    async function firstCursor() {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse([event(10), event(11)])) as any;
      const first = await callTool('query_indexer', {
        method: 'list_nep17_transfers_by_contract', params: { hash: VALID_N3_TOKEN_HASH, limit: 2 },
      }, emptyNeoServices, emptyContractServices);
      expect(first.error).toBeUndefined();
      const { paging } = first.result as { paging: { next_cursor: string } };
      expect(paging.next_cursor).toMatch(/^t1_mainnet_/);
      return paging.next_cursor;
    }
    async function resume(cursor: string, rows: unknown[], extra = {}) {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse(rows)) as any;
      return callTool('n3_list_nep17_transfers_by_contract',
        { contractHash: VALID_N3_TOKEN_HASH, limit: 2, cursor, ...extra }, emptyNeoServices, emptyContractServices);
    }
    test.each([0, 1, 8])('continues after %i insertions without a second call', async shift => {
      const cursor = await firstCursor();
      const page = await resume(cursor, Array.from({ length: 11 }, (_, i) => event(11 - shift + i)));
      expect(page.result).toMatchObject({ data: [event(12), event(13)],
        paging: { offset: 2 + shift, count: 2, next_cursor: expect.any(String) } });
      expect(global.fetch).toHaveBeenCalledTimes(1);
      const url = new URL((global.fetch as jest.Mock).mock.calls[0][0]);
      expect(url.searchParams.get('offset')).toBe('1');
      expect(url.searchParams.get('limit')).toBe('11');
      expect(url.searchParams.has('cursor')).toBe(false);
      const next = (page.result as { paging: { next_cursor: string } }).paging.next_cursor;
      const last = await resume(next, [event(13), event(14)]);
      expect(last.result).toMatchObject({ data: [event(14)], paging: { next_cursor: null } });
    });
    test('does not request an empty follow-up after the last full page', async () => {
      const cursor = await firstCursor();
      global.fetch = jest.fn().mockResolvedValue(jsonResponse([event(11), event(12), event(13)])) as any;
      const page = await callTool('query_indexer', {
        method: 'list_nep17_transfers_by_contract', params: { hash: VALID_N3_TOKEN_HASH, limit: 2, cursor },
      }, emptyNeoServices, emptyContractServices);
      expect(page.result).toMatchObject({ data: [event(12), event(13)],
        paging: { count: 2, next_cursor: null, window_exhausted: false } });
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });
    test('reports the offset cap instead of advertising an unreachable cursor', async () => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse([event(1), event(2)])) as any;
      const page = await callTool('n3_list_nep17_transfers_by_contract',
        { contractHash: VALID_N3_TOKEN_HASH, limit: 2, skip: 10000 }, emptyNeoServices, emptyContractServices);
      expect(page.result).toMatchObject({ paging: { next_cursor: null, window_exhausted: true } });
    });
    test('contract transfer cursor rejects other scopes or offset before fetch', async () => {
      const cursor = await firstCursor();
      for (const opts of [{ network: 'testnet' }, { contractHash: '0x' + 'd'.repeat(40) },
        { skip: 0 }, { cursor: 'unknown' }, { cursor: cursor.replace('_1_', '_10001_') }]) {
        expect((await resume(cursor, [], opts)).error).toBeDefined();
        expect(global.fetch).not.toHaveBeenCalled();
      }
    });
    test('contract transfer cursor refuses missing, moved and over-window boundaries', async () => {
      const cursor = await firstCursor();
      for (const rows of [[], [event(12)], [{ ...event(11), block_index: 19 }],
        Array.from({ length: 11 }, (_, i) => event(i + 2))]) {
        expect((await resume(cursor, rows)).error).toBeDefined();
        expect(global.fetch).toHaveBeenCalledTimes(1);
      }
    });
    test('accepts multiple notifications, executions and descending transaction ties', async () => {
      const result = await read([row, { ...row, notification_index: 3 },
        { ...row, execution_index: 2, notification_index: 0 },
        { ...row, txid: '0x' + 'a'.repeat(64) }]);
      expect(result.error).toBeUndefined();
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });
    test.each([
      {}, { amount_raw: '1' }, { timestamp_ms: row.timestamp_ms - 1 },
      { txid: row.txid.toUpperCase() }, { notification_index: 1 },
      { execution_index: 0 }, { notification_index: -1 }, { execution_index: 1.5 },
      { block_index: null }, { timestamp_ms: Number.MAX_SAFE_INTEGER + 1 },
      { txid: '0x' + 'c'.repeat(64) }, { txid: '0x' + 'a'.repeat(64), timestamp_ms: row.timestamp_ms + 1 },
    ])('rejects malformed, duplicated or reordered events %#', async change => {
      expect((await read([row, { ...row, ...change }])).error).toBeDefined();
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });
  });

  test('contract transfer reads preserve exact amounts and use the Fura transfer table', async () => {
    const row = {
      network: 'mainnet', contract_hash: VALID_N3_TOKEN_HASH, txid: '0x' + 'a'.repeat(64),
      block_index: 20, execution_index: 0, notification_index: 1, timestamp_ms: 1700000000000,
      amount_raw: '90071992547409931234567',
    };
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse([row]));
    global.fetch = fetchMock as any;

    const output = await callTool(
      'n3_list_nep17_transfers_by_contract',
      { contractHash: VALID_N3_TOKEN_HASH, limit: 20, skip: 40 },
      emptyNeoServices,
      emptyContractServices,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(fetchMock.mock.calls[0][0]);
    expect(url.pathname).toBe('/rest/v1/nep17_transfers');
    expect(url.searchParams.get('network')).toBe('eq.mainnet');
    expect(url.searchParams.get('contract_hash')).toBe('eq.' + VALID_N3_TOKEN_HASH);
    expect(url.searchParams.get('limit')).toBe('20');
    expect(url.searchParams.get('offset')).toBe('40');
    expect(JSON.stringify(output)).toContain(row.amount_raw);
  });

  test('n3_contract_by_name is repointed to the global search REST endpoint (q=name)', async () => {
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({ data: { hits: [] } }));
    global.fetch = fetchMock as any;

    await callTool(
      'n3_contract_by_name',
      { name: 'flamingo' },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(`${N3_MAINNET}/search?q=flamingo`);
  });

  describe('N3 USD directory', () => {
    const row = {
      network: 'mainnet', contract_hash: '0x68b938cc42b6a2d54fb9040f5facf4290ebb8c5f',
      display_name: 'Example', symbol: 'USDT', standard: 'NEP17',
      decimals: 6, decimals_known: true, total_supply_raw: '9007199254740993000001',
      total_supply_known: true, holder_count: 0,
    };
    const page = {
      view: 'directory-v1', data: [row], evidence: { network: 'mainnet', fresh: false },
      paging: { limit: 12, count: 1, total: 13, offset: 12 },
    };
    async function read(body: unknown, skip = 12, network = 'mainnet') {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse(body)) as any;
      return callTool('n3_analyze_stablecoins', { network, skip }, emptyNeoServices, emptyContractServices);
    }
    test('reads one page without a detail fan-out and keeps unverified evidence explicit', async () => {
      const result = await read(page);
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect((global.fetch as jest.Mock).mock.calls[0][0]).toBe(
        N3_MAINNET + '/tokens?view=directory-v1&standard=NEP17&search=USD&limit=12&offset=12');
      expect(result.result).toMatchObject({
        version: 'neo-stablecoin-candidates/v1', chain: 'n3', network: 'mainnet',
        candidates: [{ contractHash: row.contract_hash, token: { holder_count: 0, total_supply_raw: row.total_supply_raw },
          classification: 'usd_name_or_symbol_candidate', pegAndReserveStatus: 'not_verified_by_explorer_evidence' }],
        evidence: { fresh: false }, coverage: { exhaustive: false, offset: 12, total: 13, returned: 1 },
      });
    });
    test('supports a legacy directory without reporting a holder sum as supply', async () => {
      const result = await read({ ...page, view: undefined, evidence: { network: 'testnet' },
        data: [{ ...row, network: 'testnet', total_supply_known: false, indexed_holder_balance_sum_raw: '444' }] }, 12, 'testnet');
      expect(result.error).toBeUndefined();
      expect(result.result).toMatchObject({ candidates: [{ token: { total_supply_known: false, total_supply_raw: null } }] });
    });
    test.each([
      null, {}, { ...page, view: 'bad' }, { ...page, evidence: { network: 'testnet' } },
      { ...page, data: [{ ...row, network: 'testnet' }] }, { ...page, data: [{ ...row, symbol: 'X' }] },
      { ...page, data: [{ ...row, total_supply_raw: 1.2 }] }, { ...page, data: [{ ...row, standard: 'NEP11' }] },
      { ...page, data: [row,row], paging: { ...page.paging, total: 14, count: 2 } },
      { ...page, data: [] }, { ...page, paging: { ...page.paging, offset: 0 } },
    ])('rejects an unavailable or inconsistent page %#', async body => {
      expect((await read(body)).error).toBeDefined();
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });
    test('checks the offset before reading', async () => {
      expect((await read(page, -1)).error).toBeDefined();
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  test('returns a validation error (no fetch) for an invalid N3 address', async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock as any;

    const response = await callTool(
      'n3_get_address',
      { address: 'not-a-neo-address' },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(response.error).toBeDefined();
  });

  // ── Neo X (Blockscout v2) tools — unchanged, must keep working ───────────────

  test('routes x_get_address to Blockscout with a normalized 0x address', async () => {
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({ hash: VALID_EVM_ADDRESS }));
    global.fetch = fetchMock as any;

    const response = await callTool(
      'x_get_address',
      { address: VALID_EVM_ADDRESS.toUpperCase().replace('0X', '0x'), network: 'neox-mainnet' },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      `https://xexplorer.neo.org/api/v2/addresses/${VALID_EVM_ADDRESS}`,
    );
    expect(response.result).toEqual({ hash: VALID_EVM_ADDRESS });
  });

  test('keeps same-symbol Neo X stablecoins as candidates rather than verified issuers', async () => {
    const token = '0x242D405a58F2358eC2810De195b31FbD0508bb18';
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(jsonResponse({
        items: [{
          type: 'token',
          name: 'Bridged USDT',
          symbol: 'USDT',
          address_hash: token,
        }],
      }))
      .mockResolvedValueOnce(jsonResponse({
        address: token.toLowerCase(),
        name: 'Bridged USDT',
        symbol: 'USDT',
        decimals: '6',
      }));
    global.fetch = fetchMock as any;

    const response = await callTool(
      'x_analyze_stablecoins',
      { network: 'neox-mainnet' },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(response.result).toMatchObject({
      version: 'neo-stablecoin-candidates/v1',
      chain: 'neox',
      network: 'neox-mainnet',
      candidates: [{
        address: token.toLowerCase(),
        classification: 'usd_name_or_symbol_candidate',
        pegAndReserveStatus: 'not_verified_by_explorer_evidence',
      }],
      coverage: { exhaustive: false },
    });
  });

  test('returns a validation error (no fetch) for an invalid EVM address', async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock as any;

    const response = await callTool(
      'x_get_address',
      { address: 'not-an-evm-address' },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(response.error).toBeDefined();
  });

  test('x_query routes a vetted endpoint to Blockscout with a substituted typed path segment', async () => {
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({ hash: VALID_EVM_ADDRESS }));
    global.fetch = fetchMock as any;

    const response = await callTool(
      'x_query',
      { endpoint: 'get_address', params: { address: VALID_EVM_ADDRESS } },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Mainnet only: x_query exposes no network field, resolveNeoxNetworkParam -> neox-mainnet.
    expect(fetchMock.mock.calls[0][0]).toBe(
      `https://xexplorer.neo.org/api/v2/addresses/${VALID_EVM_ADDRESS}`,
    );
    expect(response.result).toEqual({ hash: VALID_EVM_ADDRESS });
  });

  test('x_query rejects a non-allowlisted endpoint with NO network call', async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock as any;

    const response = await callTool(
      'x_query',
      { endpoint: 'bogus', params: {} },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(response.error).toBeDefined();
  });

  test('x_query rejects a path-traversal path param (SSRF-proof) with NO network call', async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock as any;

    const response = await callTool(
      'x_query',
      { endpoint: 'get_address', params: { address: '../../../../etc/passwd' } },
      emptyNeoServices,
      emptyContractServices,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(response.error).toBeDefined();
  });

  // --- Phase 2 gated tools: query_indexer_find + x_graphql ---
  // query_indexer_find still targets the (currently-unreachable) neo3fura JSON-RPC gateway and
  // stays GATED; x_graphql targets the Blockscout GraphQL endpoint and stays GATED. Both must
  // (a) refuse with a clear "disabled" error and NO network call while their feature flag is off
  // (the default), (b) POST a guard-sanitized request when the flag is stubbed on, and (c) reject
  // an injection attempt (a $where operator / a mutation) with NO network call even when enabled.
  // The flags are reset after each case so a stubbed enable can never leak into another test.
  describe('gated Phase 2 tools', () => {
    afterEach(() => {
      config.n3index.findEnabled = false;
      config.neox.graphqlEnabled = false;
    });

    test('query_indexer_find refuses with NO fetch while N3INDEX_FIND_ENABLED is off', async () => {
      const fetchMock = jest.fn();
      global.fetch = fetchMock as any;

      const response = await callTool(
        'query_indexer_find',
        { collection: 'transactions', filter: { sender: VALID_N3_ADDRESS } },
        emptyNeoServices,
        emptyContractServices,
      );

      expect(fetchMock).not.toHaveBeenCalled();
      expect(response.error).toBeDefined();
      expect((response.error as { message: string }).message).toMatch(/disabled/i);
    });

    test('x_graphql refuses with NO fetch while NEOX_GRAPHQL_ENABLED is off', async () => {
      const fetchMock = jest.fn();
      global.fetch = fetchMock as any;

      const response = await callTool(
        'x_graphql',
        { query: '{ block(number: 1) { hash } }' },
        emptyNeoServices,
        emptyContractServices,
      );

      expect(fetchMock).not.toHaveBeenCalled();
      expect(response.error).toBeDefined();
      expect((response.error as { message: string }).message).toMatch(/disabled/i);
    });

    test('query_indexer_find (enabled) POSTs the sanitized PascalCase Filter to the JSON-RPC gateway', async () => {
      config.n3index.findEnabled = true;
      const fetchMock = jest.fn().mockResolvedValue(
        jsonResponse({ jsonrpc: '2.0', id: 1, result: [] }),
      );
      global.fetch = fetchMock as any;

      await callTool(
        'query_indexer_find',
        {
          collection: 'transactions',
          filter: { sender: VALID_N3_ADDRESS },
          sort: { blockIndex: -1 },
          limit: 5000,
        },
        emptyNeoServices,
        emptyContractServices,
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      // Mainnet only: query_indexer_find exposes no network field. It still uses the JSON-RPC
      // transport (the neo3fura gateway), which is why it stays gated off by default.
      expect(url).toBe(N3_MAINNET);
      const sent = JSON.parse(init.body as string);
      expect(sent.method).toBe('GetTransactionList');
      // The whole { Filter, Sort, Limit, Skip } request is rebuilt by the guard: only the
      // allowlisted PascalCase Filter/Sort survive, and limit is clamped to the cap.
      expect(sent.params.Filter).toEqual({ sender: VALID_N3_ADDRESS });
      expect(sent.params.Sort).toEqual({ blockIndex: -1 });
      expect(sent.params.Limit).toBe(100);
      expect(sent.params.Skip).toBe(0);
    });

    test('query_indexer_find (enabled) rejects a $where injection with NO fetch', async () => {
      config.n3index.findEnabled = true;
      const fetchMock = jest.fn();
      global.fetch = fetchMock as any;

      const response = await callTool(
        'query_indexer_find',
        { collection: 'transactions', filter: { $where: 'sleep(1000)' } },
        emptyNeoServices,
        emptyContractServices,
      );

      expect(fetchMock).not.toHaveBeenCalled();
      expect(response.error).toBeDefined();
    });

    test('query_indexer_find (enabled) rejects an unknown collection with NO fetch', async () => {
      config.n3index.findEnabled = true;
      const fetchMock = jest.fn();
      global.fetch = fetchMock as any;

      const response = await callTool(
        'query_indexer_find',
        { collection: 'Transaction', filter: {} },
        emptyNeoServices,
        emptyContractServices,
      );

      expect(fetchMock).not.toHaveBeenCalled();
      expect(response.error).toBeDefined();
    });

    test('x_graphql (enabled) POSTs a vetted read query to the Blockscout GraphQL endpoint', async () => {
      config.neox.graphqlEnabled = true;
      const fetchMock = jest.fn().mockResolvedValue(
        jsonResponse({ data: { block: { hash: VALID_EVM_ADDRESS } } }),
      );
      global.fetch = fetchMock as any;

      const response = await callTool(
        'x_graphql',
        { query: '{ block(number: 1) { hash } }' },
        emptyNeoServices,
        emptyContractServices,
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      // Mainnet only: x_graphql exposes no network field; the GraphQL path is /api/v1/graphql.
      expect(url).toBe('https://xexplorer.neo.org/api/v1/graphql');
      expect(init.method).toBe('POST');
      const sent = JSON.parse(init.body as string);
      expect(sent.query).toBe('{ block(number: 1) { hash } }');
      expect(response.result).toEqual({ data: { block: { hash: VALID_EVM_ADDRESS } } });
    });

    test('x_graphql (enabled) rejects a mutation with NO fetch', async () => {
      config.neox.graphqlEnabled = true;
      const fetchMock = jest.fn();
      global.fetch = fetchMock as any;

      const response = await callTool(
        'x_graphql',
        { query: 'mutation { setThing(id: 1) { ok } }' },
        emptyNeoServices,
        emptyContractServices,
      );

      expect(fetchMock).not.toHaveBeenCalled();
      expect(response.error).toBeDefined();
    });
  });
});
