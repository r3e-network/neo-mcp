// src/handlers/tool-handler.ts
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import {
  MAX_TRANSACTION_WAIT_TIMEOUT_MS,
  MIN_TRANSACTION_POLL_INTERVAL_MS,
  NeoService,
  NeoNetwork,
} from '../services/neo-service';
import { ContractService } from '../contracts/contract-service';
import { sanitizeWalletMetadata, WalletService } from '../services/wallet-service';
import { config, NetworkMode } from '../config';
import {
  validateAddress,
  validateHash,
  validateScriptHash,
  validateNetwork,
  validateInteger,
  validateTokenAmount,
  validateEvmAddress,
  validateEvmHash,
  validateEvmBlockRef,
  sanitizeString,
} from '../utils/validation';
import { handleError, createSuccessResponse } from '../utils/error-handler';
import { chargeClientRateLimit } from '../utils/client-rate-limit';
import { blockRpc, n3BlockSummary } from './n3-block-summary';
import { assertIndexerAvailable } from '../utils/indexer-availability';
import { callIndexerRpc } from '../contracts/indexer-rpc-client';
import { assertAllowedEndpoint, buildEndpointRequest } from '../indexer/blockscout-query-guard';
import { assertAllowedCollection, validateFind } from '../indexer/indexer-find-guard';
import { validateGraphqlQuery } from '../indexer/blockscout-graphql-guard';
import { fetchBlockscout, resolveNeoxNetwork, NeoxNetwork } from '../contracts/blockscout-client';
import { fetchN3Index } from '../contracts/n3index-rest-client';
import { assertAllowedN3Endpoint, buildN3EndpointRequest } from '../indexer/n3-rest-guard';
import { postBlockscoutGraphql } from '../contracts/blockscout-graphql-client';
import { n3UsdDirectory } from './n3-usd-directory';
import { n3TokenDirectory } from './n3-token-directory';
import { ValidationError } from '../utils/errors';
import { checkAccountEvents, eventBoundary } from '../indexer/account-events';
import { indexedTransaction } from '../indexer/indexed-transaction';
import { contractHistory } from '../indexer/contract-history';
import { accountHistory, historyBoundary } from '../indexer/account-history';
import { accountSnapshot } from '../indexer/account-snapshot';
import { tryGetAddressFromScriptHash } from '../metadata/known-accounts';
import { nftItemSnapshot } from '../indexer/nft-item';
import { accountAssetPage, assetBoundary, checkRankedPage } from '../indexer/ranked-page';
import { candidatePage } from '../indexer/candidate-page';
import { observedFees } from '../indexer/fee-snapshot';
import {
  N3_PROPOSAL_TOOLS,
  NEOX_PROPOSAL_TOOLS,
  dispatchN3ProposalTool,
  dispatchNeoxProposalTool,
} from './proposal-tools';
import { NEOX_NODE_TOOLS, dispatchNeoxNodeTool } from './neox-node-tools';
import { handleN3TransactionStatus, readApplicationLogDetail, readTransactionDetail } from './n3-transaction-status';
import { beginChainTip, beginPublicRead, readOnce } from './n3-public-read';
import { isUnsupportedRpcMethodError } from '../utils/rpc-client';
import type { Nep17TransfersResponse, Nep11TransfersResponse, Nep11BalancesResponse } from '../types/neo';
import { checkExplorerCancellation, waitForExplorerRead } from '../contracts/explorer-read';
import { NEO_DATA_TOOLS, dispatchNeoDataTool } from './neo-data-tools';
import {
  ECOSYSTEM_META_TOOLS,
  ECOSYSTEM_N3_TOOLS,
  dispatchEcosystemMetaTool,
  dispatchEcosystemN3Tool,
} from './ecosystem-tools';
import { NEOX_ANALYSIS_TOOLS, dispatchNeoxAnalysisTool } from './neox-analysis-tools';
import { NEOX_FURA_TOOLS, dispatchNeoxFuraTool } from './neox-fura-tools';
import { ACCOUNT_WATCH_TOOLS, dispatchAccountWatchTool } from './account-watch-tools';
import { APP_INTENT_TOOLS, dispatchAppIntentTool } from './app-intent-tools';
import {
  RECIPIENT_RESOLUTION_TOOLS,
  dispatchRecipientResolutionTool,
} from './recipient-resolution';
import { ACCOUNT_ACTIVITY_TOOLS, summarizeAccountActivity } from './account-activity-tools';

// --- Individual Tool Handlers ---

async function handleGetNetworkMode(): Promise<Record<string, unknown>> {
  const availableNetworks = [];

  if (config.networkMode === NetworkMode.MAINNET_ONLY || config.networkMode === NetworkMode.BOTH) {
    availableNetworks.push(NeoNetwork.MAINNET);
  }

  if (config.networkMode === NetworkMode.TESTNET_ONLY || config.networkMode === NetworkMode.BOTH) {
    availableNetworks.push(NeoNetwork.TESTNET);
  }

  const defaultNetwork = config.networkMode === NetworkMode.TESTNET_ONLY
    ? NeoNetwork.TESTNET
    : NeoNetwork.MAINNET;

  return createSuccessResponse({
    networkMode: config.networkMode,
    mode: config.networkMode,
    availableNetworks,
    defaultNetwork
  });
}

async function handleGetBlockchainInfo(neoService: NeoService, scope?: object): Promise<unknown> {
  try {
    const info = await neoService.getBlockchainInfo(scope);
    checkExplorerCancellation();
    return createSuccessResponse(info);
  } catch (error) {
    return handleError(error);
  }
}

// A summary must sample its tip after reading history. Scope follow-ups to
// that specific transfer read, not to older direct calls or previous windows.
function accountContext(service: NeoService, network: NeoNetwork, scope?: object) {
  let owner = scope ?? service;
  const key = (method: string, param?: string | number) =>
    JSON.stringify([method, network, param, scope && service.getRpcUrls()]);
  return {
    getNep17Transfers: (address: string, window: TransferWindow) =>
      readTransfers(service, network, scope, 'nep17', address, window, flight => { owner = flight; }),
    getBlockCount: () => readOnce(owner, key('activity-tip'), () => service.getBlockCount()),
    getUnclaimedGas: (address: string) =>
      readOnce(owner, key('unclaimed-gas', address), () => service.getUnclaimedGas(address), true),
    async getBlock(height: number) {
      try {
        return await readOnce(owner, key('activity-header', height), () => service.getBlockHeader(height));
      } catch (error) {
        // Never issue a second, larger read on timeout or malformed data.
        if (!isUnsupportedRpcMethodError(error)) throw error;
        return readOnce(owner, key('activity-block', height), () => service.getBlock(height));
      }
    },
  };
}

async function handleGetBlockCount(neoService: NeoService, scope?: object): Promise<unknown> {
  try {
    const tip = beginChainTip(neoService, scope);
    const count = await waitForExplorerRead(tip.result);
    checkExplorerCancellation();
    return createSuccessResponse({
      blockCount: count,
      height: Math.max(0, count - 1),
      network: neoService.getNetwork(),
    });
  } catch (error) {
    return handleError(error);
  }
}

function addBlockTimeIso(block: Record<string, unknown>): Record<string, unknown> {
  const rawTime = block.time;
  if (
    (typeof rawTime !== 'number' && typeof rawTime !== 'string')
    || (typeof rawTime === 'string' && !/^\d+$/.test(rawTime))
  ) {
    return block;
  }
  const timestampMs = Number(rawTime);
  if (!Number.isSafeInteger(timestampMs) || timestampMs < 0 || timestampMs > 8_640_000_000_000_000) {
    return block;
  }
  return {
    ...block,
    timeIso: new Date(timestampMs).toISOString(),
  };
}

async function handleGetBlock(
  input: Record<string, unknown>, neoService: NeoService, network: NeoNetwork, scope?: object,
): Promise<unknown> {
  try {
    let blockReference: string | number;
    if (typeof input.hashOrHeight === 'string') {
      blockReference = validateHash(input.hashOrHeight);
    } else if (typeof input.hashOrHeight === 'number') {
      blockReference = validateInteger(input.hashOrHeight);
    } else {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'hashOrHeight must be a string or number');
    }
    for (const key of ['includeStateRoot', 'summaryOnly']) {
      if (input[key] !== undefined && typeof input[key] !== 'boolean') {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, key + ' must be a boolean');
      }
    }
    if (neoService.getNetwork() !== network) throw new ValidationError('Mismatched N3 block network');
    if (input.summaryOnly === true) {
      return createSuccessResponse(await n3BlockSummary(neoService, blockReference, input.includeStateRoot === true, scope));
    }
    const rpc = blockRpc(neoService, scope);
    const block = addBlockTimeIso(await rpc.block(blockReference, true));
    if (input.includeStateRoot !== true) return createSuccessResponse(block);

    const returnedIndex = block.index;
    if (
      typeof blockReference === 'string'
      && typeof returnedIndex !== 'number'
      && typeof returnedIndex !== 'string'
    ) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        'Block response does not contain a valid index for state-root lookup',
      );
    }
    const blockHeight = typeof blockReference === 'number'
      ? blockReference
      : validateInteger(returnedIndex as string | number);
    const stateRootValidation = await rpc.state(blockHeight, true);
    return createSuccessResponse({
      ...block,
      stateRootValidation,
    });
  } catch (error) {
    return handleError(error);
  }
}

async function handleGetTransaction(
  input: Record<string, unknown>, neoService: NeoService, network: NeoNetwork, publicReads?: object,
): Promise<unknown> {
  try {
    const hash = validateHash(input.txid as string);
    const tx = await readTransactionDetail(neoService, network, hash, publicReads);
    return createSuccessResponse(tx);
  } catch (error) {
    return handleError(error);
  }
}


async function handleGetApplicationLog(
  input: Record<string, unknown>, neoService: NeoService, network: NeoNetwork, publicReads?: object,
): Promise<unknown> {
  try {
    const hash = validateHash(input.txid as string);
    if (input.summaryOnly !== undefined && typeof input.summaryOnly !== 'boolean') {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'summaryOnly must be a boolean');
    }
    return createSuccessResponse(await readApplicationLogDetail(
      neoService, network, hash, input.summaryOnly === true, publicReads,
    ));
  } catch (error) {
    return handleError(error);
  }
}

async function handleWaitForTransaction(input: Record<string, unknown>, neoService: NeoService): Promise<unknown> {
  try {
    validateHash(input.txid as string);
    const timeoutMs = input.timeoutMs !== undefined ? validateInteger(input.timeoutMs as string | number) : 30000;
    const pollIntervalMs = input.pollIntervalMs !== undefined ? validateInteger(input.pollIntervalMs as string | number) : 1000;

    if (timeoutMs <= 0) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'timeoutMs must be greater than zero.');
    }

    if (pollIntervalMs <= 0) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'pollIntervalMs must be greater than zero.');
    }
    if (timeoutMs > MAX_TRANSACTION_WAIT_TIMEOUT_MS) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `timeoutMs must not exceed ${MAX_TRANSACTION_WAIT_TIMEOUT_MS}.`
      );
    }
    if (pollIntervalMs < MIN_TRANSACTION_POLL_INTERVAL_MS) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `pollIntervalMs must be at least ${MIN_TRANSACTION_POLL_INTERVAL_MS}.`
      );
    }

    const result = await neoService.waitForTransaction(input.txid as string, {
      timeoutMs,
      pollIntervalMs,
      includeApplicationLog: Boolean(input.includeApplicationLog),
    });
    return createSuccessResponse(result);
  } catch (error) {
    return handleError(error);
  }
}

async function handleGetUnclaimedGas(
  input: Record<string, unknown>, neoService: NeoService, network: NeoNetwork, scope?: object,
): Promise<unknown> {
  try {
    validateAddress(input.address as string);
    const result = await accountContext(neoService, network, scope).getUnclaimedGas(input.address as string);
    checkExplorerCancellation();
    return createSuccessResponse(result);
  } catch (error) {
    return handleError(error);
  }
}

type TransferStandard = 'nep17' | 'nep11';
type TransferWindow = { fromTimestampMs?: number; toTimestampMs?: number };

// The activity summary and direct history tools read the same event stream.
// Keep the exact RPC window (including omitted endpoints) in the sharing key.
async function readTransfers(
  service: NeoService, network: NeoNetwork, publicReads: object | undefined,
  standard: TransferStandard, address: string, window: TransferWindow, observe?: (flight: object) => void,
) {
  const selected = service.getNetwork?.();
  if (selected && selected !== network) throw new Error('Mismatched N3 transfer network');
  const key = JSON.stringify(['transfers', network, address, standard,
    window.fromTimestampMs, window.toTimestampMs, publicReads && service.getRpcUrls()]);
  const flight = beginPublicRead<Nep17TransfersResponse | Nep11TransfersResponse>(
    publicReads ?? service, key, () => standard === 'nep17'
      ? service.getNep17Transfers(address, window)
      : service.getNep11Transfers(address, window),
  );
  const history = await flight.result;
  checkExplorerCancellation();
  if (history?.address !== address || !Array.isArray(history.sent) || !Array.isArray(history.received)
    || (history.chain != null && history.chain !== 'n3') || (history.network != null && history.network !== network)
    || (history.standard != null && history.standard !== standard)) {
    throw new Error('Mismatched N3 transfer response');
  }
  // Summaries only read these rows. Keep them on the same promise so
  // followers start their header reads together, even on fast responses.
  // Isolate each direct tool result before exposing it to a caller.
  observe?.(flight);
  const rows = !observe && flight.subscribers > 1 ? structuredClone(history) : history;
  return { ...rows, chain: 'n3', network, standard };
}

async function handleGetTransfers(
  input: Record<string, unknown>, service: NeoService, network: NeoNetwork,
  publicReads: object | undefined, standard: TransferStandard,
) {
  const address = validateAddress(input.address as string);
  const fromTimestampMs = input.fromTimestampMs !== undefined ? validateInteger(input.fromTimestampMs as string | number) : undefined;
  const toTimestampMs = input.toTimestampMs !== undefined ? validateInteger(input.toTimestampMs as string | number) : undefined;
  if (fromTimestampMs !== undefined && toTimestampMs !== undefined && fromTimestampMs > toTimestampMs) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'fromTimestampMs must be less than or equal to toTimestampMs.');
  }
  return createSuccessResponse(await readTransfers(service, network, publicReads, standard, address, {
    ...(fromTimestampMs !== undefined ? { fromTimestampMs } : {}),
    ...(toTimestampMs !== undefined ? { toTimestampMs } : {}),
  }));
}

// Validate the shared result once. A missing amount is unknown, and
// must never default to a unit or be used to infer the number of IDs.
function checkNftInventory(data: Nep11BalancesResponse, address: string, network: NeoNetwork): void {
  const scoped = (row: Record<string, unknown>) => !row.error
    && (row.address == null || row.address === address) && (row.chain == null || row.chain === 'n3')
    && (row.network == null || row.network === network) && (row.standard == null || row.standard === 'nep11');
  const quantity = (value: unknown) => value == null ||
    (typeof value === 'number' ? Number.isSafeInteger(value) && value >= 0
      : typeof value === 'string' && /^(0|[1-9]\d{0,77})$/.test(value));
  if (data?.address !== address || !Array.isArray(data.balance) || !scoped(data)) {
    throw new Error('Mismatched N3 NFT inventory');
  }
  const contracts = new Set<string>();
  for (const group of data.balance) {
    const hash = typeof group?.assethash === 'string' ? group.assethash.toLowerCase() : '';
    if (!/^0x[0-9a-f]{40}$/.test(hash) || contracts.has(hash) || !Array.isArray(group.tokens)
      || !scoped(group) || !quantity(group.amount) || (group.tokenCount != null && group.tokenCount !== group.tokens.length)) {
      throw new Error('Invalid N3 NFT collection');
    }
    contracts.add(hash);
    const ids = new Set<string>();
    for (const item of group.tokens) {
      const id = item?.tokenid;
      const block = item?.lastupdatedblock;
      if (typeof id !== 'string' || !id.trim() || id.length > 256 || /\p{Cc}/u.test(id) || ids.has(id)
        || !scoped(item) || !quantity(item.amount)
        || (block != null && (typeof block !== 'number' || !Number.isSafeInteger(block) || block < 0))) {
        throw new Error('Invalid N3 NFT item');
      }
      ids.add(id);
    }
  }
}

async function handleGetBalance(
  name: 'get_balance' | 'get_nep11_balances', input: Record<string, unknown>, neoService: NeoService, network: NeoNetwork, publicReads?: object,
): Promise<unknown> {
  try {
    const address = validateAddress(input.address as string);
    const selected = neoService.getNetwork?.();
    if (selected && selected !== network) throw new Error('Mismatched N3 balance network');
    // An HTTP listener creates fresh services per request. Include the
    // ordered RPC list in that case, and keep Base58 address case intact.
    const key = JSON.stringify([name, network, address, publicReads && neoService.getRpcUrls()]);
    if (name === 'get_nep11_balances') {
      const inventory = await readOnce(publicReads ?? neoService, key, async () => {
        const data = await neoService.getNep11Balances(address);
        checkNftInventory(data, address, network);
        return data;
      }, true);
      checkExplorerCancellation();
      return createSuccessResponse({ ...inventory, chain: 'n3', network, standard: 'nep11' });
    }
    const balance = await readOnce(publicReads ?? neoService, key, () => neoService.getBalance(address), true);
    checkExplorerCancellation();
    if (balance.address !== address) throw new Error('Mismatched N3 balance address');
    return createSuccessResponse({ ...balance, chain: 'n3', network });
  } catch (error) {
    return handleError(error);
  }
}

function resolveContractReference(input: Record<string, unknown>): string {
  const reference = input?.contract ?? input?.contractReference ?? input?.contractName ?? input?.nameOrHash;
  if (typeof reference === 'string' && reference.trim()) {
    return reference.trim();
  }

  throw new ProtocolError(
    ProtocolErrorCode.InvalidParams,
    'Either scriptHash or a contract reference must be provided.'
  );
}

async function resolveInvocationScriptHash(input: Record<string, unknown>, contractService: ContractService): Promise<string> {
  if (typeof input?.scriptHash === 'string' && input.scriptHash.trim()) {
    return validateScriptHash(input.scriptHash);
  }

  return await contractService.resolveContractScriptHash(resolveContractReference(input));
}

async function handleInvokeReadContract(input: Record<string, unknown>, neoService: NeoService, contractService: ContractService): Promise<unknown> {
  try {
    const namedContractReference = !input?.scriptHash && (() => {
      try {
        return resolveContractReference(input);
      } catch {
        return undefined;
      }
    })();

    if (namedContractReference) {
      await contractService.assertContractDeployed(namedContractReference);
    }

    const result = namedContractReference
      ? await contractService.invokeReadContract(namedContractReference, input.operation as string, (input.args as unknown[]) || [])
      : await neoService.invokeReadContract(await resolveInvocationScriptHash(input, contractService), input.operation as string, (input.args as unknown[]) || []);

    return createSuccessResponse(result);
  } catch (error) {
    return handleError(error);
  }
}

async function handleGetWallet(input: Record<string, unknown>, walletService?: WalletService): Promise<unknown> {
  try {
    validateAddress(input.address as string);
    if (!walletService) {
      throw new ProtocolError(ProtocolErrorCode.InternalError, 'Wallet service is not available.');
    }
    const wallet = await walletService.getWallet(input.address as string);
    return createSuccessResponse(sanitizeWalletMetadata(wallet));
  } catch (error) {
    return handleError(error);
  }
}

async function handleEstimateTransferFees(input: Record<string, unknown>, neoService: NeoService): Promise<unknown> {
  try {
    validateAddress(input.fromAddress as string);
    validateAddress(input.toAddress as string);
    const amount = validateTokenAmount(input.amount);
    const fees = await neoService.calculateTransferFee(input.fromAddress as string, input.toAddress as string, input.asset as string, amount);
    return createSuccessResponse(fees);
  } catch (error) {
    return handleError(error);
  }
}

async function handleEstimateInvokeFees(input: Record<string, unknown>, neoService: NeoService, contractService: ContractService): Promise<unknown> {
  try {
    if (!input.signerAddress) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Signer address is required to estimate invocation fees.');
    }

    const namedContractReference = !input?.scriptHash && (() => {
      try {
        return resolveContractReference(input);
      } catch {
        return undefined;
      }
    })();

    if (namedContractReference) {
      await contractService.assertContractDeployed(namedContractReference);
    }

    const scriptHash = await resolveInvocationScriptHash(input, contractService);
    validateAddress(input.signerAddress as string);
    const fees = await neoService.calculateInvokeFee(input.signerAddress as string, scriptHash, input.operation as string, (input.args as unknown[]) || []);
    return createSuccessResponse(fees);
  } catch (error) {
    return handleError(error);
  }
}

async function handleListFamousContracts(input: Record<string, unknown>, contractService: ContractService): Promise<unknown> {
  try {
    const contracts = await contractService.listSupportedContracts();
    const availableContracts = contracts.filter(contract => contract.available);
    return {
      contracts: availableContracts,
      network: contractService.getNetwork()
    };
  } catch (error) {
    return handleError(error);
  }
}

// --- Analytical indexer (n3index REST) read tools ---
//
// The DEPLOYED n3index indexer (api.n3index.dev) is a REST API returning { data, meta }
// envelopes at GET `${base}/${network}/<path>` — NOT the neo3fura JSON-RPC gateway (which is
// currently unreachable). These tools therefore mirror the working Neo X x_query layer:
// resolveIndexerNetwork (mainnet-default) -> assertAllowedN3Endpoint -> buildN3EndpointRequest
// -> fetchN3Index. The model supplies an endpoint KEY + typed params; a raw path is NEVER
// constructed, so the request is SSRF/traversal-proof by construction.

/** Resolve and validate the N3 network for an indexer read (defaults to mainnet). */
function resolveIndexerNetwork(input: Record<string, unknown>): NeoNetwork {
  if (typeof input.network === 'string' && input.network.trim().length > 0) {
    return validateNetwork(input.network);
  }
  return NeoNetwork.MAINNET;
}

/**
 * Shared REST dispatch for the N3 analytical tools. Resolves the (mainnet-default) network,
 * asserts `endpoint` is a vetted N3_REST_CATALOG key, rebuilds { path, params } field-by-field
 * from the descriptor (the caller-supplied typed segment is validated + substituted and unknown
 * keys are rejected — SSRF/traversal-proof), then GETs the live REST resource. This is the same
 * three-step shape as the Neo X x_query -> fetchBlockscout wiring. `fetchN3Index` returns the raw
 * { data, meta } envelope, or null on 404 (surfaced as an empty/not-found success result).
 */
async function dispatchN3RestEndpoint(
  input: Record<string, unknown>,
  endpoint: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  try {
    // Refuse before the network, the URL or the envelope exists.
    assertIndexerAvailable(endpoint);
    const network = resolveIndexerNetwork(input);
    const desc = assertAllowedN3Endpoint(endpoint);
    if (endpoint === 'get_transaction') return createSuccessResponse(await indexedTransaction(network, desc, params));
    const snapshot = endpoint === 'get_address_summary';
    const history = endpoint === 'list_address_transactions';
    const events = endpoint === 'list_address_transfers';
    const assets = endpoint === 'list_address_balances';
    if ((snapshot || history || events || assets) && typeof params.address === 'string' && /^0x[0-9a-f]{40}$/i.test(params.address)) {
      params = { ...params, address: tryGetAddressFromScriptHash(params.address) };
    }
    const { path, params: query } = buildN3EndpointRequest(desc, params);
    if (history) {
      query.view = 'history-v1';
      query.limit ??= 20;
      if (query.cursor) historyBoundary(network, String(params.address), query.cursor);
    }
    if (events) {
      query.view = 'events-v1';
      query.limit ??= 20;
      if (query.cursor) eventBoundary(network, String(params.address), String(query.standard ?? 'all'), query.cursor);
    }
    if (snapshot) query.view = 'activity-v1';
    if (assets) {
      query.view = 'assets-v1';
      query.limit ??= 20;
      // A pre-upgrade cursor continues in its original, unguarded mode.
      if (!query.cursor || assetBoundary(network, String(params.address), query.cursor).revision) {
        query.snapshot = '1';
      }
    }
    if (endpoint === 'list_token_holders') query.view = 'ranks-v1';
    const result = await fetchN3Index(network, path, query);
    if (events) return createSuccessResponse(checkAccountEvents(result, network, String(params.address), query));
    if (history) return createSuccessResponse(accountHistory(result, network, String(params.address), query));
    if (snapshot) return createSuccessResponse(accountSnapshot(result, network, String(params.address)));
    if (assets) return createSuccessResponse(accountAssetPage(result, network, String(params.address), query));
    if (endpoint === 'list_token_holders') checkRankedPage(result, network, String(params.hash).trim(), query);
    return createSuccessResponse(result);
  } catch (error) {
    return handleError(error);
  }
}

async function handleN3GetAddress(input: Record<string, unknown>): Promise<unknown> {
  return dispatchN3RestEndpoint(input, 'get_address_summary', { address: input.address });
}

async function handleN3ListTransactionsByAddress(input: Record<string, unknown>): Promise<unknown> {
  return dispatchN3RestEndpoint(input, 'list_address_transactions', {
    address: input.address,
    cursor: input.cursor,
    limit: input.limit,
    offset: input.skip,
  });
}

async function handleN3ListTransfersByAddress(input: Record<string, unknown>): Promise<unknown> {
  return dispatchN3RestEndpoint(input, 'list_address_transfers', {
    address: input.address,
    cursor: input.cursor,
    standard: input.standard,
    limit: input.limit,
    offset: input.skip,
  });
}

async function handleN3AssetHolders(input: Record<string, unknown>): Promise<unknown> {
  return dispatchN3RestEndpoint(input, 'list_token_holders', {
    hash: input.contractHash,
    standard: input.standard,
    limit: input.limit,
    offset: input.skip,
    cursor: input.cursor,
  });
}

async function handleN3AssetsHeldByAddress(input: Record<string, unknown>): Promise<unknown> {
  return dispatchN3RestEndpoint(input, 'list_address_balances', {
    address: input.address,
    limit: input.limit,
    cursor: input.cursor,
    offset: input.skip,
  });
}

async function handleN3ContractByName(input: Record<string, unknown>): Promise<unknown> {
  // n3index has no by-name contract search endpoint; the global `search` returns typed hits
  // (including contract matches), so this repoints to `search` (q = name). Live data; the
  // tool name/schema are unchanged (its limit/skip do not apply to search and are ignored).
  return dispatchN3RestEndpoint(input, 'search', { q: input.name });
}

// Older query builders sent limit and offset here, which Fura ignored.
// Preserve an unambiguous first-page request without advertising pagination.
function dailyParams(input: Record<string, unknown>): Record<string, unknown> {
  const { limit, offset, ...params } = input;
  if (offset != null && offset !== 0 && offset !== '0') {
    throw new ValidationError('analytics_daily supports days, without an offset');
  }
  if (limit != null) {
    if (params.days != null) throw new ValidationError('Use days alone for analytics_daily');
    params.days = limit;
  }
  return params;
}

function dailyResult(value: unknown, network: NeoNetwork, days: number): unknown {
  if (value === null) return null;
  const result = recordOf(value);
  const paging = recordOf(result?.paging);
  const evidence = recordOf(result?.evidence);
  if (!result || !Array.isArray(result.data) || result.data.length > days ||
      (paging?.days != null && paging.days !== days) ||
      (evidence?.network != null && evidence.network !== network)) {
    throw new ValidationError('Daily analytics response does not match the requested window');
  }
  const data = result.data.map((item: unknown) => {
    const row = recordOf(item);
    if (!row || (row.network != null && row.network !== network)) {
      throw new ValidationError('Daily analytics row does not match the requested network');
    }
    // The pre-migration alias included network fees. Never report it as burn.
    return { ...row, fee_burned: row.system_fee_raw ?? null };
  });
  return { ...result, data };
}

// --- Generic catalog-driven indexer query (Phase 1: no client-authored Mongo) ---

/**
 * Generic vetted-endpoint indexer query over the live n3index REST API. `input.method` MUST be
 * a member of the immutable N3_REST_CATALOG (assertAllowedN3Endpoint) — it is now a REST
 * endpoint KEY (e.g. "get_address_summary"), NOT a JSON-RPC method — and the concrete request
 * path + query params are rebuilt field-by-field from the descriptor by buildN3EndpointRequest,
 * so no caller string is ever spread into the path and no unknown query key is forwarded —
 * SSRF/path-traversal-proof by construction (fetchN3Index also blocks redirects and caps the
 * body at 4 MiB).
 *
 * The tool input interface stays { method, params } so the frontend/query-builder contract is
 * unchanged.
 *
 * Network is supplied and pinned by the public tool registry. Internal callers
 * that omit it retain mainnet as the default.
 */
async function handleQueryIndexer(input: Record<string, unknown>): Promise<unknown> {
  try {
    // The refusal names the endpoint key the caller asked for (e.g. `analyze_address`),
    // so a gated tool is a diagnosis rather than a blank failure.
    assertIndexerAvailable(typeof input.method === 'string' && input.method.trim() ? input.method.trim() : 'query_indexer');
    const network = resolveIndexerNetwork(input);
    const desc = assertAllowedN3Endpoint(typeof input.method === 'string' ? input.method : '');
    // Prefer an explicit `params` object; otherwise fall back to the flat input MINUS the
    // `method` discriminator. The N3 REST guard tolerates network/endpoint/params but not
    // `method`, so it must be stripped before the strict per-endpoint whitelist runs.
    const { method: _method, ...flat } = input;
    const source = (input.params && typeof input.params === 'object' && !Array.isArray(input.params))
      ? (input.params as Record<string, unknown>)
      : flat;
    if (source.network !== undefined &&
        (typeof source.network !== 'string' || source.network.trim().toLowerCase() !== network)) {
      throw new ValidationError('Set the N3 network at the top level. A nested network must match it.');
    }
    if (input.method === 'list_contract_calls' || input.method === 'list_contract_events' ||
        input.method === 'list_contract_notifications') {
      return createSuccessResponse(await contractHistory(network, desc, source));
    }
    if (input.method === 'get_transaction' || input.method === 'get_address_summary' || input.method === 'list_address_transactions' ||
        input.method === 'list_address_transfers' || input.method === 'list_token_holders' || input.method === 'list_address_balances') {
      return dispatchN3RestEndpoint(input, input.method, source);
    }
    const daily = input.method === 'analytics_daily';
    const { path, params } = buildN3EndpointRequest(desc, daily ? dailyParams(source) : source);
    if (path === 'tokens' && params.view === 'directory-v1') {
      // Do not silently substitute a different page at the catalog limits.
      if (params.limit === 0 || Number(source.limit) > 100 || Number(source.offset) > 10000) {
        throw new ValidationError('Use a token directory limit of 1..100 and offset of 0..10000');
      }
      const page = await n3TokenDirectory(network, params);
      return createSuccessResponse({
        ...page,
        data: page.data.map(row => ({ ...row, decimals: row.decimals_known ? row.decimals : null })),
      });
    }
    if (input.method === 'get_nft_item') {
      const result = await fetchN3Index(network, path, { ...params, limit: 1 });
      return createSuccessResponse(nftItemSnapshot(result, network, String(source.hash), String(params.token_id_raw)));
    }
    if (input.method === 'fee_snapshot') {
      const sample = await fetchN3Index(network, path, { view: 'fees' });
      return createSuccessResponse(observedFees(sample, network));
    }
    const result = await fetchN3Index(network, path, params);
    // The full compatibility view gives NEP11 precedence on dual-standard
    // contracts. Refuse a contradictory page rather than silently switching
    // standards or dropping rows from the requested window.
    if (path === 'tokens' && params.standard != null) {
      const page = recordOf(result);
      const standard = String(params.standard).toUpperCase();
      if (!Array.isArray(page?.data) || page.data.some(row =>
        row?.standard !== standard || row.network !== network)) {
        throw new ValidationError('Unconfirmed full token page. Use list_tokens with view=directory-v1.');
      }
    }
    if (input.method === 'get_token' && params.standard != null) {
      const { data, evidence } = (result ?? {}) as { data?: Record<string, unknown>; evidence?: Record<string, unknown> };
      const hash = '0x' + String(source.hash).trim().toLowerCase().replace(/^0x/, '');
      if (data?.standard !== String(params.standard).toUpperCase() || data.contract_hash !== hash ||
          data.network !== network || (evidence?.network != null && evidence.network !== network)) {
        throw new ValidationError('Unconfirmed token standard, network or contract');
      }
    }
    if (desc.pathTemplate === 'governance/candidates') {
      return createSuccessResponse(candidatePage(result, network, params));
    }
    return createSuccessResponse(daily ? dailyResult(result, network, Number(params.days ?? 30)) : result);
  } catch (error) {
    return handleError(error);
  }
}

// --- Generic constrained-filter indexer query (Phase 2, GATED OFF by default) ---

/**
 * Constrained arbitrary-filter indexer query. Unlike `handleQueryIndexer` (fixed method +
 * typed scalar params), this lets a caller author a SMALL Mongo-shaped filter over an
 * allowlisted collection. It is GATED: execution only happens when config.n3index.findEnabled
 * is true (env N3INDEX_FIND_ENABLED); otherwise it refuses with a clear message BEFORE any
 * network call. When enabled, validateFind (indexer-find-guard) rebuilds the entire
 * { Filter, Sort, Limit, Skip } request field-by-field from the collection's indexed-field
 * allowlist — no caller object is spread, unknown fields/operators ($where/$or/…) are rejected,
 * and limit/skip are clamped — so the path is injection/DoS-proof by construction.
 *
 * MAINNET ONLY: the tool schema exposes no network field, so resolveIndexerNetwork -> mainnet.
 */
async function handleQueryIndexerFind(input: Record<string, unknown>): Promise<unknown> {
  try {
    // The master switch is checked first: with the indexer surface off this tool must
    // not reach the host even when its own phase-2 flag is on.
    assertIndexerAvailable('query_indexer_find');
    if (!config.n3index.findEnabled) {
      return handleError(
        new ValidationError('query_indexer_find is disabled; enable N3INDEX_FIND_ENABLED'),
      );
    }
    const network = resolveIndexerNetwork(input);
    const collection = typeof input.collection === 'string' ? input.collection : '';
    const desc = assertAllowedCollection(collection);
    const sanitized = validateFind(collection, input.filter, input.sort, input.limit, input.skip);
    const result = await callIndexerRpc(
      network,
      desc.rpcMethod,
      sanitized as unknown as Record<string, unknown>,
    );
    return createSuccessResponse(result);
  } catch (error) {
    return handleError(error);
  }
}

// --- Curated thin wrappers (ergonomic NL over the generic REST catalog path) ---
// Each forwards a fixed REST catalog endpoint via dispatchN3RestEndpoint, inheriting the exact
// same allowlist / param-whitelist / mainnet guarantees. The tool `skip` param maps to the REST
// `offset` query key.

async function handleN3ListBlocks(input: Record<string, unknown>): Promise<unknown> {
  return dispatchN3RestEndpoint(input, 'list_blocks', { limit: input.limit, offset: input.skip });
}

async function handleN3ListTransactions(input: Record<string, unknown>): Promise<unknown> {
  return dispatchN3RestEndpoint(input, 'list_transactions', { limit: input.limit, offset: input.skip });
}

async function handleN3GetTransactionIndexer(input: Record<string, unknown>): Promise<unknown> {
  return dispatchN3RestEndpoint(input, 'get_transaction', {
    txid: input.transactionHash ?? input.txid ?? input.hash,
  });
}

async function handleN3GetBlockIndexer(input: Record<string, unknown>): Promise<unknown> {
  // The REST get_block endpoint accepts either a height (integer) or a 0x block hash in the one
  // {blockRef} segment (validateN3BlockRef in the guard resolves both), so no branch is needed.
  return dispatchN3RestEndpoint(input, 'get_block', {
    blockRef: input.block ?? input.blockHash ?? input.blockHeight ?? input.hashOrHeight,
  });
}

async function handleN3ListNep17TransfersByContract(input: Record<string, unknown>): Promise<unknown> {
  return dispatchN3RestEndpoint(input, 'list_nep17_transfers_by_contract', {
    hash: input.contractHash,
    limit: input.limit,
    offset: input.skip,
    cursor: input.cursor,
  });
}

async function handleN3ListAssets(input: Record<string, unknown>): Promise<unknown> {
  return dispatchN3RestEndpoint(input, 'list_tokens', {
    limit: input.limit, offset: input.skip, standard: input.standard, search: input.search,
  });
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stringField(record: Record<string, unknown>, field: string): string {
  return typeof record[field] === 'string' ? String(record[field]).trim() : '';
}

function isUsdCandidate(record: Record<string, unknown>): boolean {
  const value = `${stringField(record, 'name')} ${stringField(record, 'title')} ${stringField(record, 'symbol')} ${stringField(record, 'display_name')}`;
  return /usd/i.test(value);
}

async function handleN3AnalyzeStablecoins(input: Record<string, unknown>): Promise<unknown> {
  try {
    assertIndexerAvailable('n3_analyze_stablecoins');
    const network = resolveIndexerNetwork(input);
    return createSuccessResponse(await n3UsdDirectory(network, input.skip));
  } catch (error) {
    return handleError(error);
  }
}

// --- Neo X (Blockscout v2) read tools ---

function resolveNeoxNetworkParam(input: Record<string, unknown>): NeoxNetwork {
  const raw = typeof input.network === 'string' && input.network.trim().length > 0
    ? input.network
    : 'neox-mainnet';
  return resolveNeoxNetwork(raw);
}

async function handleXSearch(input: Record<string, unknown>): Promise<unknown> {
  try {
    const network = resolveNeoxNetworkParam(input);
    const query = typeof input.q === 'string' ? sanitizeString(input.q) : '';
    if (!query) {
      throw new ValidationError('Search query "q" must be a non-empty string');
    }
    const result = await fetchBlockscout(network, 'search', { q: query });
    return createSuccessResponse(result);
  } catch (error) {
    return handleError(error);
  }
}

async function handleXGetAddress(input: Record<string, unknown>): Promise<unknown> {
  try {
    const network = resolveNeoxNetworkParam(input);
    const address = validateEvmAddress(input.address as string);
    const result = await fetchBlockscout(network, `addresses/${address}`);
    return createSuccessResponse(result);
  } catch (error) {
    return handleError(error);
  }
}

async function handleXListTransactionsByAddress(input: Record<string, unknown>): Promise<unknown> {
  try {
    const network = resolveNeoxNetworkParam(input);
    const address = validateEvmAddress(input.address as string);
    const result = await fetchBlockscout(network, `addresses/${address}/transactions`);
    return createSuccessResponse(result);
  } catch (error) {
    return handleError(error);
  }
}

async function handleXListTokenTransfers(input: Record<string, unknown>): Promise<unknown> {
  try {
    const network = resolveNeoxNetworkParam(input);
    const address = validateEvmAddress(input.address as string);
    const result = await fetchBlockscout(network, `addresses/${address}/token-transfers`);
    return createSuccessResponse(result);
  } catch (error) {
    return handleError(error);
  }
}

async function handleXTokenInfo(input: Record<string, unknown>): Promise<unknown> {
  try {
    const network = resolveNeoxNetworkParam(input);
    const token = validateEvmAddress(input.address as string);
    const result = await fetchBlockscout(network, `tokens/${token}`);
    return createSuccessResponse(result);
  } catch (error) {
    return handleError(error);
  }
}

async function handleXTokenHolders(input: Record<string, unknown>): Promise<unknown> {
  try {
    const network = resolveNeoxNetworkParam(input);
    const token = validateEvmAddress(input.address as string);
    const result = await fetchBlockscout(network, `tokens/${token}/holders`);
    return createSuccessResponse(result);
  } catch (error) {
    return handleError(error);
  }
}

async function handleXAnalyzeStablecoins(input: Record<string, unknown>): Promise<unknown> {
  try {
    const network = resolveNeoxNetworkParam(input);
    const search = recordOf(await fetchBlockscout(network, 'search', { q: 'USD' }));
    const rows = Array.isArray(search?.items) ? search.items : [];
    const seen = new Set<string>();
    const candidates = (
      await Promise.all(rows
        .map(recordOf)
        .filter((item): item is Record<string, unknown> => Boolean(item))
        .filter((item) => stringField(item, 'type').toLowerCase() === 'token' && isUsdCandidate(item))
        .slice(0, 12)
        .map(async (candidate) => {
          const rawAddress = stringField(candidate, 'address_hash');
          if (!rawAddress || seen.has(rawAddress.toLowerCase())) return null;
          const address = validateEvmAddress(rawAddress);
          seen.add(address.toLowerCase());
          const token = recordOf(await fetchBlockscout(network, `tokens/${address}`));
          return {
            address,
            discovery: candidate,
            token,
            classification: 'usd_name_or_symbol_candidate',
            pegAndReserveStatus: 'not_verified_by_explorer_evidence',
          };
        }))
    ).filter((item) => item !== null);

    return createSuccessResponse({
      version: 'neo-stablecoin-candidates/v1',
      chain: 'neox',
      network,
      query: 'USD',
      candidates,
      coverage: {
        discovery: 'blockscout_full_text_search',
        returned: candidates.length,
        exhaustive: false,
      },
      evidenceBoundary:
        'Candidates are selected only by indexed USD name/symbol text. Same-symbol contracts may be unrelated or malicious. Contract/source verification and on-chain supply do not prove issuer identity, fiat reserves, redemption, bridge provenance, or price stability.',
    });
  } catch (error) {
    return handleError(error);
  }
}

async function handleXBlock(input: Record<string, unknown>): Promise<unknown> {
  try {
    const network = resolveNeoxNetworkParam(input);
    const blockRef = validateEvmBlockRef(input.blockNumberOrHash as string | number);
    const result = await fetchBlockscout(network, `blocks/${blockRef}`);
    return createSuccessResponse(result);
  } catch (error) {
    return handleError(error);
  }
}

async function handleXTransaction(input: Record<string, unknown>): Promise<unknown> {
  try {
    const network = resolveNeoxNetworkParam(input);
    const hash = validateEvmHash(input.hash as string);
    const result = await fetchBlockscout(network, `transactions/${hash}`);
    return createSuccessResponse(result);
  } catch (error) {
    return handleError(error);
  }
}

// --- Generic catalog-driven Neo X query (Blockscout v2, mainnet-only) ---

/**
 * Generic vetted-endpoint Neo X query. `input.endpoint` MUST be a member of the
 * immutable X_ENDPOINT_CATALOG (assertAllowedEndpoint); the concrete request path and
 * query params are rebuilt field-by-field from the endpoint descriptor by
 * buildEndpointRequest, so no caller string is ever spread into the path and no unknown
 * query key is forwarded — SSRF/path-traversal-proof by construction (fetchBlockscout
 * also blocks redirects and caps the body at 4 MiB).
 *
 * MAINNET ONLY: the tool schema exposes no network field, so resolveNeoxNetworkParam
 * resolves to neox-mainnet.
 */
async function handleXQuery(input: Record<string, unknown>): Promise<unknown> {
  try {
    const network = resolveNeoxNetworkParam(input);
    const desc = assertAllowedEndpoint(typeof input.endpoint === 'string' ? input.endpoint : '');
    // Prefer an explicit `params` object; fall back to the flat input (the guard rejects
    // any key outside the endpoint's allowlist, and tolerates endpoint/params/network).
    const source = (input.params && typeof input.params === 'object' && !Array.isArray(input.params))
      ? (input.params as Record<string, unknown>)
      : input;
    const { path, params } = buildEndpointRequest(desc, source);
    const result = await fetchBlockscout(network, path, params);
    return createSuccessResponse(result);
  } catch (error) {
    return handleError(error);
  }
}

// --- Generic Neo X GraphQL query (Blockscout, Phase 2, GATED OFF by default) ---

/**
 * Arbitrary GraphQL query against the Neo X Blockscout GraphQL endpoint. This is the
 * truly-arbitrary Neo X layer (unlike x_query, whose every request is assembled from the
 * vetted endpoint catalog). It is GATED: execution only happens when config.neox.graphqlEnabled
 * is true (env NEOX_GRAPHQL_ENABLED); otherwise it refuses with a clear message BEFORE any
 * network call. When enabled, validateGraphqlQuery (blockscout-graphql-guard) enforces a
 * read-only envelope — no mutation/subscription, no introspection, no directives, bounded
 * depth/complexity/length, and JSON-only bounded variables — and only the vetted { query,
 * variables } is posted (the client is transport-only). SSRF is impossible: the URL is a
 * fixed constant, the caller never supplies a path.
 *
 * MAINNET ONLY: the tool schema exposes no network field, so resolveNeoxNetworkParam ->
 * neox-mainnet.
 */
async function handleXGraphql(input: Record<string, unknown>): Promise<unknown> {
  try {
    if (!config.neox.graphqlEnabled) {
      return handleError(
        new ValidationError('x_graphql is disabled; enable NEOX_GRAPHQL_ENABLED'),
      );
    }
    const network = resolveNeoxNetworkParam(input);
    const { query, variables } = validateGraphqlQuery(
      input.query as string,
      input.variables as object | undefined,
    );
    const result = await postBlockscoutGraphql(network, query, variables);
    return createSuccessResponse(result);
  } catch (error) {
    return handleError(error);
  }
}

const N3_INDEXER_TOOLS = new Set([
  'n3_get_address',
  'n3_list_transactions_by_address',
  'n3_list_transfers_by_address',
  'n3_asset_holders',
  'n3_assets_held_by_address',
  // n3_application_log has NO n3index REST endpoint; it is registered in index.ts as a thin
  // alias to the working NeoService-backed get_application_log tool, so it never reaches here.
  'n3_contract_by_name',
  // Generic catalog-driven query + curated wrappers (task #39, mainnet-only).
  'query_indexer',
  'n3_list_blocks',
  'n3_list_transactions',
  'n3_get_transaction',
  'n3_get_block',
  'n3_list_nep17_transfers_by_contract',
  'n3_list_assets',
  'n3_analyze_stablecoins',
  // Phase 2 constrained-filter query (gated behind N3INDEX_FIND_ENABLED, mainnet-only).
  'query_indexer_find',
]);

const NEOX_TOOLS = new Set([
  'x_search',
  'x_get_address',
  'x_list_transactions_by_address',
  'x_list_token_transfers',
  'x_token_info',
  'x_token_holders',
  'x_analyze_stablecoins',
  'x_block',
  'x_transaction',
  // Generic catalog-driven Blockscout query (mainnet-only).
  'x_query',
  // Phase 2 arbitrary GraphQL query (gated behind NEOX_GRAPHQL_ENABLED, mainnet-only).
  'x_graphql',
]);

async function dispatchAnalyticalTool(name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  switch (name) {
    case 'n3_get_address':
      return await handleN3GetAddress(input) as Record<string, unknown>;
    case 'n3_list_transactions_by_address':
      return await handleN3ListTransactionsByAddress(input) as Record<string, unknown>;
    case 'n3_list_transfers_by_address':
      return await handleN3ListTransfersByAddress(input) as Record<string, unknown>;
    case 'n3_asset_holders':
      return await handleN3AssetHolders(input) as Record<string, unknown>;
    case 'n3_assets_held_by_address':
      return await handleN3AssetsHeldByAddress(input) as Record<string, unknown>;
    case 'n3_contract_by_name':
      return await handleN3ContractByName(input) as Record<string, unknown>;
    case 'query_indexer':
      return await handleQueryIndexer(input) as Record<string, unknown>;
    case 'n3_list_blocks':
      return await handleN3ListBlocks(input) as Record<string, unknown>;
    case 'n3_list_transactions':
      return await handleN3ListTransactions(input) as Record<string, unknown>;
    case 'n3_get_transaction':
      return await handleN3GetTransactionIndexer(input) as Record<string, unknown>;
    case 'n3_get_block':
      return await handleN3GetBlockIndexer(input) as Record<string, unknown>;
    case 'n3_list_nep17_transfers_by_contract':
      return await handleN3ListNep17TransfersByContract(input) as Record<string, unknown>;
    case 'n3_list_assets':
      return await handleN3ListAssets(input) as Record<string, unknown>;
    case 'n3_analyze_stablecoins':
      return await handleN3AnalyzeStablecoins(input) as Record<string, unknown>;
    case 'query_indexer_find':
      return await handleQueryIndexerFind(input) as Record<string, unknown>;
    case 'x_search':
      return await handleXSearch(input) as Record<string, unknown>;
    case 'x_get_address':
      return await handleXGetAddress(input) as Record<string, unknown>;
    case 'x_list_transactions_by_address':
      return await handleXListTransactionsByAddress(input) as Record<string, unknown>;
    case 'x_list_token_transfers':
      return await handleXListTokenTransfers(input) as Record<string, unknown>;
    case 'x_token_info':
      return await handleXTokenInfo(input) as Record<string, unknown>;
    case 'x_token_holders':
      return await handleXTokenHolders(input) as Record<string, unknown>;
    case 'x_analyze_stablecoins':
      return await handleXAnalyzeStablecoins(input) as Record<string, unknown>;
    case 'x_block':
      return await handleXBlock(input) as Record<string, unknown>;
    case 'x_transaction':
      return await handleXTransaction(input) as Record<string, unknown>;
    case 'x_query':
      return await handleXQuery(input) as Record<string, unknown>;
    case 'x_graphql':
      return await handleXGraphql(input) as Record<string, unknown>;
    default:
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Tool ${name} not found.`);
  }
}

export async function callTool(name: string, input: Record<string, unknown>, neoServices: Map<NeoNetwork, NeoService>, contractServices: Map<NeoNetwork, ContractService>, walletService?: WalletService, publicReads?: object): Promise<Record<string, unknown>> {
  chargeClientRateLimit(neoServices);
  if (name === 'create_wallet' || name === 'import_wallet') {
    return handleError(new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `${name} is not available through MCP. Provision signing wallets outside the model-facing channel.`
    ));
  }

  const legacyWriteRequested = name === 'transfer_assets'
    || name === 'invoke_contract_write'
    || name === 'claim_gas'
    || name === 'deploy_contract';
  const secretBearingInvocation = name === 'invoke_contract' && [
    'fromWIF',
    'wif',
    'privateKey',
    'password',
    'confirm',
  ].some((field) => Object.prototype.hasOwnProperty.call(input, field));
  if (legacyWriteRequested || secretBearingInvocation) {
    return handleError(new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      'State-changing calls must use the registered idempotent write tools with a server-held signer and elicited approval.'
    ));
  }

  switch (name) {
    case 'get_network_mode':
      return await handleGetNetworkMode();
    case 'get_wallet':
      return await handleGetWallet(input, walletService) as Record<string, unknown>;
  }

  if (!input || typeof input !== 'object') {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid input parameters. Expected an object.');
  }

  if (NEO_DATA_TOOLS.has(name)) {
    try {
      return await dispatchNeoDataTool(name, input);
    } catch (error) {
      return handleError(error);
    }
  }

  if (ECOSYSTEM_META_TOOLS.has(name)) {
    try {
      return await dispatchEcosystemMetaTool(name, input);
    } catch (error) {
      return handleError(error);
    }
  }

  if (NEOX_ANALYSIS_TOOLS.has(name)) {
    try {
      return createSuccessResponse(await dispatchNeoxAnalysisTool(name, input));
    } catch (error) {
      return handleError(error);
    }
  }

  if (NEOX_FURA_TOOLS.has(name)) {
    return await dispatchNeoxFuraTool(name, input);
  }

  if (ACCOUNT_WATCH_TOOLS.has(name)) {
    try {
      return createSuccessResponse(await dispatchAccountWatchTool(name, input));
    } catch (error) {
      return handleError(error);
    }
  }

  if (APP_INTENT_TOOLS.has(name)) {
    try {
      return createSuccessResponse(await dispatchAppIntentTool(name, input));
    } catch (error) {
      return handleError(error);
    }
  }

  // Analytical indexer (neo3fura) and Neo X (Blockscout) reads go straight to
  // their HTTP clients and never touch the NeoService/ContractService RPC layer.
  if (N3_INDEXER_TOOLS.has(name) || NEOX_TOOLS.has(name)) {
    return await dispatchAnalyticalTool(name, input);
  }

  // Neo X (EVM) simulate/construct tools use the read-only, allowlisted EVM RPC
  // client and never touch the N3 RPC layer. They return UNSIGNED proposals and
  // never sign or broadcast.
  if (NEOX_PROPOSAL_TOOLS.has(name)) {
    try {
      return await dispatchNeoxProposalTool(name, input);
    } catch (error) {
      return handleError(error);
    }
  }

  // Neo X node reads go to the allowlisted EVM JSON-RPC client. They must be
  // dispatched before the N3 network resolution below, which would otherwise
  // reject them for asking after a Neo N3 service they never use.
  if (NEOX_NODE_TOOLS.has(name)) {
    try {
      return await dispatchNeoxNodeTool(name, input, undefined, publicReads ?? neoServices) as Record<string, unknown>;
    } catch (error) {
      return handleError(error);
    }
  }

  let neoService: NeoService | undefined;
  let contractService: ContractService | undefined;
  let requestedNetwork: NeoNetwork | undefined;
  try {
    requestedNetwork = typeof input.network === 'string' && input.network.trim().length > 0
      ? validateNetwork(input.network as string)
      : undefined;

    if (requestedNetwork) {
      neoService = neoServices.get(requestedNetwork);
      contractService = contractServices.get(requestedNetwork);
    } else if (neoServices.size === 1 && contractServices.size === 1) {
      neoService = neoServices.values().next().value;
      contractService = contractServices.values().next().value;
    } else {
      neoService = neoServices.get(NeoNetwork.MAINNET) || neoServices.get(NeoNetwork.TESTNET);
      contractService = contractServices.get(NeoNetwork.MAINNET) || contractServices.get(NeoNetwork.TESTNET);
    }

    if (!neoService || !contractService) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Requested network is not enabled or service unavailable.');
    }
  } catch (error) {
    return handleError(error);
  }

  const network = requestedNetwork ?? (neoServices.has(NeoNetwork.MAINNET) ? NeoNetwork.MAINNET : NeoNetwork.TESTNET);

  // Account activity is aggregated from the NeoService RPC reads above. It is read-only and
  // never reaches the N3 indexer host.
  if (ACCOUNT_ACTIVITY_TOOLS.has(name)) {
    try {
      const result = await summarizeAccountActivity(
        { ...input, network }, accountContext(neoService, network, publicReads),
      );
      checkExplorerCancellation();
      return createSuccessResponse(result);
    } catch (error) {
      return handleError(error);
    }
  }

  // Neo N3 simulate/construct tools reuse the read-only NeoService RPC path
  // (invokefunction test mode) and return UNSIGNED proposals — no signing, no
  // sendrawtransaction.
  if (N3_PROPOSAL_TOOLS.has(name)) {
    try {
      return await dispatchN3ProposalTool(name, input, neoService);
    } catch (error) {
      return handleError(error);
    }
  }

  if (ECOSYSTEM_N3_TOOLS.has(name)) {
    try {
      return await dispatchEcosystemN3Tool(name, input, neoService);
    } catch (error) {
      return handleError(error);
    }
  }

  // Recipient resolution is a read of NNS state that decides where value may
  // later be sent. It shares the Neo N3 service path and refuses rather than
  // defaulting; the error envelope is the refusal.
  if (RECIPIENT_RESOLUTION_TOOLS.has(name)) {
    try {
      return await dispatchRecipientResolutionTool(name, input, neoService);
    } catch (error) {
      return handleError(error);
    }
  }

  try {
    switch (name) {
      case 'get_blockchain_info':
        return await handleGetBlockchainInfo(neoService, publicReads) as Record<string, unknown>;
      case 'get_block_count':
        return await handleGetBlockCount(neoService, publicReads) as Record<string, unknown>;
      case 'get_block':
        return await handleGetBlock(input, neoService, network, publicReads) as Record<string, unknown>;
      case 'get_transaction':
        return await handleGetTransaction(input, neoService, network, publicReads) as Record<string, unknown>;
      case 'get_application_log':
        return await handleGetApplicationLog(input, neoService, network, publicReads) as Record<string, unknown>;
      case 'n3_node_get_transaction_status':
        return await handleN3TransactionStatus(input, neoService, publicReads) as Record<string, unknown>;
      case 'wait_for_transaction':
        return await handleWaitForTransaction(input, neoService) as Record<string, unknown>;
      case 'get_nep11_balances':
      case 'get_balance':
        return await handleGetBalance(name, input, neoService, network, publicReads) as Record<string, unknown>;
      case 'get_unclaimed_gas':
        return await handleGetUnclaimedGas(input, neoService, network, publicReads) as Record<string, unknown>;
      case 'get_nep17_transfers':
        return await handleGetTransfers(input, neoService, network, publicReads, 'nep17') as Record<string, unknown>;
      case 'get_nep11_transfers':
        return await handleGetTransfers(input, neoService, network, publicReads, 'nep11') as Record<string, unknown>;
      case 'invoke_contract':
        return await handleInvokeReadContract(input, neoService, contractService) as Record<string, unknown>;
      case 'estimate_transfer_fees':
        return await handleEstimateTransferFees(input, neoService) as Record<string, unknown>;
      case 'estimate_invoke_fees':
        return await handleEstimateInvokeFees(input, neoService, contractService) as Record<string, unknown>;
      case 'list_famous_contracts':
        return await handleListFamousContracts(input, contractService) as Record<string, unknown>;
      case 'get_contract_info':
      case 'get_contract_status': {
        if (contractService.getNetwork && contractService.getNetwork() !== network) {
          throw new ValidationError('Contract service does not match the requested network');
        }
        const reference = resolveContractReference(input);
        // Preserve the one-argument service API for standalone dispatchers.
        const args: [string, object?] = publicReads ? [reference, publicReads] : [reference];
        if (name === 'get_contract_info') return await contractService.getContractInfo(...args);
        return createSuccessResponse(await contractService.getContractStatus(...args)) as Record<string, unknown>;
      }
      default:
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Tool ${name} not found or requires network parameter.`);
    }
  } catch (error) {
    return handleError(error);
  }
}
