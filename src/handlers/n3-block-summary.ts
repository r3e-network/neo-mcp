import { z } from 'zod';
import { fetchN3Index } from '../contracts/n3index-rest-client';
import { checkExplorerCancellation, waitForExplorerRead } from '../contracts/explorer-read';
import { beginPublicRead } from './n3-public-read';
import { NeoService } from '../services/neo-service';
import { isIndexerAvailable } from '../utils/indexer-availability';
import { ValidationError } from '../utils/errors';

const uint = z.number().int().min(0).max(0xffffffff);
const digest = z.string().regex(/^0x[0-9a-f]{64}$/i).toLowerCase();
const header = z.object({
  index: uint, hash: digest, time: z.number().int().min(0).max(253402300799999),
  size: uint.min(1), primary: uint.max(255), txcount: uint, witnessCount: uint,
});
type Header = z.infer<typeof header>;
const indexed = z.object({
  data: z.object({
    view: z.literal('summary-v1'), network: z.string(), block_index: uint,
    hash: digest, time_ms: z.number(), size: uint, primary_node: uint, tx_count: uint,
    witness_count: uint,
  }),
  evidence: z.object({ network: z.string() }).optional(),
});
const state = z.object({
  network: z.string(), blockHeight: uint, localRootIndex: uint, validatedRootIndex: uint,
  validated: z.boolean(),
  root: z.object({
    index: z.union([uint, z.string().regex(/^\d{1,10}$/).transform(Number).pipe(uint)]),
    roothash: digest,
  }),
});

function matches(block: Header, ref: string | number) {
  return typeof ref === 'number' ? block.index === ref : block.hash === ref.toLowerCase();
}

async function fromIndex(service: NeoService, ref: string | number): Promise<Header | null> {
  const network = service.getNetwork();
  const raw = await fetchN3Index(network, 'blocks/' + String(ref).toLowerCase(), {
    view: 'summary-v1',
  }, AbortSignal.timeout(1200));
  const { data, evidence } = indexed.parse(raw);
  if (data.network !== network || (evidence && evidence.network !== network)) return null;
  const block = header.parse({
    index: data.block_index, hash: data.hash, time: data.time_ms, size: data.size,
    primary: data.primary_node, txcount: data.tx_count, witnessCount: data.witness_count,
  });
  return matches(block, ref) ? block : null;
}

// Share just the pending public RPC, not the whole summary: each caller owns
// its index deadline, canonical check, cancellation and requested projection.
// Stateless HTTP requests share a listener only for the same ordered RPC set.
export function blockRpc(service: NeoService, scope?: object) {
  const network = service.getNetwork();
  const urls = scope && service.getRpcUrls();
  async function read<T>(method: string, ref: string | number, start: () => Promise<T>, expose: boolean) {
    const key = JSON.stringify(['block', network, urls, method, typeof ref === 'string' ? ref.toLowerCase() : ref]);
    const flight = beginPublicRead(scope ?? service, key, start);
    const result = await waitForExplorerRead(flight.result);
    checkExplorerCancellation();
    // Summary parsing constructs fresh typed objects. Only the full tool
    // exposes raw arrays and nested witnesses to downstream consumers.
    return expose && flight.subscribers > 1 ? structuredClone(result) : result;
  }
  return {
    network,
    block: (ref: string | number, expose = false) => read('body', ref, () => service.getBlock(ref), expose),
    state: (height: number, expose = false) => read('state', height, () => service.getStateRootValidation(height), expose),
    hash: (height: number) => read('hash', height, () => service.getBlockHash(height), false),
  };
}

async function fromNode(rpc: ReturnType<typeof blockRpc>, ref: string | number): Promise<Header> {
  const raw = await rpc.block(ref);
  if (!Array.isArray(raw.tx) || !Array.isArray(raw.witnesses)
      || (raw.txcount != null && raw.txcount !== raw.tx.length)
      || (raw.network != null && raw.network !== rpc.network)) {
    throw new ValidationError('Incomplete N3 block');
  }
  const block = header.parse({
    index: raw.index, hash: raw.hash, time: raw.time, size: raw.size, primary: raw.primary,
    txcount: raw.tx.length, witnessCount: raw.witnesses.length,
  });
  if (!matches(block, ref)) throw new ValidationError('Unexpected N3 block identity');
  return block;
}

// This projection has no transaction, witness or script arrays. When the caller
// needs a state root, compare the indexed hash with the node at that height
// before combining the two sources. Never synthesize a zero count.
export async function n3BlockSummary(service: NeoService, ref: string | number, includeRoot: boolean, scope?: object) {
  if (typeof ref === 'number') uint.parse(ref);
  else digest.parse(ref);
  checkExplorerCancellation();
  const rpc = blockRpc(service, scope);
  const network = rpc.network;
  const useIndex = isIndexerAvailable();
  const read = async () => {
    const block = useIndex ? await fromIndex(service, ref).catch(() => null) : null;
    return block ? { block, source: 'fura' } : { block: await fromNode(rpc, ref), source: 'rpc' };
  };

  async function roots(height: number, indexedBlock: boolean) {
    checkExplorerCancellation();
    const [raw, canonical] = await Promise.all([
      rpc.state(height),
      indexedBlock ? rpc.hash(height).catch(() => null) : null,
    ]);
    const result = state.parse(raw);
    if (result.network !== network || result.blockHeight !== height || result.root.index !== height
        || result.validated !== (height <= result.validatedRootIndex)) {
      throw new ValidationError('Inconsistent N3 state boundary');
    }
    return { result, canonical };
  }

  // The height is known up front for the common overview request. A hash
  // must first resolve to an exact block, before any state lookup can start.
  const [initial, known] = await Promise.all([
    read(), includeRoot && typeof ref === 'number' ? roots(ref, useIndex) : null,
  ]);
  let { block, source } = initial;
  const evidence = known ?? (includeRoot ? await roots(block.index, source === 'fura') : null);
  checkExplorerCancellation();
  if (evidence && source === 'fura' && evidence.canonical !== block.hash) {
    block = await fromNode(rpc, ref);
    source = 'rpc';
  }
  if (evidence && (evidence.result.blockHeight !== block.index
      || (evidence.canonical && block.hash !== evidence.canonical))) {
    throw new ValidationError('Block and state evidence disagree');
  }
  return {
    view: 'summary-v1', network, source, ...block, timeIso: new Date(block.time).toISOString(),
    ...(evidence ? { stateRootValidation: evidence.result } : {}),
  };
}
