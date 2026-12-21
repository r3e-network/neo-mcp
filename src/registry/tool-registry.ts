/**
 * Unified, chain-parameterized MCP tool registry.
 *
 * The public surface exposes ONE tool per capability. Every capability both
 * chains implement carries a required `chain: 'n3' | 'neox'` discriminator; the
 * registry maps the (public tool, chain) pair onto the internal handler name
 * that `callTool` / `dispatchNeoxNodeTool` already dispatch, rewriting arguments
 * where the two backends disagree on shape:
 *
 *   - Neo X explorer + construct handlers take `network: 'neox-mainnet' |
 *     'neox-testnet'`, while Neo X *node* handlers take the public
 *     `'mainnet' | 'testnet'`. Callers only ever say `mainnet`/`testnet`.
 *   - Blockscout list endpoints are cursor-paginated, so `limit`/`skip` are
 *     dropped on Neo X explorer routes and kept on the curated Neo N3 ones.
 *   - `query_indexer` selects a REST endpoint with `method`; `x_query` uses
 *     `endpoint`. Neither (nor `query_indexer_find` / `x_graphql`) takes a
 *     `network` field for explicit network-scoped reads.
 *
 * Non-custodial invariant: no route in this table can reach a key-custody tool
 * (`create_wallet` / `import_wallet`) or a server-signed write tool
 * (`transfer_assets` / `invoke_contract_write` / `claim_gas` /
 * `deploy_contract`). Construct tools return UNSIGNED proposals only.
 */

import { z } from 'zod';
import { RANK_CURSOR } from '../indexer/ranked-page';
import { ValidationError } from '../utils/errors';

export type Chain = 'n3' | 'neox';

export const CHAINS: readonly Chain[] = ['n3', 'neox'] as const;

/** A resolved dispatch target for one (public tool, chain) pair. */
export interface ToolRoute {
  /** Public tool name the caller asked for. */
  publicName: string;
  /** Internal handler name understood by callTool / dispatchNeoxNodeTool. */
  internalName: string;
  /** Resolved chain, or undefined for chain-less meta tools. */
  chain?: Chain;
  /** Arguments to hand the internal handler (fresh object, `chain` stripped). */
  args: Record<string, unknown>;
  /** Whether Neo N3 services must be initialized before dispatch. */
  requiresServices: boolean;
  /** Whether the wallet service must be passed to callTool. */
  requiresWallet: boolean;
}

type ArgMapper = (args: Record<string, unknown>) => Record<string, unknown>;

interface RouteSpec {
  internalName: string;
  requiresServices?: boolean;
  requiresWallet?: boolean;
  mapArgs?: ArgMapper;
}

export interface PublicToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, z.ZodTypeAny>;
  /** False only for bounded external side effects such as double-opt-in email verification. */
  readOnly?: boolean;
  /** Chains this tool supports; empty for chain-less meta tools. */
  chains: readonly Chain[];
  routes: Partial<Record<Chain, RouteSpec>> & { meta?: RouteSpec };
}

// --- shared schema fragments -------------------------------------------------

const chainField = (chains: readonly Chain[]) => ({
  chain: z.enum(chains as unknown as [Chain, ...Chain[]]).describe(
    `Target chain: ${chains.map((c) => `"${c}"`).join(' or ')} (required, no default)`,
  ),
});

const networkField = {
  network: z.enum(['mainnet', 'testnet']).optional().describe(
    'Network for the selected chain: "mainnet" (default) or "testnet"',
  ),
};

const paginationFields = {
  limit: z.number().int().min(1).max(100).optional().describe(
    'Max rows to return (1-100, default 20). Ignored on Neo X, which is cursor-paginated.',
  ),
  skip: z.number().int().nonnegative().optional().describe(
    'Rows to skip (default 0). Ignored on Neo X, which is cursor-paginated.',
  ),
};

// --- argument helpers --------------------------------------------------------

/** Copy only the keys present in `args`, preserving absence (never inject undefined). */
function pick(args: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (key in args && args[key] !== undefined) out[key] = args[key];
  }
  return out;
}

/** Rename `from` to `to` when present. */
function rename(
  args: Record<string, unknown>,
  from: string,
  to: string,
): Record<string, unknown> {
  const out = { ...args };
  if (from in out) {
    if (out[from] !== undefined) out[to] = out[from];
    delete out[from];
  }
  return out;
}

/** Rewrite the public mainnet/testnet network onto the Neo X `neox-*` form. */
function neoxNetwork(args: Record<string, unknown>): Record<string, unknown> {
  const out = { ...args };
  const network = out.network;
  if (network === undefined) {
    delete out.network;
    return out;
  }
  if (network === 'mainnet' || network === 'neox-mainnet') out.network = 'neox-mainnet';
  else if (network === 'testnet' || network === 'neox-testnet') out.network = 'neox-testnet';
  else {
    throw new ValidationError(
      `Invalid network "${String(network)}" for chain "neox": expected "mainnet" or "testnet".`,
    );
  }
  return out;
}

/** Keep the public mainnet/testnet form (Neo X node handlers read it directly). */
function passNetwork(args: Record<string, unknown>): Record<string, unknown> {
  const out = { ...args };
  if (out.network === undefined) delete out.network;
  else if (out.network !== 'mainnet' && out.network !== 'testnet') {
    throw new ValidationError(
      `Invalid network "${String(out.network)}": expected "mainnet" or "testnet".`,
    );
  }
  return out;
}

function dropPagination(args: Record<string, unknown>): Record<string, unknown> {
  const out = { ...args };
  delete out.limit;
  delete out.skip;
  return out;
}

/** n3 curated/node handler args: identity, minus undefined network. */
const n3Args: ArgMapper = (args) => passNetwork(args);

const cursorPageFields = {
  ...paginationFields,
  cursor: z.string().regex(RANK_CURSOR).optional().describe('N3 only. Copy next_cursor exactly and omit skip.'),
};
function cursorPageArgs(key: 'contractHash' | 'address'): ArgMapper {
  return (args) => {
    if (args.skip !== undefined && args.cursor !== undefined) {
      throw new ValidationError('Use either cursor or skip for N3 pages');
    }
    return n3Args(pick(args, [key, 'limit', 'skip', 'cursor', 'network']));
  };
}


/** Neo X explorer route: neox-* network, no cursor-incompatible pagination. */
const xExplorerArgs = (keys: readonly string[]): ArgMapper => (args) =>
  neoxNetwork(dropPagination(pick(args, [...keys, 'network'])));

// --- public tool table -------------------------------------------------------

const SPECS: PublicToolSpec[] = [
  // ---------- meta ----------
  {
    name: 'get_network_mode',
    description:
      'Get the active network mode (mainnet-only, testnet-only, or both) and the list of '
      + 'Neo networks this server will talk to.',
    inputSchema: {},
    chains: [],
    routes: { meta: { internalName: 'get_network_mode' } },
  },
  {
    name: 'list_apps',
    description: 'List published NeoOS MiniApps and MiniGames from the trusted catalogs. Read-only discovery for natural-language app intents.',
    inputSchema: {
      kind: z.enum(['miniapps', 'minigames']).optional().describe('Search only one catalog when the type is known'),
      limit: z.number().int().min(1).max(50).optional().describe('Page size. Start with 8 for discovery. Omit both limit and offset for the complete list.'),
      offset: z.number().int().min(0).max(4000).optional().describe('Continue with nextOffset for the same filters and catalog revisions. Null nextOffset means done.'),
      query: z.string().max(120).optional().describe('Exact IDs, slugs and localized names rank first. Also matches tags, categories and descriptions.'),
      category: z.string().max(80).optional().describe('App category filter'),
      network: z.enum(['neo-n3-mainnet', 'neo-n3-testnet', 'neo-x-mainnet', 'neo-x-testnet']).optional().describe('Only apps supporting this network'),
    },
    chains: [],
    routes: { meta: { internalName: 'list_apps' } },
  },
  {
    name: 'get_app_capabilities',
    description: 'Inspect published actions, input schemas and matching networks per action via capabilityNetworks. Includes optional game orientation and cloud sync declarations. Read-only.',
    inputSchema: {
      appId: z.string().min(1).max(200).describe('Published MiniApp or MiniGame ID'),
      network: z.enum(['neo-n3-mainnet', 'neo-n3-testnet', 'neo-x-mainnet', 'neo-x-testnet']).optional().describe('Include matching capability IDs in networkScope while retaining the full declaration'),
    },
    chains: [],
    routes: { meta: { internalName: 'get_app_capabilities' } },
  },
  {
    name: 'list_skills',
    description: 'List declarative skills published by NeoOS apps and games. Skills only group declared capabilities and never grant authority. Read-only.',
    inputSchema: {
      appId: z.string().max(200).optional().describe('Optional published app or game id'),
      query: z.string().max(120).optional().describe('Search skill name, description, or keywords'),
      network: z.enum(['neo-n3-mainnet', 'neo-n3-testnet', 'neo-x-mainnet', 'neo-x-testnet']).optional().describe('Only skills whose actions all support the chosen network'),
    },
    chains: [],
    routes: { meta: { internalName: 'list_skills' } },
  },
  {
    name: 'draft_app_intent',
    description: 'Prepare a deterministic, unsigned app or game intent draft. Actions must be declared or safely derived by the published release; this never signs, submits, or broadcasts.',
    inputSchema: {
      appId: z.string().min(1).max(200).describe('Published MiniApp id'),
      action: z.string().min(1).max(96).describe('Exact declared capability action id'),
      network: z.enum(['neo-n3-mainnet', 'neo-n3-testnet', 'neo-x-mainnet', 'neo-x-testnet']).optional().describe('User-selected network from capabilityNetworks for this action'),
      params: z.record(z.string(), z.unknown()).optional().describe('Typed capability parameters'),
      walletAddress: z.string().max(128).optional().describe('Connected wallet address; metadata only, never a private key'),
    },
    chains: [],
    routes: { meta: { internalName: 'draft_app_intent' } },
  },
  {
    name: 'get_wallet',
    description:
      'Get sanitized metadata for a locally stored wallet by address. Never returns private '
      + 'keys, WIFs, or mnemonics — this server holds no signing material.',
    inputSchema: { address: z.string().describe('Neo N3 address') },
    chains: [],
    routes: {
      meta: {
        internalName: 'get_wallet',
        requiresWallet: true,
        mapArgs: (args) => pick(args, ['address']),
      },
    },
  },
  {
    name: 'inspect_neo_value',
    description:
      'Deterministically classify a Neo-related value as an N3/Neo X address, script hash, '
      + 'transaction hash, public key, NNS name, NeoFS URI, integer, hex, base64, JSON, or UTF-8.',
    inputSchema: {
      value: z.string().min(1).max(65_536).describe('Value to classify without changing it'),
    },
    chains: [],
    routes: {
      meta: {
        internalName: 'inspect_neo_value',
        mapArgs: (args) => pick(args, ['value']),
      },
    },
  },
  {
    name: 'convert_neo_data',
    description:
      'Convert UTF-8, hex, base64, and NeoVM signed little-endian integers, or convert a '
      + 'checksum-valid Neo N3 address to/from its UInt160 script hash.',
    inputSchema: {
      value: z.string().min(1).max(65_536).describe('Source value'),
      inputFormat: z.enum([
        'auto', 'utf8', 'hex', 'base64', 'integer', 'neo_address', 'script_hash',
      ]).optional().describe('Source encoding or semantic type (default auto)'),
      outputFormat: z.enum([
        'utf8', 'hex', 'base64', 'integer', 'neo_address', 'script_hash',
      ]).describe('Required output encoding or semantic type'),
    },
    chains: [],
    routes: {
      meta: {
        internalName: 'convert_neo_data',
        mapArgs: (args) => pick(args, ['value', 'inputFormat', 'outputFormat']),
      },
    },
  },
  {
    name: 'get_neo_service_info',
    description:
      'Get verified integration metadata and safe operation boundaries for NNS, NeoFS, the '
      + 'Neo N3 Oracle, or the official Neo N3/Neo X bridge.',
    inputSchema: {
      service: z.enum(['nns', 'neofs', 'oracle', 'bridge']).describe('Neo ecosystem service'),
      ...networkField,
    },
    chains: [],
    routes: {
      meta: {
        internalName: 'get_neo_service_info',
        mapArgs: (args) => passNetwork(pick(args, ['service', 'network'])),
      },
    },
  },
  {
    name: 'analyze_stablecoins',
    description:
      'PRIMARY stablecoin-discovery tool for Neo N3 or Neo X. Returns network-pinned token '
      + 'candidates whose indexed name or symbol matches USD, with bounded contract/token '
      + 'metadata and explicit verification boundaries. A name match, verified source, or '
      + 'on-chain supply does not prove fiat backing, redemption, issuer identity, or peg safety.',
    inputSchema: {
      ...chainField(CHAINS),
      ...networkField,
      skip: z.number().int().min(0).max(5_000_000).optional().describe(
        'N3 only. Rows to skip in the NEP-17 USD search. Use coverage.nextSkip for the next page of 12.',
      ),
    },
    chains: CHAINS,
    routes: {
      n3: {
        internalName: 'n3_analyze_stablecoins',
        mapArgs: (args) => n3Args(pick(args, ['network', 'skip'])),
      },
      neox: {
        internalName: 'x_analyze_stablecoins',
        mapArgs: (args) => neoxNetwork(pick(args, ['network'])),
      },
    },
  },

  // ---------- node reads (multi-chain) ----------
  {
    name: 'get_chain_info',
    description:
      'Get the current height and network with Neo N3 validators or the Neo X EVM chain id. '
      + 'N3 prefers the next block validator set. An empty list can mean the node could not provide it. '
      + 'Use get_block_height for height alone.',
    inputSchema: { ...chainField(CHAINS), ...networkField },
    chains: CHAINS,
    routes: {
      n3: {
        internalName: 'get_blockchain_info',
        requiresServices: true,
        mapArgs: (args) => n3Args(pick(args, ['network'])),
      },
      neox: {
        internalName: 'x_node_get_chain_info',
        mapArgs: (args) => passNetwork(pick(args, ['network'])),
      },
    },
  },
  {
    name: 'get_block_height',
    description: 'Get the current block height (and block count) for the selected chain and network.',
    inputSchema: { ...chainField(CHAINS), ...networkField },
    chains: CHAINS,
    routes: {
      n3: {
        internalName: 'get_block_count',
        requiresServices: true,
        mapArgs: (args) => n3Args(pick(args, ['network'])),
      },
      neox: {
        internalName: 'x_node_get_block_height',
        mapArgs: (args) => passNetwork(pick(args, ['network'])),
      },
    },
  },
  {
    name: 'get_block',
    description: 'Get block details by block height/number or block hash.',
    inputSchema: {
      ...chainField(CHAINS),
      hashOrHeight: z.union([z.string(), z.number()]).describe(
        'Block hash (0x + 64 hex) or block height/number',
      ),
      includeTransactions: z.boolean().optional().describe(
        'Neo X only: include full transaction objects in the block',
      ),
      summaryOnly: z.boolean().optional().describe(
        'Neo N3 only: return time, size, primary index, transaction and witness counts without the transaction bodies. Optional state root is compact.',
      ),
      includeStateRoot: z.boolean().optional().describe(
        'Neo N3 only: include the StateService root, StateValidator boundary, and validated status',
      ),
      ...networkField,
    },
    chains: CHAINS,
    routes: {
      n3: {
        internalName: 'get_block',
        requiresServices: true,
        mapArgs: (args) => n3Args(pick(args, ['hashOrHeight', 'includeStateRoot', 'summaryOnly', 'network'])),
      },
      neox: {
        internalName: 'x_node_get_block',
        mapArgs: (args) => {
          if (args.summaryOnly === true) {
            throw new ValidationError('get_block summaryOnly is supported only on Neo N3');
          }
          if (args.includeStateRoot === true) {
            throw new ValidationError('get_block includeStateRoot is supported only on Neo N3');
          }
          return passNetwork(
            rename(pick(args, ['hashOrHeight', 'includeTransactions', 'network']),
              'hashOrHeight', 'blockHashOrHeight'),
          );
        },
      },
    },
  },
  {
    name: 'get_transaction',
    description: 'Get transaction details by transaction hash.',
    inputSchema: {
      ...chainField(CHAINS),
      hash: z.string().describe('Transaction hash (0x + 64 hex)'),
      ...networkField,
    },
    chains: CHAINS,
    routes: {
      n3: {
        internalName: 'get_transaction',
        requiresServices: true,
        mapArgs: (args) => n3Args(rename(pick(args, ['hash', 'network']), 'hash', 'txid')),
      },
      neox: {
        internalName: 'x_node_get_transaction',
        mapArgs: (args) => passNetwork(pick(args, ['hash', 'network'])),
      },
    },
  },
  {
    name: 'get_transaction_status',
    description:
      'Read transaction inclusion (unknown, pending or confirmed) separately from execution. '
      + 'succeeded is true on success, false on revert/fault, null when execution is unknown. '
      + 'Confirmations can be null if the chain tip is unavailable.',
    inputSchema: {
      ...chainField(CHAINS),
      hash: z.string().describe('Transaction hash (0x + 64 hex)'),
      ...networkField,
    },
    chains: CHAINS,
    routes: {
      n3: {
        internalName: 'n3_node_get_transaction_status',
        requiresServices: true,
        mapArgs: (args) => n3Args(pick(args, ['hash', 'network'])),
      },
      neox: {
        internalName: 'x_node_get_transaction_status',
        mapArgs: (args) => passNetwork(pick(args, ['hash', 'network'])),
      },
    },
  },
  {
    name: 'get_balance',
    description:
      'Get balances for an address: NEO, GAS, and NEP-17 tokens on Neo N3, or the native '
      + 'GAS balance on Neo X.',
    inputSchema: {
      ...chainField(CHAINS),
      address: z.string().describe('Neo N3 address (base58) or Neo X 0x address'),
      ...networkField,
    },
    chains: CHAINS,
    routes: {
      n3: {
        internalName: 'get_balance',
        requiresServices: true,
        mapArgs: (args) => n3Args(pick(args, ['address', 'network'])),
      },
      neox: {
        internalName: 'x_node_get_balance',
        mapArgs: (args) => passNetwork(pick(args, ['address', 'network'])),
      },
    },
  },
  {
    name: 'call_contract',
    description:
      'Run a read-only contract call without signing or broadcasting: invokefunction on '
      + 'Neo N3, eth_call on Neo X.',
    inputSchema: {
      ...chainField(CHAINS),
      contract: z.string().optional().describe(
        'Contract reference: script hash, Neo address, or known contract name (Neo N3); '
        + '0x contract address (Neo X)',
      ),
      scriptHash: z.string().optional().describe('Neo N3: contract script hash (0x + 40 hex)'),
      operation: z.string().max(128).optional().describe('Neo N3: contract method name'),
      args: z.array(z.unknown()).max(64).optional().describe('Method arguments (at most 64)'),
      data: z.string().max(262146).optional().describe('Neo X: pre-encoded 0x-hex calldata'),
      functionSignature: z.string().max(1024).optional().describe(
        'Neo X: canonical signature to ABI-encode, e.g. "balanceOf(address)"',
      ),
      from: z.string().optional().describe('Neo X: caller 0x address'),
      ...networkField,
    },
    chains: CHAINS,
    routes: {
      n3: {
        internalName: 'invoke_contract',
        requiresServices: true,
        mapArgs: (args) => n3Args(
          pick(args, ['contract', 'scriptHash', 'operation', 'args', 'network']),
        ),
      },
      neox: {
        internalName: 'x_node_call_contract',
        mapArgs: (args) => passNetwork(
          pick(args, ['contract', 'data', 'functionSignature', 'args', 'from', 'network']),
        ),
      },
    },
  },
  {
    name: 'get_contract_info',
    description:
      'Get contract metadata: manifest, ABI operations, and known-name resolution on Neo N3, '
      + 'or verified source/compiler metadata from the Neo X explorer. Neo X explorer metadata '
      + 'is mainnet only; Neo N3 supports both networks.',
    inputSchema: {
      ...chainField(CHAINS),
      contract: z.string().optional().describe(
        'Neo N3: known contract name, script hash, or Neo address',
      ),
      address: z.string().optional().describe('Neo X: 0x contract address (40 hex chars)'),
      ...networkField,
    },
    chains: CHAINS,
    routes: {
      n3: {
        internalName: 'get_contract_info',
        requiresServices: true,
        mapArgs: (args) => n3Args(pick(args, ['contract', 'network'])),
      },
      neox: {
        internalName: 'x_query',
        mapArgs: (args) => {
          if (args.network === 'testnet') {
            throw new ValidationError(
              'get_contract_info on chain "neox" is mainnet only; testnet explorer metadata is unavailable.',
            );
          }
          const address = args.address ?? args.contract;
          if (typeof address !== 'string' || !address.trim()) {
            throw new ValidationError(
              'get_contract_info on chain "neox" requires a 0x contract address.',
            );
          }
          return { endpoint: 'get_smart_contract', params: { address: address.trim() } };
        },
      },
    },
  },

  // ---------- node reads (Neo N3 only) ----------
  {
    name: 'get_application_log',
    description:
      'Neo N3: get the application log (executions, notifications, and consumed GAS) for a '
      + 'transaction hash.',
    inputSchema: {
      hash: z.string().describe('Transaction hash (0x + 64 hex)'),
      summaryOnly: z.boolean().optional().describe(
        'Return each execution’s trigger, VM state, consumed GAS, exception and notification count without stack or notification bodies. The node still supplies a full log.',
      ),
      ...networkField,
    },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'get_application_log',
        requiresServices: true,
        mapArgs: (args) => n3Args(rename(pick(args, ['hash', 'network', 'summaryOnly']), 'hash', 'txid')),
      },
    },
  },
  {
    name: 'wait_for_transaction',
    description:
      'Neo N3: poll until a transaction is confirmed on-chain (or the timeout elapses), '
      + 'optionally returning its application log.',
    inputSchema: {
      hash: z.string().describe('Transaction hash (0x + 64 hex)'),
      timeoutMs: z.number().int().positive().optional().describe('Timeout in milliseconds'),
      pollIntervalMs: z.number().int().positive().optional().describe('Poll interval in milliseconds'),
      includeApplicationLog: z.boolean().optional().describe(
        'Include the application log once the transaction confirms',
      ),
      ...networkField,
    },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'wait_for_transaction',
        requiresServices: true,
        mapArgs: (args) => n3Args(rename(
          pick(args, ['hash', 'timeoutMs', 'pollIntervalMs', 'includeApplicationLog', 'network']),
          'hash', 'txid',
        )),
      },
    },
  },
  {
    name: 'get_unclaimed_gas',
    description: 'Neo N3: get the amount of GAS currently claimable by an address.',
    inputSchema: { address: z.string().describe('Neo N3 address'), ...networkField },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'get_unclaimed_gas',
        requiresServices: true,
        mapArgs: (args) => n3Args(pick(args, ['address', 'network'])),
      },
    },
  },
  {
    name: 'decode_neo_script',
    description:
      'Neo N3: tokenize a NeoVM script into opcodes, operands, offsets, syscall names, '
      + 'instruction categories, and concise deterministic explanations.',
    inputSchema: {
      script: z.string().min(1).max(131_072).describe('NeoVM script as hex or canonical base64'),
      inputFormat: z.enum(['auto', 'hex', 'base64']).optional().describe(
        'Script encoding (default auto)',
      ),
    },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'decode_neo_script',
        mapArgs: (args) => pick(args, ['script', 'inputFormat']),
      },
    },
  },
  {
    name: 'query_nns',
    description:
      'Neo N3: query a .neo name against the network-correct NameService contract, including '
      + 'availability, price, owner, properties, expiration, and one DNS-style record.',
    inputSchema: {
      domain: z.string().min(3).max(255).describe('Fully-qualified .neo domain'),
      recordType: z.enum(['A', 'CNAME', 'TXT', 'AAAA']).optional().describe(
        'Record to resolve (default TXT, which commonly stores an N3 address)',
      ),
      ...networkField,
    },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'query_nns',
        requiresServices: true,
        mapArgs: (args) => n3Args(pick(args, ['domain', 'recordType', 'network'])),
      },
    },
  },
  {
    name: 'resolve_recipient',
    description:
      'Neo N3: resolve a transfer recipient deterministically. A typed Neo N3 address is '
      + 'returned unchanged; a .neo name is resolved from its NNS TXT record together with the '
      + 'owner and registration expiry. Fails closed: an unregistered name, a record that is not '
      + 'a Neo N3 address, or any chain read that does not halt is refused and never defaulted. '
      + 'Use this before build_transfer when the user named a recipient.',
    inputSchema: {
      recipient: z.string().min(1).max(255).describe(
        'Recipient: a Neo N3 base58 address, or a .neo name to resolve',
      ),
      network: z.enum(['mainnet', 'testnet']).describe(
        'N3 network the recipient lives on (required; there is no default for money)',
      ),
    },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'resolve_recipient',
        requiresServices: true,
        mapArgs: (args) => n3Args(pick(args, ['recipient', 'network'])),
      },
    },
  },
  {
    name: 'query_neofs',
    description:
      'NeoFS: query network information, fixed-gateway container metadata, an N3 account '
      + 'storage balance, or generate canonical NeoFS object links. Requires an explicit N3 '
      + 'network context; the context does not switch the global NeoFS gateway. Read-only and bounded.',
    inputSchema: {
      network: z.enum(['mainnet', 'testnet']).describe(
        'N3 network context for this request (required; NeoFS gateway remains global)',
      ),
      operation: z.enum([
        'network_info', 'container', 'account_balance', 'object_link',
      ]).describe('NeoFS read operation'),
      containerId: z.string().optional().describe('NeoFS container id'),
      objectId: z.string().optional().describe('NeoFS object id'),
      address: z.string().optional().describe('Neo N3 account for accounting balance'),
    },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'query_neofs',
        mapArgs: (args) => pick(args, ['network', 'operation', 'containerId', 'objectId', 'address']),
      },
    },
  },
  {
    name: 'get_oracle_info',
    description:
      'Neo N3: read the native Oracle contract response price and explain the asynchronous '
      + 'contract-callback request boundary for the selected network.',
    inputSchema: { ...networkField },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'get_oracle_info',
        requiresServices: true,
        mapArgs: (args) => n3Args(pick(args, ['network'])),
      },
    },
  },
  {
    name: 'get_nep17_transfers',
    description: 'Neo N3: get NEP-17 token transfer history for an address, from live RPC.',
    inputSchema: {
      address: z.string().describe('Neo N3 address'),
      fromTimestampMs: z.number().int().nonnegative().optional().describe(
        'Optional start timestamp in Unix epoch milliseconds',
      ),
      toTimestampMs: z.number().int().nonnegative().optional().describe(
        'Optional end timestamp in Unix epoch milliseconds',
      ),
      ...networkField,
    },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'get_nep17_transfers',
        requiresServices: true,
        mapArgs: (args) => n3Args(
          pick(args, ['address', 'fromTimestampMs', 'toTimestampMs', 'network']),
        ),
      },
    },
  },
  {
    name: 'get_nep11_balances',
    description: 'Neo N3: get NEP-11 (NFT) balances for an address, from live RPC.',
    inputSchema: { address: z.string().describe('Neo N3 address'), ...networkField },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'get_nep11_balances',
        requiresServices: true,
        mapArgs: (args) => n3Args(pick(args, ['address', 'network'])),
      },
    },
  },
  {
    name: 'get_nep11_transfers',
    description: 'Neo N3: get NEP-11 (NFT) transfer history for an address, from live RPC.',
    inputSchema: {
      address: z.string().describe('Neo N3 address'),
      fromTimestampMs: z.number().int().nonnegative().optional().describe(
        'Optional start timestamp in Unix epoch milliseconds',
      ),
      toTimestampMs: z.number().int().nonnegative().optional().describe(
        'Optional end timestamp in Unix epoch milliseconds',
      ),
      ...networkField,
    },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'get_nep11_transfers',
        requiresServices: true,
        mapArgs: (args) => n3Args(
          pick(args, ['address', 'fromTimestampMs', 'toTimestampMs', 'network']),
        ),
      },
    },
  },
  {
    name: 'summarize_account_activity',
    description:
      'Neo N3: summarize what an address did in a time window. The server computes inflow and '
      + 'outflow per asset, transfer counts, ranked counterparties, claimable GAS, the block the '
      + 'data runs through and truncation flags. Amounts are base units summed exactly here; a '
      + 'display value is only given where the asset decimals are known to this server, so no '
      + 'total is left for the model to work out.',
    inputSchema: {
      address: z.string().describe('Neo N3 address'),
      fromTimestampMs: z.number().int().nonnegative().optional().describe(
        'Optional start timestamp in Unix epoch milliseconds (inclusive)',
      ),
      toTimestampMs: z.number().int().nonnegative().optional().describe(
        'Optional end timestamp in Unix epoch milliseconds (inclusive)',
      ),
      topCounterparties: z.number().int().min(1).max(25).optional().describe(
        'How many counterparties to rank (1-25, default 5)',
      ),
      ...networkField,
    },
    chains: ['n3'],
    readOnly: true,
    routes: {
      n3: {
        internalName: 'summarize_account_activity',
        requiresServices: true,
        mapArgs: (args) => n3Args(
          pick(args, ['address', 'fromTimestampMs', 'toTimestampMs', 'topCounterparties', 'network']),
        ),
      },
    },
  },
  {
    name: 'get_contract_status',
    description:
      'Neo N3: check whether a contract is deployed and inspect its current on-chain status '
      + 'by known name, script hash, or Neo address.',
    inputSchema: {
      contract: z.string().optional().describe(
        'Contract reference: known name, script hash, or Neo address',
      ),
      contractName: z.string().optional().describe('Supported contract name'),
      ...networkField,
    },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'get_contract_status',
        requiresServices: true,
        mapArgs: (args) => n3Args(pick(args, ['contract', 'contractName', 'network'])),
      },
    },
  },
  {
    name: 'list_famous_contracts',
    description: 'Neo N3: list the well-known contracts this server can resolve by name.',
    inputSchema: { ...networkField },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'list_famous_contracts',
        requiresServices: true,
        mapArgs: (args) => n3Args(pick(args, ['network'])),
      },
    },
  },
  {
    name: 'estimate_transfer_fees',
    description: 'Neo N3: estimate the network and system fees for a NEP-17 transfer.',
    inputSchema: {
      from: z.string().describe('Sender Neo N3 address'),
      to: z.string().describe('Recipient Neo N3 address'),
      asset: z.string().describe('"NEO", "GAS", or a NEP-17 contract script hash'),
      amount: z.string().describe('Human-readable decimal amount (e.g. "1.5")'),
      ...networkField,
    },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'estimate_transfer_fees',
        requiresServices: true,
        mapArgs: (args) => n3Args(rename(
          rename(pick(args, ['from', 'to', 'asset', 'amount', 'network']), 'from', 'fromAddress'),
          'to', 'toAddress',
        )),
      },
    },
  },
  {
    name: 'estimate_invoke_fees',
    description: 'Neo N3: estimate the network and system fees for a contract invocation.',
    inputSchema: {
      from: z.string().describe('Signer Neo N3 address'),
      contract: z.string().optional().describe(
        'Contract reference: known name, script hash, or Neo address',
      ),
      scriptHash: z.string().optional().describe('Contract script hash (0x + 40 hex)'),
      operation: z.string().describe('Contract method name'),
      args: z.array(z.unknown()).optional().describe('Method arguments'),
      ...networkField,
    },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'estimate_invoke_fees',
        requiresServices: true,
        mapArgs: (args) => n3Args(rename(
          pick(args, ['from', 'contract', 'scriptHash', 'operation', 'args', 'network']),
          'from', 'signerAddress',
        )),
      },
    },
  },

  // ---------- construct / simulate (unsigned only) ----------
  {
    name: 'simulate_call',
    description:
      'SIMULATE a contract call read-only and return the preview (Neo N3 test-invoke state, '
      + 'gasConsumed, stack; Neo X eth_call result plus gas estimate). Never signs or broadcasts.',
    inputSchema: {
      ...chainField(CHAINS),
      scriptHash: z.string().optional().describe('Neo N3: contract script hash (0x + 40 hex)'),
      operation: z.string().optional().describe('Neo N3: contract method name to simulate'),
      args: z.array(z.unknown()).optional().describe('Method arguments'),
      signers: z.array(z.object({
        account: z.string().describe('Neo N3 address or 0x script hash'),
        scopes: z.string().optional().describe('Witness scope (default CalledByEntry)'),
      })).optional().describe('Neo N3: optional witness signers for CheckWitness-gated methods'),
      to: z.string().optional().describe('Neo X: target contract/account 0x address'),
      data: z.string().max(262146).optional().describe('Neo X: 0x-hex calldata'),
      from: z.string().optional().describe('Neo X: caller 0x address'),
      value: z.string().optional().describe('Neo X: wei value as a decimal string'),
      ...networkField,
    },
    chains: CHAINS,
    routes: {
      n3: {
        internalName: 'n3_test_invoke',
        requiresServices: true,
        mapArgs: (args) => n3Args(
          pick(args, ['scriptHash', 'operation', 'args', 'signers', 'network']),
        ),
      },
      neox: {
        internalName: 'x_simulate_call',
        mapArgs: (args) => neoxNetwork(pick(args, ['to', 'data', 'from', 'value', 'network'])),
      },
    },
  },
  {
    name: 'build_transfer',
    description:
      'CONSTRUCT an UNSIGNED transfer proposal: a NeoLine dapi invoke payload on Neo N3, or an '
      + 'unsigned EVM value transfer on Neo X. It runs the exact read-only simulation first and '
      + 'returns a proposal only when that simulation succeeds. The user signs it in their own wallet.',
    inputSchema: {
      ...chainField(CHAINS),
      from: z.string().describe('Sender address (Neo N3 base58, or Neo X 0x)'),
      to: z.string().describe('Recipient address (Neo N3 base58, or Neo X 0x)'),
      asset: z.string().optional().describe(
        'Neo N3: "NEO", "GAS", or a NEP-17 contract script hash',
      ),
      amount: z.string().optional().describe('Neo N3: human-readable decimal amount (e.g. "1.5")'),
      decimals: z.number().int().min(0).max(255).optional().describe('Neo N3: token decimals'),
      amountWei: z.string().max(78).optional().describe('Neo X: amount in wei as a decimal string'),
      ...networkField,
    },
    chains: CHAINS,
    routes: {
      n3: {
        internalName: 'n3_build_transfer',
        requiresServices: true,
        mapArgs: (args) => n3Args(
          pick(args, ['from', 'to', 'asset', 'amount', 'decimals', 'network']),
        ),
      },
      neox: {
        internalName: 'x_build_transfer',
        mapArgs: (args) => neoxNetwork(pick(args, ['from', 'to', 'amountWei', 'network'])),
      },
    },
  },
  {
    name: 'build_contract_call',
    description:
      'CONSTRUCT an UNSIGNED contract-invocation proposal: a NeoLine dapi invoke payload on '
      + 'Neo N3, or an unsigned EVM transaction on Neo X. It runs the exact read-only simulation '
      + 'first and returns a proposal only when that simulation succeeds. The user signs it in their own wallet.',
    inputSchema: {
      ...chainField(CHAINS),
      from: z.string().describe('Signer address (Neo N3 base58, or Neo X 0x)'),
      scriptHash: z.string().optional().describe('Neo N3: contract script hash (0x + 40 hex)'),
      operation: z.string().max(128).optional().describe('Neo N3: contract method name'),
      args: z.array(z.unknown()).max(64).optional().describe('Method arguments (at most 64)'),
      signers: z.array(z.object({
        account: z.string().describe('Neo N3 address or 0x script hash'),
        scopes: z.string().optional().describe('Witness scope (default CalledByEntry)'),
      })).optional().describe('Neo N3: optional explicit witness signers'),
      to: z.string().optional().describe('Neo X: target contract 0x address'),
      data: z.string().max(262146).optional().describe('Neo X: pre-encoded 0x-hex calldata'),
      functionSignature: z.string().max(1024).optional().describe(
        'Neo X: canonical signature to ABI-encode, e.g. "transfer(address,uint256)"',
      ),
      valueWei: z.string().max(78).optional().describe('Neo X: wei value to attach as a decimal string'),
      ...networkField,
    },
    chains: CHAINS,
    routes: {
      n3: {
        internalName: 'n3_build_invoke',
        requiresServices: true,
        mapArgs: (args) => n3Args(
          pick(args, ['from', 'scriptHash', 'operation', 'args', 'signers', 'network']),
        ),
      },
      neox: {
        internalName: 'x_build_contract_call',
        mapArgs: (args) => neoxNetwork(
          pick(args, ['from', 'to', 'data', 'functionSignature', 'args', 'valueWei', 'network']),
        ),
      },
    },
  },
  {
    name: 'build_vote',
    description:
      'Neo N3: construct and simulate an UNSIGNED NEO governance vote or unvote proposal for '
      + 'the connected wallet. The proposal is returned only when vote() returns true.',
    inputSchema: {
      from: z.string().describe('Connected Neo N3 voter address'),
      candidate: z.string().optional().describe(
        'Compressed candidate public key (02/03 + 64 hex); omit to remove the current vote',
      ),
      ...networkField,
    },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'n3_build_vote',
        requiresServices: true,
        mapArgs: (args) => n3Args(pick(args, ['from', 'candidate', 'network'])),
      },
    },
  },
  {
    name: 'build_nns_operation',
    description:
      'Neo N3: construct and simulate an UNSIGNED NNS register, renew, record update/delete, '
      + 'or domain transfer proposal against the network-correct NameService contract.',
    inputSchema: {
      from: z.string().describe('Connected Neo N3 signer address'),
      action: z.enum([
        'register', 'renew', 'set_record', 'delete_record', 'transfer',
      ]).describe('NNS state-changing operation'),
      domain: z.string().min(3).max(255).describe('Fully-qualified .neo domain'),
      years: z.number().int().min(1).max(10).optional().describe('Renewal years (default 1)'),
      recordType: z.enum(['A', 'CNAME', 'TXT', 'AAAA']).optional().describe(
        'Required for set_record/delete_record',
      ),
      data: z.string().max(1024).optional().describe('Required record value for set_record'),
      to: z.string().optional().describe('Recipient Neo N3 address for transfer'),
      ...networkField,
    },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'n3_build_nns_operation',
        requiresServices: true,
        mapArgs: (args) => n3Args(
          pick(args, [
            'from', 'action', 'domain', 'years', 'recordType', 'data', 'to', 'network',
          ]),
        ),
      },
    },
  },

  // ---------- explorer / indexer reads ----------
  {
    name: 'explorer_get_address',
    description:
      'N3 indexed address activity: distinct sender or signer transactions (is_capped means more than 10000), '
      + 'first and last such blocks, and NEP-17/11 transfer presence. Use get_balance for live balances. '
      + 'Neo X returns its native explorer address record.',
    inputSchema: {
      ...chainField(CHAINS),
      address: z.string().describe('Neo N3 address/script hash, or Neo X 0x address'),
      ...networkField,
    },
    chains: CHAINS,
    routes: {
      n3: {
        internalName: 'n3_get_address',
        mapArgs: (args) => n3Args(pick(args, ['address', 'network'])),
      },
      neox: { internalName: 'x_get_address', mapArgs: xExplorerArgs(['address']) },
    },
  },
  {
    name: 'analyze_neox_transaction',
    description:
      'PRIMARY Neo X transaction-intelligence tool. Aggregates the indexed transaction, '
      + 'event logs, internal calls, token transfers, and state changes in one bounded read. '
      + 'Report unavailable sections and pagination boundaries; indexed traces are evidence, '
      + 'not proof of intent or identity.',
    inputSchema: {
      hash: z.string().describe('Neo X transaction hash (0x + 64 hex characters)'),
      ...networkField,
    },
    chains: ['neox'],
    routes: {
      neox: {
        internalName: 'x_analyze_transaction',
        mapArgs: (args) => neoxNetwork(pick(args, ['hash', 'network'])),
      },
    },
  },
  {
    name: 'analyze_neox_block',
    description:
      'PRIMARY Neo X block-intelligence tool. Returns indexed block facts and a bounded newest '
      + 'page of included transactions with explicit pagination and availability boundaries. '
      + 'Do not infer activity outside the returned page.',
    inputSchema: {
      blockNumberOrHash: z.union([z.string(), z.number().int().nonnegative()]).describe(
        'Neo X block height or 0x block hash',
      ),
      ...networkField,
    },
    chains: ['neox'],
    routes: {
      neox: {
        internalName: 'x_analyze_block',
        mapArgs: (args) => neoxNetwork(pick(args, ['blockNumberOrHash', 'network'])),
      },
    },
  },
  {
    name: 'analyze_neox_address',
    description:
      'PRIMARY Neo X account-intelligence tool. Aggregates the indexed account summary, counters, '
      + 'recent transactions, token transfers, internal calls, and current token balances in one '
      + 'bounded read. Observed activity and public tags never prove a real-world owner.',
    inputSchema: {
      address: z.string().describe('Neo X account or contract address (0x + 40 hex characters)'),
      ...networkField,
    },
    chains: ['neox'],
    routes: {
      neox: {
        internalName: 'x_analyze_address',
        mapArgs: (args) => neoxNetwork(pick(args, ['address', 'network'])),
      },
    },
  },
  {
    name: 'analyze_neox_contract',
    description:
      'PRIMARY Neo X contract-intelligence tool. Aggregates account/proxy metadata, verified '
      + 'source and ABI when available, counters, recent transactions, token transfers, and logs. '
      + 'Known official Neo X system addresses include curated identity evidence. Source verification '
      + 'is not a security audit, and missing optional evidence stays explicit.',
    inputSchema: {
      address: z.string().describe('Neo X contract address (0x + 40 hex characters)'),
      ...networkField,
    },
    chains: ['neox'],
    routes: {
      neox: {
        internalName: 'x_analyze_contract',
        mapArgs: (args) => neoxNetwork(pick(args, ['address', 'network'])),
      },
    },
  },
  {
    name: 'analyze_neox_token',
    description:
      'PRIMARY Neo X token-intelligence tool. Aggregates token metadata, counters, a bounded '
      + 'holder sample, recent transfers, and NFT instances when available. Preserve exact raw '
      + 'values and pagination boundaries; a holder page is not an exhaustive distribution audit.',
    inputSchema: {
      address: z.string().describe('Neo X ERC-20/ERC-721/ERC-1155 contract address'),
      ...networkField,
    },
    chains: ['neox'],
    routes: {
      neox: {
        internalName: 'x_analyze_token',
        mapArgs: (args) => neoxNetwork(pick(args, ['address', 'network'])),
      },
    },
  },
  {
    name: 'analyze_address',
    description:
      'PRIMARY Neo N3 account-intelligence tool for address identity or relationship analysis. '
      + 'Use this first instead of fanning out across summary, balance, transaction, transfer, '
      + 'and search tools. Returns curated identity evidence, on-chain names, bounded transfer '
      + 'relationships, co-signers, contract interactions, behavior signals, confidence, and '
      + 'explicit sample boundaries; observed behavior never proves a real-world owner.',
    inputSchema: {
      ...chainField(CHAINS),
      address: z.string().describe(
        'Neo N3 canonical Base58 account address, or Neo X 0x address',
      ),
      sample: z.number().int().min(20).max(200).optional().describe(
        'Neo N3 only: recent transfer rows sampled per direction (20-200, default 100)',
      ),
      limit: z.number().int().min(4).max(24).optional().describe(
        'Neo N3: maximum ranked relationships to return (4-24, default 12); '
        + 'Neo X: bound on relationship rows (default server-side)',
      ),
      ...networkField,
    },
    chains: CHAINS,
    routes: {
      n3: {
        internalName: 'query_indexer',
        mapArgs: (args) => ({
          method: 'analyze_address',
          params: pick(args, ['address', 'sample', 'limit']),
          ...n3Args(pick(args, ['network'])),
        }),
      },
      neox: {
        // Neo X account analytics come from the NeoX Fura readapi: activity
        // stats, labels and detected behavior patterns in one evidence-backed
        // envelope, mirroring the Neo N3 fura contract.
        internalName: 'x_fura_address_analytics',
        mapArgs: (args) => neoxNetwork(pick(args, ['address', 'network'])),
      },
    },
  },
  {
    name: 'analyze_address_connection',
    description:
      'PRIMARY Neo N3 tool for explaining how two addresses are connected. Returns '
      + 'network-scoped, bounded evidence for direct transfers, co-signed transactions, '
      + 'and one-intermediary shared-counterparty paths, with endpoint/intermediary identity '
      + 'provenance and explicit non-exhaustive sample boundaries. Connections never prove '
      + 'common ownership.',
    inputSchema: {
      ...chainField(CHAINS),
      source: z.string().describe(
        'Source account: Neo N3 Base58 address, or Neo X 0x address',
      ),
      target: z.string().describe(
        'Target account: Neo N3 Base58 address, or Neo X 0x address (must differ from source)',
      ),
      sample: z.number().int().min(20).max(200).optional().describe(
        'Neo N3 only: recent transfer rows sampled per direction and address (20-200, default 100)',
      ),
      limit: z.number().int().min(1).max(12).optional().describe(
        'Neo N3: maximum connection evidence paths (1-12, default 8); '
        + 'Neo X: bound on shared-counterparty rows (default 20, max 100)',
      ),
      ...networkField,
    },
    chains: CHAINS,
    routes: {
      n3: {
        internalName: 'query_indexer',
        mapArgs: (args) => ({
          method: 'analyze_address_connection',
          params: {
            address: args.source,
            target: args.target,
            ...pick(args, ['sample', 'limit']),
          },
          ...n3Args(pick(args, ['network'])),
        }),
      },
      neox: {
        // Neo X pairwise connection from the NeoX Fura readapi: bounded
        // direct-transfer stats plus one-hop shared-counterparty evidence,
        // with the same explicit non-exhaustive sample boundary as Neo N3.
        internalName: 'x_fura_address_connection',
        mapArgs: (args) => neoxNetwork({
          address: args.source,
          target: args.target,
          ...pick(args, ['limit', 'network']),
        }),
      },
    },
  },
  {
    name: 'analyze_account_graph',
    description:
      'PRIMARY Neo N3 account-relationship graph tool. Returns ranked counterparties from the '
      + 'offline, replayable transfer graph, exact per-contract/per-standard asset flows, curated '
      + 'identity metadata, and explicit indexed/materialized coverage boundaries. Observed transfer '
      + 'relationships do not prove common ownership or real-world identity; never treat a partial '
      + 'coverage window or a truncated per-counterparty asset list as exhaustive history.',
    inputSchema: {
      ...chainField(CHAINS),
      address: z.string().describe(
        'Neo N3 canonical Base58 account address, or Neo X 0x address',
      ),
      limit: z.number().int().min(4).max(50).optional().describe(
        'Maximum ranked counterparties to return (4-50, default 12)',
      ),
      depth: z.number().int().min(1).max(5).optional().describe(
        'Neo X only: relationship-graph hop depth (1-5, default server-side)',
      ),
      ...networkField,
    },
    chains: CHAINS,
    routes: {
      n3: {
        internalName: 'query_indexer',
        mapArgs: (args) => ({
          method: 'analyze_account_graph',
          params: pick(args, ['address', 'limit']),
          ...n3Args(pick(args, ['network'])),
        }),
      },
      neox: {
        // Neo X relationship graph from the NeoX Fura readapi (nodes, edges,
        // weights) — the graph half of the N3 analyze_account_graph contract.
        internalName: 'x_fura_account_graph',
        mapArgs: (args) => neoxNetwork(pick(args, ['address', 'depth', 'limit', 'network'])),
      },
    },
  },
  {
    name: 'request_account_watch',
    description:
      'Request a double-opt-in email verification for watching one Neo N3 account. Use only '
      + 'after the user explicitly asks to subscribe and supplies the exact address and email. '
      + 'This sends a verification message but does not activate the watch; activation requires '
      + 'the recipient to confirm the link. Repeated requests are cooldown-limited and idempotent.',
    inputSchema: {
      address: z.string().describe('Canonical Base58 Neo N3 account address to watch'),
      email: z.string().email().max(254).describe('Recipient email for the verification message'),
      network: z.enum(['mainnet', 'testnet']).describe('Explicit Neo N3 network to watch'),
    },
    readOnly: false,
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'request_account_watch',
        mapArgs: (args) => pick(args, ['address', 'email', 'network']),
      },
    },
  },
  {
    name: 'analyze_consensus_health',
    description:
      'PRIMARY Neo N3 consensus diagnosis tool. Returns deterministic evidence for expected-primary '
      + 'misses, view-change streaks, actual block producers, validator names, and block-data freshness '
      + 'on one explicit network. Incomplete, non-contiguous, or stale windows return unknown; do not '
      + 'infer a node failure beyond the returned evidence or treat a fallback producer as the missed primary.',
    inputSchema: {
      lookback: z.number().int().min(8).max(200).optional().describe(
        'Number of recent contiguous blocks to inspect (8-200, default 160)',
      ),
      streak_threshold: z.number().int().min(1).max(100).optional().describe(
        'Consecutive expected-primary misses needed to mark a node failing (1-100, default 5)',
      ),
      duration_threshold_s: z.number().int().min(1).max(3600).optional().describe(
        'Seconds since the current miss streak began before marking a node failing (1-3600, default 120)',
      ),
      max_data_age_s: z.number().int().min(1).max(86400).optional().describe(
        'Maximum accepted age of the latest indexed block data in seconds (1-86400, default 180)',
      ),
      max_clock_skew_s: z.number().int().min(0).max(3600).optional().describe(
        'Allowed future timestamp skew for the freshness check in seconds (0-3600, default 30)',
      ),
      ...networkField,
    },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'query_indexer',
        mapArgs: (args) => ({
          method: 'analyze_consensus_health',
          params: pick(args, [
            'lookback',
            'streak_threshold',
            'duration_threshold_s',
            'max_data_age_s',
            'max_clock_skew_s',
          ]),
          ...n3Args(pick(args, ['network'])),
        }),
      },
    },
  },
  {
    name: 'analyze_transaction',
    description:
      'PRIMARY Neo N3 transaction-explanation tool. Use this first for transaction meaning, '
      + 'fees, asset flows, signers, VM outcome, or contract events. Returns deterministic '
      + 'indexed facts with stable evidence IDs, evidence-backed participant identities, '
      + 'exact decimal strings, grouped fund flows, conservative failure classification, '
      + 'and code-based findings. Preserve returned values and cite evidence IDs; do not '
      + 'perform token scaling or arithmetic, or claim opcode/storage trace depth not present.',
    inputSchema: {
      txid: z.string().describe('Neo N3 transaction hash (0x + 64 hex characters)'),
      ...networkField,
    },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'query_indexer',
        mapArgs: (args) => ({
          method: 'analyze_transaction',
          params: pick(args, ['txid']),
          ...n3Args(pick(args, ['network'])),
        }),
      },
    },
  },
  {
    name: 'investigate_transactions',
    description:
      'Neo N3 multi-transaction investigation workbench. Returns a deterministic, bounded '
      + 'evidence set for 1-12 transaction hashes on one explicit network, including a stable '
      + 'investigation ID, chronological timeline, exact observed asset-transfer relationships, '
      + 'source transaction references, confidence class, and sampling boundary. Use this to '
      + 'compare or explain a known set of transactions. Do not infer shared ownership, causality, '
      + 'hidden calls, or activity outside the requested set.',
    inputSchema: {
      txids: z.array(
        z.string().regex(/^0x[0-9a-f]{64}$/i, 'Expected a Neo N3 transaction hash (0x + 64 hex characters)'),
      ).min(1).max(12).describe('One to twelve Neo N3 transaction hashes'),
      ...networkField,
    },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'query_indexer',
        mapArgs: (args) => ({
          method: 'investigate_transactions',
          params: { txids: args.txids },
          ...n3Args(pick(args, ['network'])),
        }),
      },
    },
  },
  {
    name: 'analyze_contract',
    description:
      'PRIMARY Neo N3 contract-intelligence tool. Use this first for contract purpose, ABI, '
      + 'permissions, trusts, update state, compiler metadata, or static risk signals. Returns '
      + 'deterministic indexed facts with stable evidence IDs and conservative code-based '
      + 'findings. A declared source URL, unsafe ABI method, or decompiled output is not proof '
      + 'of verified source or a vulnerability; preserve that distinction and cite evidence IDs.',
    inputSchema: {
      ...chainField(CHAINS),
      contractHash: z.string().describe(
        'Neo N3 contract script hash (0x + 40 hex characters), or Neo X 0x contract address',
      ),
      ...networkField,
    },
    chains: CHAINS,
    routes: {
      n3: {
        internalName: 'query_indexer',
        mapArgs: (args) => ({
          method: 'analyze_contract',
          params: { hash: args.contractHash },
          ...n3Args(pick(args, ['network'])),
        }),
      },
      neox: {
        // Neo X contract intelligence from the NeoX Fura readapi: call counts,
        // distinct callers, gas burn, event volume, proxy/token classification.
        internalName: 'x_fura_contract_analytics',
        mapArgs: (args) => neoxNetwork(
          rename(pick(args, ['contractHash', 'network']), 'contractHash', 'address'),
        ),
      },
    },
  },
  {
    name: 'inspect_contract_code',
    description:
      'Neo N3 contract-code inspection companion to analyze_contract. Returns paginated '
      + 'deterministic NeoVM opcode annotations, ABI method ownership, bounded operands, '
      + 'resolved syscall names, and static control-flow targets with stable evidence IDs. '
      + 'This is static disassembly, not a runtime trace, verified source, decompilation, '
      + 'simulation, or proof of a vulnerability.',
    inputSchema: {
      contractHash: z.string().describe('Neo N3 contract script hash (0x + 40 hex characters)'),
      ...paginationFields,
      ...networkField,
    },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'query_indexer',
        mapArgs: (args) => ({
          method: 'inspect_contract_code',
          params: {
            hash: args.contractHash,
            ...rename(pick(args, ['limit', 'skip']), 'skip', 'offset'),
          },
          ...n3Args(pick(args, ['network'])),
        }),
      },
    },
  },
  {
    name: 'analyze_contract_upgrades',
    description:
      'Neo N3 contract-upgrade history companion to analyze_contract. Compares immutable indexed '
      + 'manifest and NEF artifacts by update counter, reports exact history coverage, artifact '
      + 'hashes, and structural ABI method/event/standard changes with stable evidence IDs. '
      + 'Missing versions remain explicit. Storage compatibility cannot be proven from ABI or NEF '
      + 'artifacts and is always reported as not_determined.',
    inputSchema: {
      contractHash: z.string().describe('Neo N3 contract script hash (0x + 40 hex characters)'),
      ...networkField,
    },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'query_indexer',
        mapArgs: (args) => ({
          method: 'analyze_contract_upgrades',
          params: { hash: args.contractHash },
          ...n3Args(pick(args, ['network'])),
        }),
      },
    },
  },
  {
    name: 'get_contract_source_verification',
    description:
      'Read-only Neo N3 reproducible source-verification evidence for a contract. Returns '
      + 'network- and update-counter-scoped source bundle, compiler settings, manifest, NEF, '
      + 'binary, and script hashes produced by exact artifact matching. A historical verified '
      + 'version never verifies newer current code. Verification is not a security audit.',
    inputSchema: {
      contractHash: z.string().describe('Neo N3 contract script hash (0x + 40 hex characters)'),
      ...networkField,
    },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'query_indexer',
        mapArgs: (args) => ({
          method: 'get_contract_source_verification',
          params: { hash: args.contractHash },
          ...n3Args(pick(args, ['network'])),
        }),
      },
    },
  },
  {
    name: 'explorer_list_address_transactions',
    description: 'Explorer analytics: list transactions involving an address, newest first. N3 covers sender and signer roles. Use next_cursor to continue and treat incomplete fees as unknown.',
    inputSchema: {
      ...chainField(CHAINS),
      address: z.string().describe('Neo N3 address/script hash, or Neo X 0x address'),
      ...cursorPageFields,
      ...networkField,
    },
    chains: CHAINS,
    routes: {
      n3: {
        internalName: 'n3_list_transactions_by_address',
        mapArgs: cursorPageArgs('address'),
      },
      neox: {
        internalName: 'x_list_transactions_by_address',
        mapArgs: (args) => {
          if (args.cursor !== undefined) throw new ValidationError('History cursor is only supported on N3');
          return xExplorerArgs(['address'])(args);
        },
      },
    },
  },
  {
    name: 'explorer_list_address_transfers',
    description:
      'Explorer analytics: list token transfers for an address (NEP-17 and NEP-11 on Neo N3, '
      + 'ERC-20/721/1155 on Neo X). On N3, amounts are raw units. Treat amount_unknown as unavailable.',
    inputSchema: {
      ...chainField(CHAINS),
      address: z.string().describe('Neo N3 address/script hash, or Neo X 0x address'),
      standard: z.enum(['nep17', 'nep11']).optional().describe('N3 only. Omit to include both standards.'),
      ...cursorPageFields,
      ...networkField,
    },
    chains: CHAINS,
    routes: {
      n3: {
        internalName: 'n3_list_transfers_by_address',
        mapArgs: (args) => ({ ...cursorPageArgs('address')(args), ...pick(args, ['standard']) }),
      },
      neox: {
        internalName: 'x_list_token_transfers',
        mapArgs: (args) => {
          if (args.cursor !== undefined || args.standard !== undefined) throw new ValidationError('Transfer cursor and standard require N3');
          return xExplorerArgs(['address'])(args);
        },
      },
    },
  },
  {
    name: 'explorer_list_address_assets',
    description:
      'Indexed N3 NEP-17 raw balances by contract. Use meta.next_cursor as cursor without skip. '
      + 'Restart on revision changes. Pages without a revision can drift. '
      + 'No total or NFT inventory. For current node balances use get_balance. '
      + 'Neo X returns ERC-20/ERC-721 holdings.',
    inputSchema: {
      ...chainField(CHAINS),
      address: z.string().describe(
        'Neo N3 Base58 address or 0x script hash, or Neo X 0x address',
      ),
      ...cursorPageFields,
      ...networkField,
    },
    chains: CHAINS,
    routes: {
      n3: {
        internalName: 'n3_assets_held_by_address',
        mapArgs: cursorPageArgs('address'),
      },
      neox: {
        internalName: 'x_fura_address_tokens',
        mapArgs: (args) => {
          if (args.cursor !== undefined) throw new ValidationError('Asset cursor is only supported on N3');
          return neoxNetwork(pick(args, ['address', 'limit', 'network']));
        },
      },
    },
  },
  {
    name: 'explorer_list_token_holders',
    description:
      'Indexed N3 holders by raw balance (NEP-17 units or distinct NEP-11 IDs). '
      + 'Indexed GAS may differ from node balances. A page sum is not supply. '
      + 'Use meta.next_cursor as cursor without skip for the next live page. Total only on offset pages. '
      + 'Neo X lists ERC-20 holders.',
    inputSchema: {
      ...chainField(CHAINS),
      contractHash: z.string().describe(
        'Token contract script hash (Neo N3) or 0x token contract address (Neo X)',
      ),
      standard: z.enum(['nep17', 'nep11']).optional().describe('N3 only. Keep the same standard across pages.'),
      ...cursorPageFields,
      ...networkField,
    },
    chains: CHAINS,
    routes: {
      n3: {
        internalName: 'n3_asset_holders',
        mapArgs: (args) => ({ ...cursorPageArgs('contractHash')(args), ...pick(args, ['standard']) }),
      },
      neox: {
        internalName: 'x_token_holders',
        mapArgs: (args) => {
          if (args.standard !== undefined) throw new ValidationError('Holder standard is only supported on N3');
          if (args.cursor !== undefined) throw new ValidationError('Holder cursor is only supported on N3');
          return neoxNetwork(rename(pick(args, ['contractHash', 'network']), 'contractHash', 'address'));
        },
      },
    },
  },
  {
    name: 'explorer_search',
    description:
      'Explorer analytics: full-text search across blocks, transactions, addresses, tokens, '
      + 'and contracts. Neo N3 index search is mainnet only; Neo X supports both networks.',
    inputSchema: {
      ...chainField(CHAINS),
      q: z.string().describe('Search query (address, token name/symbol, block, or tx hash)'),
      ...networkField,
    },
    chains: CHAINS,
    routes: {
      n3: {
        internalName: 'query_indexer',
        mapArgs: (args) => {
          if (args.network === 'testnet') {
            throw new ValidationError(
              'explorer_search on chain "n3" is mainnet only; use node tools for testnet lookups.',
            );
          }
          const q = args.q;
          if (typeof q !== 'string' || !q.trim()) {
            throw new ValidationError('explorer_search requires a non-empty "q" query string.');
          }
          return { method: 'search', params: { q: q.trim() } };
        },
      },
      neox: { internalName: 'x_search', mapArgs: xExplorerArgs(['q']) },
    },
  },
  {
    name: 'query_explorer',
    description:
      'Generic explorer query: pick one vetted read-only endpoint from the chain catalog '
      + '(n3index REST for Neo N3, Blockscout v2 for Neo X) and pass its typed params. '
      + 'Unknown endpoints and params are rejected before any network call.',
    inputSchema: {
      ...chainField(CHAINS),
      endpoint: z.string().describe('Use list_candidates or get_candidate_by_address for N3 registration and votes at snapshot.blockIndex. Use list_candidate_voters for historical choices. For observed Neo N3 network + system fees use fee_snapshot with no params. Read p25_gas, p50_gas and p75_gas as historical amounts, not estimates.'),
      params: z.record(z.string(), z.unknown()).optional().describe(
        'Typed params for the chosen endpoint. Only that endpoint\'s declared keys are accepted; '
        + 'Neo N3 pagination uses `offset` here (not `skip`). '
        + 'N3 list_nep17_transfers_by_contract: use hash, then pass paging.next_cursor as cursor without offset. Restart if the boundary moves out of range. '
        + 'N3 list_tokens: view=directory-v1, standard=nep17 or nep11, search by name, symbol or contract hash. '
        + 'Null means unknown. Indexed NFT counts are not total supply.',
      ),
      ...networkField,
    },
    chains: CHAINS,
    routes: {
      n3: {
        internalName: 'query_indexer',
        mapArgs: (args) => rename(
          n3Args(pick(args, ['endpoint', 'params', 'network'])),
          'endpoint',
          'method',
        ),
      },
      neox: {
        internalName: 'x_query',
        mapArgs: (args) => neoxNetwork(pick(args, ['endpoint', 'params', 'network'])),
      },
    },
  },
  {
    name: 'query_explorer_find',
    description:
      'Neo N3 constrained-filter indexer query: author a small vetted filter over one '
      + 'allowlisted collection. Gated off by default (N3INDEX_FIND_ENABLED); mainnet only.',
    inputSchema: {
      collection: z.string().describe('One of the vetted indexer collections'),
      filter: z.record(z.string(), z.unknown()).optional().describe(
        'Small Mongo-shaped filter over the collection\'s indexed fields only',
      ),
      sort: z.record(z.string(), z.unknown()).optional().describe(
        'Optional sort spec over sortable fields: { field: 1 | -1 | "asc" | "desc" }',
      ),
      limit: z.number().int().min(1).max(100).optional().describe('Max rows (default 20, capped)'),
      skip: z.number().int().nonnegative().optional().describe('Rows to skip (default 0, capped)'),
    },
    chains: ['n3'],
    routes: {
      n3: {
        internalName: 'query_indexer_find',
        mapArgs: (args) => pick(args, ['collection', 'filter', 'sort', 'limit', 'skip']),
      },
    },
  },
  {
    name: 'query_explorer_graphql',
    description:
      'Neo X arbitrary Blockscout GraphQL read query. Gated off by default '
      + '(NEOX_GRAPHQL_ENABLED); mutations, subscriptions, introspection, and directives are '
      + 'rejected. Mainnet only.',
    inputSchema: {
      query: z.string().describe('A read-only GraphQL query document'),
      variables: z.record(z.string(), z.unknown()).optional().describe(
        'Optional GraphQL variables as a plain, bounded JSON object',
      ),
    },
    chains: ['neox'],
    routes: {
      neox: {
        internalName: 'x_graphql',
        mapArgs: (args) => pick(args, ['query', 'variables']),
      },
    },
  },
  {
    name: 'query_neox_fura',
    description:
      'Generic Neo X Fura deep-analytics query: pick one vetted read-only topic from the '
      + 'NeoX Fura readapi (account analytics/relationships/patterns, contract '
      + 'analytics/methods/interactions/callers, token analytics/distribution/velocity, '
      + 'network daily/gas/growth stats, top-accounts/top-contracts/top-tokens/whales/bots '
      + 'leaderboards, relationship graphs, token-flow and DeFi pools/volume) and pass its '
      + 'typed params. Unknown topics and params are rejected before any network call. '
      + 'This is the Neo X counterpart of the Neo N3 fura deep-analytics surface.',
    inputSchema: {
      topic: z.enum([
        'status', 'stats', 'search',
        'address_analytics', 'address_relationships', 'address_patterns',
        'address_connection', 'address_tokens',
        'account_graph',
        'contract_analytics', 'contract_methods', 'contract_interactions', 'contract_callers',
        'token_analytics', 'token_distribution', 'token_velocity',
        'network_daily', 'network_gas', 'network_growth',
        'top_accounts', 'top_contracts', 'top_tokens', 'whales', 'bots',
        'token_flow', 'defi_pools', 'defi_volume',
      ]).describe(
        'The analytics topic to query. address_analytics/relationships/patterns/address_tokens, '
        + 'account_graph and contract_*/token_* topics require "address" (0x); token_flow '
        + 'requires "token" (0x); search requires "q".',
      ),
      address: z.string().optional().describe(
        '0x account/contract/token address required by address_*, account_graph, '
        + 'contract_* and token_analytics/distribution/velocity topics',
      ),
      token: z.string().optional().describe('0x token address (token_flow topic)'),
      q: z.string().max(256).optional().describe('Free-text query (search topic)'),
      limit: z.number().int().min(1).max(1000).optional().describe('Row bound for list-shaped topics'),
      days: z.number().int().min(1).max(365).optional().describe('Window in days (token_velocity, network_daily)'),
      hours: z.number().int().min(1).max(744).optional().describe('Window in hours (network_gas, token_flow)'),
      depth: z.number().int().min(1).max(5).optional().describe('Graph hop depth (account_graph, 1-5)'),
      sort: z.enum(['transactions', 'transfers', 'gas']).optional().describe(
        'Ranking key (top_accounts)',
      ),
      ...networkField,
    },
    chains: ['neox'],
    routes: {
      neox: {
        internalName: 'query_neox_fura',
        mapArgs: (args) => neoxNetwork(pick(args, [
          'topic', 'address', 'token', 'q',
          'limit', 'days', 'hours', 'depth', 'sort', 'network',
        ])),
      },
    },
  },
];

// --- exported surface --------------------------------------------------------

export const PUBLIC_TOOLS: Readonly<Record<string, PublicToolSpec>> = Object.freeze(
  SPECS.reduce<Record<string, PublicToolSpec>>((acc, spec) => {
    acc[spec.name] = spec;
    return acc;
  }, {}),
);

const PUBLIC_TOOL_NAMES: readonly string[] = SPECS.map((spec) => spec.name);

export function publicToolNames(): string[] {
  return [...PUBLIC_TOOL_NAMES];
}

export function listPublicTools(): PublicToolSpec[] {
  return [...SPECS];
}

export function isPublicTool(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(PUBLIC_TOOLS, name);
}

export function supportedChains(name: string): Chain[] {
  const spec = PUBLIC_TOOLS[name];
  if (!spec) {
    throw new ValidationError(`Unknown tool "${name}".`);
  }
  return [...spec.chains];
}

function resolveChain(spec: PublicToolSpec, args: Record<string, unknown>): Chain | undefined {
  const requested = args.chain;

  // Chain-less meta tools: ignore any chain the caller sends.
  if (spec.chains.length === 0) return undefined;

  // Single-chain tools: chain is optional, but a wrong one is an error.
  if (spec.chains.length === 1) {
    const only = spec.chains[0];
    if (requested !== undefined && requested !== only) {
      throw new ValidationError(
        `Tool "${spec.name}" does not support chain "${String(requested)}"; `
        + `it is ${only === 'n3' ? 'Neo N3' : 'Neo X'} only.`,
      );
    }
    return only;
  }

  // Multi-chain tools: chain is required, with no silent default.
  if (typeof requested !== 'string' || requested.length === 0) {
    throw new ValidationError(
      `Tool "${spec.name}" requires a "chain" argument: `
      + `${spec.chains.map((c) => `"${c}"`).join(' or ')}.`,
    );
  }
  if (!(spec.chains as readonly string[]).includes(requested)) {
    throw new ValidationError(
      `Tool "${spec.name}" does not support chain "${requested}"; `
      + `supported: ${spec.chains.join(', ')}.`,
    );
  }
  return requested as Chain;
}

/**
 * Resolve a public tool call onto its internal handler and argument shape.
 * Throws ValidationError for unknown tools, missing/unsupported chains, and
 * invalid network values.
 */
export function resolveRoute(name: string, args: Record<string, unknown> = {}): ToolRoute {
  const spec = PUBLIC_TOOLS[name];
  if (!spec) {
    throw new ValidationError(`Unknown tool "${name}".`);
  }

  const chain = resolveChain(spec, args);
  const route = chain ? spec.routes[chain] : spec.routes.meta;
  if (!route) {
    throw new ValidationError(
      `Tool "${name}" does not support chain "${String(chain)}".`,
    );
  }

  const incoming: Record<string, unknown> = { ...args };
  delete incoming.chain;

  const mapped = route.mapArgs ? route.mapArgs(incoming) : incoming;

  return {
    publicName: name,
    internalName: route.internalName,
    chain,
    args: { ...mapped },
    requiresServices: route.requiresServices === true,
    requiresWallet: route.requiresWallet === true,
  };
}
