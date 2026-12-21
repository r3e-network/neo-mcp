import { createHash } from 'node:crypto';
import withdrawnReleaseKeys from './withdrawnReleases.json';
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { AppReleaseError } from '../utils/errors';
import { readBoundedJson } from '../utils/bounded-json';
import { canonicalIntentJson, snapshotIntentParams, validateIntentParams, validateSwapPrefill } from './app-intent-validation';

type AppRecord = Record<string, unknown>;
type CatalogKind = 'miniapps' | 'minigames';
type CatalogDocument = {
  kind: CatalogKind; url: string; digest: string; revision: string;
  apps: AppRecord[]; byId: ReadonlyMap<string, AppRecord>; etag?: string;
};
type CatalogPair = { apps: AppRecord[]; catalogs: [CatalogDocument, CatalogDocument] };
// Keep the combined list only for this exact pair of validated publications.
const pairs = new WeakMap<CatalogDocument, WeakMap<CatalogDocument, CatalogPair>>();

// The public catalog predates status. Match the full immutable release
// identity so a newly published version can appear immediately.
const WITHDRAWN_RELEASES = new Set(withdrawnReleaseKeys);
// The host retires these legacy IDs even while they remain in the CDN catalog.
// Keep in sync with NeoOS host-app/lib/archived-miniapps.ts.
const ARCHIVED_APPS = new Set([
  'neoburger', 'neo-burger', 'flamingo', 'flaminggo',
  'secretvote', 'secret-vote', 'neo-convert', 'gas-sponsor',
]);
const NETWORKS = new Set(['neo-n3-mainnet', 'neo-n3-testnet', 'neo-x-mainnet', 'neo-x-testnet']);
const APP_ID = /^[a-z0-9][a-z0-9._-]{0,199}$/i;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ACTION = /^[a-z][a-z0-9._:-]{0,95}$/i;
const SHA256 = /^[a-f0-9]{64}$/i;
const MAX_CATALOG_BYTES = 4 * 1024 * 1024;
const MAX_CATALOG_ENTRIES = 2_000;
// One full revision of both catalogs, even during a fleet-wide skill scan.
const MAX_COMPLETED_MANIFESTS = 2 * MAX_CATALOG_ENTRIES;
const MANIFEST_TTL_MS = 60_000;
const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_CAPABILITIES = 64;
const MAX_CAPABILITY_BYTES = 64 * 1024;
const CAPABILITY_KEYS = new Set([
  'id', 'action', 'name', 'label', 'description', 'mode', 'chain', 'networks',
  'input_schema', 'keywords', 'contract', 'method', 'requiresUserSignature',
  'required', 'requiredParams', 'risk',
]);
const CATALOG_URLS: Readonly<Record<CatalogKind, string>> = Object.freeze({
  miniapps: process.env.NEOOS_APP_CATALOG_URL || 'https://cdn.neoos.network/catalog/miniapps.json',
  minigames: process.env.NEOOS_GAME_CATALOG_URL || 'https://cdn.neoos.network/catalog/minigames.json',
});
const TRUSTED_HOSTS = new Set(['cdn.neoos.network', 'neoos.network', 'localhost', '127.0.0.1', '::1']);
const RELEASE_HOSTS = new Set(['cdn.neoos.network', 'neoos.network', 'localhost', '127.0.0.1', '::1']);
const SAFE_DEFAULT_SCHEMA = Object.freeze({ type: 'object', additionalProperties: false });

let pendingCatalogs = new Map<CatalogKind, Promise<CatalogDocument>>();
let cachedCatalogs = new Map<CatalogKind, { document: CatalogDocument; expiresAt: number }>();
// Each dispatch captures one generation before any catalog I/O. A reset
// detaches in-flight reads and the still-queued work of an older scan.
function createManifestCache() {
  return {
    nextExpiry: Infinity,
    completed: new Map<string, { manifest: AppRecord; expiresAt: number }>(),
    pending: new Map<string, Promise<AppRecord>>(),
    skillScans: new WeakMap<CatalogPair, { request: Promise<SkillScan>; until: number }>(),
  };
}
type ManifestCache = ReturnType<typeof createManifestCache>;
let manifestCache = createManifestCache();
let lastCacheTime = -Infinity;

// The expiration queue below assumes completion order follows time. If
// the wall clock moves backwards, retire both generations together, even
// for pending work. An old completion must not renew a newer declaration.
function cacheTime(): number {
  const now = Date.now();
  if (now < lastCacheTime) clearAppIntentCatalogCache();
  lastCacheTime = now;
  return now;
}

// Entries all have the same TTL from completion. Hits never reorder them,
// so only an expired prefix needs visiting. Do not touch pending requests.
function pruneManifests(cache: ManifestCache, now: number) {
  if (now < cache.nextExpiry) return;
  cache.nextExpiry = Infinity;
  for (const [key, entry] of cache.completed) {
    if (entry.expiresAt > now) {
      cache.nextExpiry = entry.expiresAt;
      break;
    }
    cache.completed.delete(key);
  }
}

function obj(value: unknown): AppRecord { return value && typeof value === 'object' && !Array.isArray(value) ? value as AppRecord : {}; }
function str(value: unknown, max = 512): string { return String(value ?? '').trim().slice(0, max); }
function list(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
function fail(code: string): never { throw new ProtocolError(ProtocolErrorCode.InvalidParams, code); }
function canonicalHash(value: unknown): string { return createHash('sha256').update(canonicalIntentJson(value)).digest('hex'); }

function assertCatalogUrl(raw: string): URL {
  let parsed: URL;
  try { parsed = new URL(raw); } catch { return fail('app_catalog_url_invalid'); }
  if (!TRUSTED_HOSTS.has(parsed.hostname)
    || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname)))) return fail('app_catalog_url_not_trusted');
  if (parsed.username || parsed.password || parsed.hash) return fail('app_catalog_url_invalid');
  if (!['localhost', '127.0.0.1', '::1'].includes(parsed.hostname) && parsed.port) return fail('app_catalog_url_invalid');
  return parsed;
}

function assertReleaseUrl(raw: unknown, kind: CatalogKind, suffix: 'entry' | 'manifest'): string {
  const value = str(raw, 2048);
  if (!value) return '';
  let parsed: URL;
  try { parsed = new URL(value); } catch { return fail('release_url_invalid'); }
  if (!RELEASE_HOSTS.has(parsed.hostname) || parsed.protocol !== 'https:' || parsed.search || parsed.hash) return fail('release_url_not_trusted');
  if (!['localhost', '127.0.0.1', '::1'].includes(parsed.hostname) && parsed.port) return fail('release_url_not_trusted');
  const expected = suffix === 'manifest' ? 'neo-manifest.json' : 'index.html';
  const parts = parsed.pathname.split('/').filter(Boolean);
  if (parts[0] !== kind || parts[parts.length - 1] !== expected) return fail('release_url_not_canonical');
  const release = parts.slice(1, -1);
  const dated = release.length === 4 && /^20\d{6}$/.test(release[0]);
  if ((release.length !== 3 && !dated) || !SLUG.test(dated ? release[1] : release[0])) return fail('release_url_not_canonical');
  const digest = dated ? release[3] : release[2];
  if (!SHA256.test(digest) && !/^[a-f0-9]{16}$/i.test(digest)) return fail('release_url_not_content_addressed');
  return parsed.toString();
}

function releaseSegments(raw: string): { slug: string; version: string; digest: string } | null {
  const parts = new URL(raw).pathname.split('/').filter(Boolean).slice(1, -1);
  const dated = parts.length === 4 && /^20\d{6}$/.test(parts[0]);
  if (parts.length !== 3 && !dated) return null;
  return dated ? { slug: parts[1], version: parts[2], digest: parts[3] } : { slug: parts[0], version: parts[1], digest: parts[2] };
}

// Keep the publication intact for its digest and the original order for
// default network selection. Only duplicates require a new array on the
// validated path. The first repeated label occurs within NETWORKS.size + 1.
function catalogNetworks(row: AppRecord): string[] {
  const valid = (value: unknown): value is string => typeof value === 'string' && NETWORKS.has(value);
  const declared = row.supported_networks;
  if (declared === undefined) return [...new Set(list(row.supportedNetworks).filter(valid))];
  if (!Array.isArray(declared) || !declared.every(valid)) return fail('catalog_networks_invalid');
  return declared.some((value, index) => declared.indexOf(value) !== index)
    ? [...new Set(declared)] : declared;
}

function validateCatalogRow(raw: unknown, kind: CatalogKind): AppRecord {
  const row = obj(raw);
  const rawAppId = String(row.appId ?? row.app_id ?? row.id ?? '').trim();
  if (rawAppId.length > 200) return fail('catalog_app_id_invalid');
  const appId = rawAppId;
  if (!APP_ID.test(appId)) return fail('catalog_app_id_invalid');
  const rowKind = str(row.kind, 32).toLowerCase();
  if (rowKind && rowKind !== kind) return fail('catalog_kind_mismatch');
  const status = str(row.status, 32).toLowerCase() || 'active';
  const archived = kind === 'miniapps' && [appId, str(row.slug, 120)].some(id =>
    ARCHIVED_APPS.has(id.toLowerCase().replace(/^miniapp-/, '')));
  // Normalize once per active catalog revision, never per page or per failed preview.
  const releaseSha256 = typeof row.release_sha256 === 'string' ? str(row.release_sha256, 80).toLowerCase() : undefined;
  const withdrawn = kind === 'miniapps' && WITHDRAWN_RELEASES.has(
    `${appId}@${str(row.version, 80)}#${releaseSha256 ?? ''}`,
  );
  if (archived || withdrawn || ['disabled', 'delisted', 'retired', 'blocked', 'pending'].includes(status)) return { ...row, __appId: appId, __kind: kind, __disabled: true };
  if (status !== 'active') return fail('catalog_status_invalid');
  const version = str(row.version, 80);
  if (version && !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(version)) return fail('catalog_version_invalid');
  if (row.release_sha256 !== undefined && !SHA256.test(releaseSha256 ?? '')) return fail('catalog_release_digest_invalid');
  const networks = catalogNetworks(row);
  const manifestUrl = assertReleaseUrl(row.manifest_url, kind, 'manifest');
  const entryUrl = assertReleaseUrl(row.entry_url, kind, 'entry');
  if (manifestUrl && entryUrl) {
    const manifestPath = new URL(manifestUrl).pathname.split('/').filter(Boolean).slice(0, -1).join('/');
    const entryPath = new URL(entryUrl).pathname.split('/').filter(Boolean).slice(0, -1).join('/');
    if (manifestPath !== entryPath) return fail('catalog_release_binding_mismatch');
  }
  for (const releaseUrl of [manifestUrl, entryUrl]) {
    if (!releaseUrl) continue;
    const release = releaseSegments(releaseUrl);
    const rowSlug = str(row.slug, 120);
    if (!release || (rowSlug && rowSlug !== release.slug) || (version && version !== release.version)
      || (releaseSha256 && !releaseSha256.startsWith(release.digest.toLowerCase()))) return fail('catalog_release_identity_mismatch');
  }
  return { ...row, supported_networks: networks, release_sha256: releaseSha256, __appId: appId, __kind: kind, __disabled: false, __manifestUrl: manifestUrl, __entryUrl: entryUrl };
}

async function loadCatalog(kind: CatalogKind): Promise<CatalogDocument> {
  const now = cacheTime();
  const existing = cachedCatalogs.get(kind);
  if (existing && existing.expiresAt > now) return existing.document;
  const pending = pendingCatalogs.get(kind);
  if (pending) return pending;
  // A reset during a fetch must not let the old result replace a newer revision.
  const request = fetchCatalog(kind, existing?.document);
  pendingCatalogs.set(kind, request);
  try {
    const document = await request;
    const completedAt = cacheTime();
    if (pendingCatalogs.get(kind) === request) {
      cachedCatalogs.set(kind, { document, expiresAt: completedAt + 60_000 });
    }
    return document;
  } finally {
    if (pendingCatalogs.get(kind) === request) pendingCatalogs.delete(kind);
  }
}

async function fetchCatalog(kind: CatalogKind, prior?: CatalogDocument): Promise<CatalogDocument> {
  const url = CATALOG_URLS[kind];
  assertCatalogUrl(url);
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (prior?.url === url && prior.etag) headers['If-None-Match'] = prior.etag;
  const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(6000) });
  const tag = response.headers?.get('etag');
  const etag = tag && /^(?:W\/)?"[!#-~]{1,160}"$/.test(tag) ? tag : undefined;
  if (response.status === 304 && etag && prior?.etag === etag && prior.url === url && !response.redirected) return prior;
  if (!response.ok || response.redirected) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`catalog_${response.status}`);
  }
  const payload = obj(await readBoundedJson<unknown>(response, MAX_CATALOG_BYTES, `${kind} catalog`));
  if (!Array.isArray(payload.apps)) throw new Error('catalog_invalid_apps');
  if (payload.kind !== undefined && str(payload.kind, 32) !== kind) throw new Error('catalog_kind_mismatch');
  if (payload.apps.length > MAX_CATALOG_ENTRIES) throw new Error('catalog_too_large');
  if (payload.count !== undefined && (!Number.isInteger(payload.count) || payload.count !== payload.apps.length)) throw new Error('catalog_count_mismatch');
  const apps = payload.apps.map((row) => validateCatalogRow(row, kind)).filter((row) => !row.__disabled);
  const byId = new Map<string, AppRecord>();
  for (const app of apps) {
    const id = String(app.__appId);
    if (byId.has(id)) throw new Error('catalog_duplicate_app_id');
    byId.set(id, app);
  }
  const digest = canonicalHash(payload);
  return { kind, url, digest, revision: str(payload.delivery_revision ?? payload.revision, 160) || digest, apps, byId, etag };
}

function combineCatalogs(primary: CatalogDocument, games: CatalogDocument): CatalogPair {
  let revisions = pairs.get(primary);
  if (!revisions) {
    revisions = new WeakMap<CatalogDocument, CatalogPair>();
    pairs.set(primary, revisions);
  }
  const existing = revisions.get(games);
  if (existing) return existing;
  for (const id of primary.byId.keys()) if (games.byId.has(id)) throw new Error('catalog_duplicate_app_id');
  const combined: CatalogPair = { apps: primary.apps.concat(games.apps), catalogs: [primary, games] };
  revisions.set(games, combined);
  return combined;
}

async function loadApps(): Promise<CatalogPair> {
  const [primary, games] = await Promise.all([loadCatalog('miniapps'), loadCatalog('minigames')]);
  return combineCatalogs(primary, games);
}

async function findApp(appId: string): Promise<{ app: AppRecord; catalogs: CatalogDocument[] }> {
  const primary = await loadCatalog('miniapps');
  const hit = primary.byId.get(appId);
  if (hit) return { app: hit, catalogs: [primary] };
  const games = await loadCatalog('minigames');
  const { catalogs } = combineCatalogs(primary, games);
  const app = games.byId.get(appId);
  if (!app) fail('app_not_found');
  return { app, catalogs };
}

function appIdOf(app: AppRecord): string { return str(app.__appId ?? app.appId ?? app.app_id ?? app.id, 200); }
function appKindOf(app: AppRecord): CatalogKind { return app.__kind === 'minigames' ? 'minigames' : 'miniapps'; }
function appNetworksOf(app: AppRecord): readonly string[] { return app.supported_networks as string[]; }

// Call only for networks declared by the app. The action can narrow this
// set by chain and by network, but cannot add to it.
function matchesCapabilityNetwork(capability: AppRecord, network: string): boolean {
  const chain = capability.chain;
  if (chain !== 'both' && chain !== (network.startsWith('neo-n3-') ? 'n3' : 'neox')) return false;
  return capability.networks === undefined || list(capability.networks).includes(network);
}

// The action declaration is signed metadata. Compute the networks separately
// so inspection and drafting never have to mutate or widen the declaration.
type ReleaseScope = {
  supported?: string[];
  contracts?: Record<string, string>;
};

function networkChoice(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !NETWORKS.has(value.trim())) fail('network_invalid');
  return value.trim();
}

function contractHash(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^(?:0x)?(?!0{40}$)[a-f0-9]{40}$/i.test(value)) return undefined;
  return value.slice(-40).toLowerCase();
}

// Retain only canonical network keys and valid addresses in the manifest
// cache. An absent map is distinct from an explicitly empty or invalid map.
function releaseScope(doc: AppRecord): ReleaseScope {
  const supported = doc.supported_networks ?? doc.supportedNetworks;
  const result: ReleaseScope = {};
  if (doc.supported_networks !== undefined || doc.supportedNetworks !== undefined) {
    result.supported = [...NETWORKS].filter(n => list(supported).includes(n));
  }
  if (doc.contracts !== undefined) {
    result.contracts = {};
    for (const network of NETWORKS) {
      const hash = contractHash(obj(doc.contracts)[network]);
      if (hash) result.contracts[network] = hash;
    }
  }
  return result;
}

function resolveNetworks(app: AppRecord, released: ReleaseScope | undefined, capabilities: AppRecord[]) {
  const supported = appNetworksOf(app).filter(network =>
    !released?.supported || released.supported.includes(network));
  const maps = [app.contracts, released?.contracts].filter(m => m !== undefined).map(obj);
  const capabilityNetworks = Object.fromEntries(capabilities.map(cap => {
    const contract = str(cap.contract, 100);
    // Symbolic contract labels convey no address. A fixed address requires
    // a positive match in every published binding, including for reads.
    const fixed = /^0x|^[a-f0-9]{40}$/i.test(contract);
    const hash = fixed ? contractHash(contract) : undefined;
    const eligible = supported.filter(network =>
      matchesCapabilityNetwork(cap, network) && (!fixed || (hash && maps.length > 0 &&
        maps.every(map => contractHash(map[network]) === hash))));
    return [String(cap.id), eligible];
  })) as Record<string, string[]>;
  return { supported, capabilityNetworks };
}

function unsupportedNetwork(networks: string[]): never {
  const hint = networks.length === 0
    ? 'No published network matches this action.'
    : 'Choose a network explicitly (' + networks.join(', ') + ').';
  return fail('network_not_supported. ' + hint);
}

function safeDefaults(app: AppRecord): AppRecord[] {
  const chain = derivedChain(app);
  return [
    { id: 'open_app', name: 'Open app', description: 'Open the published runtime.', mode: 'read', chain, input_schema: SAFE_DEFAULT_SCHEMA, keywords: ['open', 'launch', 'play'] },
    { id: 'inspect_release', name: 'Inspect release', description: 'Inspect the published release metadata.', mode: 'read', chain, input_schema: SAFE_DEFAULT_SCHEMA, keywords: ['version', 'release', 'metadata'] },
  ];
}

function derivedChain(app: AppRecord): string {
  const networks = appNetworksOf(app);
  const hasN3 = networks.some((network) => network.startsWith('neo-n3-'));
  const hasX = networks.some((network) => network.startsWith('neo-x-'));
  return hasN3 && hasX ? 'both' : hasX ? 'neox' : 'n3';
}

function normalizeCapabilities(raw: unknown, app: AppRecord): { capabilities: AppRecord[]; source: string } {
  if (raw === undefined || raw === null) return { capabilities: safeDefaults(app), source: 'derived-safe-default' };
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_CAPABILITIES) return fail('invalid_intent_capabilities');
  const ids = new Set<string>();
  const capabilities = raw.map((value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('invalid_intent_capabilities');
    const cap = { ...(value as AppRecord) };
    // Older published catalogs used nullable optional metadata fields. They
    // carry no capability semantics, so normalize them away before comparing
    // the catalog declaration with the immutable release manifest.
    for (const key of ['label', 'contract', 'method', 'requiresUserSignature', 'required', 'requiredParams', 'risk']) {
      if (cap[key] === null) delete cap[key];
    }
    if (Object.keys(cap).some((key) => !CAPABILITY_KEYS.has(key))) return fail('invalid_intent_capabilities');
    const rawId = cap.id ?? cap.action;
    const rawMode = cap.mode;
    const rawChain = cap.chain;
    if (typeof rawId !== 'string' || typeof rawMode !== 'string' || (rawChain !== undefined && typeof rawChain !== 'string')) return fail('invalid_intent_capabilities');
    const id = rawId.trim(); const mode = rawMode.trim().toLowerCase(); const declaredChain = (rawChain || '').trim().toLowerCase();
    if (id.length > 96 || mode.length > 16 || declaredChain.length > 16) return fail('invalid_intent_capabilities');
    if (declaredChain && !['n3', 'neox', 'both'].includes(declaredChain)) return fail('invalid_capability_chain');
    const chain = declaredChain || derivedChain(app);
    if (!ACTION.test(id) || ids.has(id) || !['read', 'write'].includes(mode) || !['n3', 'neox', 'both'].includes(chain)) return fail('invalid_intent_capabilities');
    ids.add(id);
    if (cap.name !== undefined && (typeof cap.name !== 'string' || cap.name.trim().length === 0 || cap.name.length > 120)) return fail('invalid_intent_capabilities');
    if (cap.label !== undefined && (typeof cap.label !== 'string' || cap.label.length > 120)) return fail('invalid_intent_capabilities');
    if (cap.description !== undefined && (typeof cap.description !== 'string' || cap.description.length > 600)) return fail('invalid_intent_capabilities');
    if (cap.input_schema !== undefined && (obj(cap.input_schema).type !== 'object' || obj(cap.input_schema).additionalProperties !== false)) return fail('intent_schema_must_be_closed');
    if (cap.networks !== undefined && (!Array.isArray(cap.networks) || cap.networks.length === 0 || cap.networks.length > 4 || cap.networks.some((network) => typeof network !== 'string' || !NETWORKS.has(network)))) return fail('invalid_intent_capabilities');
    if (cap.keywords !== undefined && (!Array.isArray(cap.keywords) || cap.keywords.length > 24 || cap.keywords.some((keyword) => typeof keyword !== 'string' || keyword.length > 80))) return fail('invalid_intent_capabilities');
    for (const key of ['required', 'requiredParams']) {
      if (cap[key] !== undefined && (!Array.isArray(cap[key]) || cap[key].length > 32 || cap[key].some((item) => typeof item !== 'string' || item.length > 80))) return fail('invalid_intent_capabilities');
    }
    for (const key of ['contract', 'method']) {
      if (cap[key] !== undefined && (typeof cap[key] !== 'string' || cap[key].length > 100)) return fail('invalid_intent_capabilities');
    }
    if (cap.requiresUserSignature !== undefined && typeof cap.requiresUserSignature !== 'boolean') return fail('invalid_intent_capabilities');
    if (cap.risk !== undefined && (typeof cap.risk !== 'string' || !['low', 'medium', 'high'].includes(cap.risk))) return fail('invalid_intent_capabilities');
    return { ...cap, id, mode, chain };
  });
  const serialized = JSON.stringify(capabilities);
  if (Buffer.byteLength(serialized) > MAX_CAPABILITY_BYTES) return fail('intent_capabilities_too_large');
  return { capabilities: JSON.parse(serialized) as AppRecord[], source: 'declared' };
}

// Skills are signed, declarative scenario bundles. They may only group
// capabilities already present in the same release; they never add tools,
// permissions, signing authority, or executable code.
function normalizeSkills(raw: unknown, capabilities: AppRecord[]): AppRecord[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 32) return fail('invalid_skills');
  const capabilityIds = new Set(capabilities.map((cap) => str(cap.id, 96)));
  const ids = new Set<string>();
  const keys = new Set(['id', 'name', 'description', 'version', 'capability_ids', 'keywords', 'audience']);
  return raw.map((value) => {
    const skill = obj(value); const id = str(skill.id, 64); const name = str(skill.name, 120); const description = str(skill.description, 600);
    if (!Array.isArray(skill.capability_ids) || skill.capability_ids.some((item) => typeof item !== 'string' || !/^[a-z][a-z0-9._:-]{0,95}$/.test(item))) return fail('invalid_skills');
    const refs = skill.capability_ids as string[];
    if (Object.keys(skill).some((key) => !keys.has(key)) || typeof skill.id !== 'string' || skill.id.length > 64 || typeof skill.name !== 'string' || skill.name.length > 120 || typeof skill.description !== 'string' || skill.description.length > 600 || !/^[a-z][a-z0-9._:-]{0,63}$/.test(id) || ids.has(id) || !name || !description || refs.length < 1 || refs.length > 32 || new Set(refs).size !== refs.length || refs.some((ref) => !ACTION.test(ref) || !capabilityIds.has(ref))) return fail('invalid_skills');
    if (skill.version !== undefined && (typeof skill.version !== 'string' || skill.version.length > 32 || !/^\d+\.\d+\.\d+$/.test(skill.version))) return fail('invalid_skills');
    if (skill.keywords !== undefined && (!Array.isArray(skill.keywords) || skill.keywords.length > 24 || skill.keywords.some((x) => typeof x !== 'string' || x.length > 80))) return fail('invalid_skills');
    if (skill.audience !== undefined && (!Array.isArray(skill.audience) || skill.audience.length > 8 || skill.audience.some((x) => !['user', 'assistant', 'developer'].includes(x)))) return fail('invalid_skills');
    ids.add(id);
    return { id, name, description, capability_ids: [...refs],
      ...(skill.version !== undefined ? { version: str(skill.version, 32) } : {}),
      ...(skill.keywords !== undefined ? { keywords: list(skill.keywords).map((x) => str(x, 80)).slice(0, 24) } : {}),
      ...(skill.audience !== undefined ? { audience: list(skill.audience).map((x) => str(x, 32)).slice(0, 8) } : {}),
    };
  });
}

// Binding validation depends only on the private catalog row. A refreshed
// document gets fresh keys, even if app IDs and versions are unchanged.
type ManifestBinding = { appId: string; version: string; releaseSha256: string; url: string; cacheKey: string };
const bindings = new WeakMap<AppRecord, ManifestBinding>();

function bindingFor(app: AppRecord): ManifestBinding | null {
  const existing = bindings.get(app);
  if (existing) return existing;
  const url = str(app.__manifestUrl, 2048);
  if (!url) return null;
  const appId = appIdOf(app);
  const version = str(app.version, 80);
  const releaseSha256 = publishedDigest(app) ?? '';
  const release = releaseSegments(url);
  if (!release || release.slug !== str(app.slug, 120) || (version && release.version !== version)
    || (releaseSha256 && !(releaseSha256 === release.digest.toLowerCase() || releaseSha256.startsWith(release.digest.toLowerCase())))) {
    throw new AppReleaseError('manifest_release_binding_mismatch');
  }
  const cacheKey = `${appId}|${version}|${releaseSha256}|${url}`;
  const binding = { appId, version, releaseSha256, url, cacheKey };
  bindings.set(app, binding);
  return binding;
}

async function manifestFor(app: AppRecord, cache: ManifestCache): Promise<AppRecord | null> {
  const now = cacheTime();
  pruneManifests(cache, now);
  const binding = bindingFor(app);
  if (!binding) return null;
  const { appId, version, releaseSha256, url, cacheKey } = binding;
  const previous = cache.completed.get(cacheKey);
  if (previous && previous.expiresAt > now) return previous.manifest;
  if (previous) cache.completed.delete(cacheKey);
  const pending = cache.pending.get(cacheKey);
  if (pending) return pending;
  const request = fetchManifest(url, appId, version, releaseSha256).catch((error: unknown) => {
    if (error instanceof AppReleaseError) throw error;
    throw new AppReleaseError('manifest_unavailable');
  });
  cache.pending.set(cacheKey, request);
  try {
    const manifest = await request;
    // A previous revision can still finish while the new one is loading.
    // Enforce the limit at completion, including a burst of parallel reads.
    const completedAt = cacheTime();
    if (cache !== manifestCache) return manifest;
    pruneManifests(cache, completedAt);
    if (cache.completed.size >= MAX_COMPLETED_MANIFESTS) {
      const oldest = cache.completed.keys().next();
      if (!oldest.done) cache.completed.delete(oldest.value);
    }
    const expiresAt = completedAt + MANIFEST_TTL_MS;
    cache.completed.set(cacheKey, { manifest, expiresAt });
    cache.nextExpiry = Math.min(cache.nextExpiry, expiresAt);
    return manifest;
  } finally {
    cache.pending.delete(cacheKey);
  }
}

// Optional display hints are release declarations only. Never include them
// in a draft, the capability schema, or the decision to sign an operation.
type GameRuntime = { orientation?: 'portrait' | 'landscape' | 'adaptive'; cloudSync?: boolean };
function declaredGameRuntime(manifest: AppRecord): GameRuntime | undefined {
  const orientation = obj(manifest.runtime).orientation;
  const state = obj(manifest.game_state);
  const result: GameRuntime = {};
  if (orientation === 'portrait' || orientation === 'landscape' || orientation === 'adaptive') {
    result.orientation = orientation;
  }
  if (state.version === 1 && typeof state.cloud_sync === 'boolean') result.cloudSync = state.cloud_sync;
  return result.orientation || result.cloudSync !== undefined ? result : undefined;
}

async function fetchManifest(url: string, appId: string, version: string, releaseSha256: string): Promise<AppRecord> {
  const response = await fetch(url, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(6000) });
  if (response.status !== 200 || response.redirected) {
    void response.body?.cancel().catch(() => {});
    throw new AppReleaseError(response.ok ? 'manifest_unavailable' : `manifest_${response.status}`);
  }
  const manifest = obj(await readBoundedJson<unknown>(response, MAX_MANIFEST_BYTES, 'App manifest'));
  // A provider error envelope is not an anonymous release document.
  if (manifest.success === false || ('result' in manifest && Array.isArray(manifest.errors))) {
    throw new AppReleaseError('manifest_unavailable');
  }
  // A matching alias must not mask a contradictory declaration. Compare the
  // original JSON values before caching, without stringifying or truncating.
  const ids = ['id', 'app_id', 'appId'].filter(key => Object.prototype.hasOwnProperty.call(manifest, key));
  if (!ids.length || ids.every(key => manifest[key] == null || manifest[key] === '')) {
    throw new AppReleaseError('manifest_app_id_missing');
  }
  if (ids.some(key => manifest[key] !== appId)) throw new AppReleaseError('manifest_app_id_mismatch');
  const manifestVersion = manifest.version;
  if (manifestVersion == null || manifestVersion === '') throw new AppReleaseError('manifest_version_missing');
  if (typeof manifestVersion !== 'string' || (version && manifestVersion !== version)) {
    throw new AppReleaseError('manifest_version_mismatch');
  }
  if (Object.prototype.hasOwnProperty.call(manifest, 'release_sha256')) {
    const digest = manifest.release_sha256;
    if (typeof digest !== 'string' || !SHA256.test(digest) || (releaseSha256 && digest.toLowerCase() !== releaseSha256)) {
      throw new AppReleaseError('manifest_release_digest_mismatch');
    }
  }
  // The release identity was checked above. Only declaration data is
  // consumed below. Do not keep assets, descriptions or other metadata.
  return {
    id: appId,
    gameRuntime: declaredGameRuntime(manifest),
    scope: releaseScope(manifest),
    capabilities: manifest.intent_capabilities ?? manifest.intentCapabilities ?? manifest.capabilities,
    skills: manifest.skills,
  };
}

// Reuse only a verified pair of catalog and manifest objects. A new object on
// either side forces revalidation, even if the app ID and version are unchanged.
const checkedDeclarations = new WeakMap<AppRecord, WeakMap<AppRecord, string>>();

type Declaration = {
  capabilities: AppRecord[]; skills: AppRecord[]; source: string; gameRuntime?: GameRuntime;
  supported: string[];
  capabilityNetworks: Record<string, string[]>;
};

async function capabilitiesOf(app: AppRecord, cache: ManifestCache): Promise<Declaration> {
  const catalogRaw = app.intent_capabilities ?? app.intentCapabilities ?? app.capabilities;
  const manifest = await manifestFor(app, cache);
  const checked = manifest && checkedDeclarations.get(app)?.get(manifest);
  if (checked) return JSON.parse(checked);
  // Copy the two scalar fields for this caller. A cache hit may be shared
  // across concurrent requests, and the response is mutable by its consumer.
  const display = appKindOf(app) === 'minigames' && manifest?.gameRuntime
    ? { gameRuntime: { ...obj(manifest.gameRuntime) } } : {};
  const manifestRaw = manifest?.capabilities;
  const scope = manifest?.scope as ReleaseScope | undefined;
  // Each normalization validates and detaches the schema. Reuse that result
  // for skill checks, release comparison and the caller's copy.
  const catalogResult = normalizeCapabilities(catalogRaw, app);
  const catalogSkills = normalizeSkills(app.skills, catalogResult.capabilities);
  const manifestResult = catalogRaw === undefined && manifestRaw === undefined
    ? catalogResult : normalizeCapabilities(manifestRaw, app);
  const manifestSkills = normalizeSkills(manifest?.skills, manifestResult.capabilities);
  if (manifest && catalogRaw !== undefined && manifestRaw !== undefined) {
    if (canonicalIntentJson(catalogResult.capabilities) !== canonicalIntentJson(manifestResult.capabilities)) {
      throw new AppReleaseError('manifest_capabilities_mismatch');
    }
    if (canonicalIntentJson(catalogSkills) !== canonicalIntentJson(manifestSkills)) throw new AppReleaseError('manifest_skills_mismatch');
  }
  if (manifest && manifestRaw !== undefined) {
    const result = {
      ...manifestResult, ...display, skills: manifestSkills,
      ...resolveNetworks(app, scope, manifestResult.capabilities),
    };
    // Keep a detached snapshot so in-process callers can edit their own copy.
    const snapshot = JSON.stringify(result);
    if (Buffer.byteLength(snapshot) <= MAX_CAPABILITY_BYTES) {
      checkedDeclarations.set(app, new WeakMap([[manifest, snapshot]]));
    }
    return result;
  }
  return {
    ...catalogResult, ...display, skills: catalogRaw === undefined ? [] : catalogSkills,
    ...resolveNetworks(app, scope, catalogResult.capabilities),
  };
}

// Preview evidence may only inherit the published, complete package digest.
// A catalog digest, URL prefix or failed manifest cannot identify a reissue.
function publishedDigest(app: AppRecord): string | undefined {
  return typeof app.release_sha256 === 'string' ? app.release_sha256 : undefined;
}

function catalogMetaFor(app: AppRecord, catalogs: CatalogDocument[]): Record<string, unknown> {
  const catalog = catalogs.find((candidate) => candidate.kind === appKindOf(app));
  return { kind: appKindOf(app), url: catalog?.url || null, revision: catalog?.revision || null, digest: catalog?.digest || null, releaseSha256: publishedDigest(app) ?? null };
}

function normalizeInput(input: AppRecord): { appId: string; action?: string; network?: string; params: AppRecord; walletAddress?: string } {
  const rawAppId = String(input.appId ?? '').trim(); if (rawAppId.length > 200) fail('app_id_invalid');
  const appId = rawAppId; if (!APP_ID.test(appId)) fail('app_id_invalid');
  const rawAction = input.action === undefined ? undefined : String(input.action).trim(); if (rawAction !== undefined && rawAction.length > 96) fail('action_invalid');
  const action = rawAction; if (action !== undefined && !ACTION.test(action)) fail('action_invalid');
  const network = networkChoice(input.network);
  const params = snapshotIntentParams(input.params); const walletAddress = input.walletAddress === undefined ? undefined : str(input.walletAddress, 128);
  return { appId, action, network, params, walletAddress };
}

// The cache follows the lifetime of each validated catalog revision. Never
// cache output rows: SDK callers can mutate them after dispatch.
const searchFields = new WeakMap<AppRecord, { id: string; slug: string; names: string[]; text: string; multiline: string[] }>();
const LANGUAGES = ['', '_zh', '_fr', '_ja', '_ko'];

function catalogRank(app: AppRecord, query: string): number {
  let fields = searchFields.get(app);
  if (!fields) {
    const manifest = obj(app.manifest);
    const fold = (value: unknown) => typeof value === 'string' ? str(value, 800).normalize('NFC').toLowerCase() : '';
    const localized = (key: string) => LANGUAGES.map(suffix => fold(app[key + suffix] ?? manifest[key + suffix])).filter(Boolean);
    const id = fold(appIdOf(app));
    const slug = fold(app.slug);
    const names = localized('name');
    const values = [id, slug, ...names, fold(app.category), ...localized('description'), ...list(app.tags).map(fold)];
    fields = { id, slug, names, text: values.join('\n'), multiline: values.filter(value => value.includes('\n')) };
    searchFields.set(app, fields);
  }
  if (!fields.text.includes(query)) return -1;
  // Preserve literal multiline terms without matching across field boundaries.
  if (query.includes('\n') && !fields.multiline.some(value => value.includes(query))) return -1;
  if (query === fields.id) return 0;
  if (query === fields.slug) return 1;
  return fields.names.includes(query) ? 2 : 3;
}

function discoveryRow(app: AppRecord, paged: boolean) {
  const row: AppRecord = {
    appId: appIdOf(app), kind: appKindOf(app), name: str(app.name) || appIdOf(app),
    description: str(app.description), version: str(app.version) || null,
    category: str(app.category) || 'utility', supportedNetworks: appNetworksOf(app).slice(),
    capabilityCount: Array.isArray(app.intent_capabilities) ? app.intent_capabilities.length : null,
    skillCount: Array.isArray(app.skills) ? app.skills.length : null,
    capabilitySource: Array.isArray(app.intent_capabilities)
      ? str(app.intent_capability_source, 64) || 'declared' : 'deferred-manifest-or-safe-default',
  };
  // Keep legacy full-catalog payloads unchanged.
  const releaseSha256 = paged ? publishedDigest(app) : undefined;
  if (releaseSha256) row.releaseSha256 = releaseSha256;
  return row;
}

// Match once per catalog revision, then page over the ordered matches.
// Single-kind arrays and the combined array have separate lifetimes. A
// successful 304 keeps them, while a new publication gets a new array.
// Store only a bounded set of filter digests and internal row references.
const filteredRows = new WeakMap<AppRecord[], Map<string, AppRecord[]>>();
const MAX_CATALOG_FILTERS = 16;

function selectApps(apps: AppRecord[], query: string, category: string, network?: string): AppRecord[] {
  if (!query && !category && !network) return apps;
  let filters = filteredRows.get(apps);
  if (!filters) {
    filters = new Map();
    filteredRows.set(apps, filters);
  }
  const key = createHash('sha256').update(JSON.stringify([query, category, network])).digest('hex');
  let matches = filters.get(key);
  if (matches) {
    filters.delete(key);
  } else {
    // Rank exact identities before paging. Retain catalog order within each
    // group, including all non-exact matches and unqueried lists.
    const groups: AppRecord[][] = [[], [], [], []];
    for (const app of apps) {
      if (category && str(app.category, 80).toLowerCase() !== category) continue;
      if (network && !appNetworksOf(app).includes(network)) continue;
      const rank = query ? catalogRank(app, query) : 0;
      if (rank >= 0) groups[rank].push(app);
    }
    matches = query ? groups[0].concat(groups[1], groups[2], groups[3]) : groups[0];
    if (filters.size >= MAX_CATALOG_FILTERS) {
      const oldest = filters.keys().next();
      if (!oldest.done) filters.delete(oldest.value);
    }
  }
  filters.set(key, matches);
  return matches;
}

async function listApps(input: AppRecord): Promise<Record<string, unknown>> {
  const { kind } = input;
  if (kind !== undefined && kind !== 'miniapps' && kind !== 'minigames') fail('catalog_kind_invalid');
  const network = networkChoice(input.network);
  const query = str(input.query, 120).normalize('NFC').toLowerCase();
  const category = str(input.category, 80).toLowerCase();
  const paged = input.limit !== undefined || input.offset !== undefined;
  const limit = input.limit === undefined ? 20 : input.limit;
  const offset = input.offset === undefined ? 0 : input.offset;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 50) fail('catalog_limit_invalid');
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > 4000) fail('catalog_offset_invalid');

  // An explicit kind is independent of the other catalog's availability.
  const single = kind ? await loadCatalog(kind) : null;
  const { apps, catalogs } = single ? { apps: single.apps, catalogs: [single] } : await loadApps();
  const selected = selectApps(apps, query, category, network);
  const count = selected.length;
  const end = paged ? Math.min(count, offset + limit) : count;
  const rows: ReturnType<typeof discoveryRow>[] = [];
  for (let i = offset; i < end; i++) rows.push(discoveryRow(selected[i], paged));
  return {
    schemaVersion: 1, intentSchemaVersion: 'neoos.intent-capabilities/v1', skillSchemaVersion: 'neoos.skill-manifest/v1',
    count, ...(paged ? { offset, limit, nextOffset: offset + rows.length < count ? offset + rows.length : null } : {}),
    catalogs: catalogs.map(({ kind, revision, digest }) => ({ kind, revision, digest })),
    apps: rows,
  };
}

function targetedCapabilities(app: AppRecord, cache: ManifestCache) {
  return capabilitiesOf(app, cache).catch((error: unknown) => {
    if (!(error instanceof AppReleaseError)) throw error;
    // A rejected manifest may be missing or belong to another title. Use
    // only the already validated, active catalog record for a preview link.
    const releaseSha256 = publishedDigest(app);
    throw new AppReleaseError(error.message, {
      appId: appIdOf(app), kind: appKindOf(app), name: str(app.name, 120) || appIdOf(app), version: str(app.version, 64),
      ...(releaseSha256 && { releaseSha256 }),
    });
  });
}

const SKILL_CONCURRENCY = 4;
const MAX_SKILL_FAILURES = 20;
const SKILL_FAILURE_CODES = new Set([
  'invalid_skills', 'invalid_intent_capabilities', 'invalid_capability_chain', 'intent_capabilities_too_large',
]);

function skillFailureCode(error: unknown): string {
  const code = error instanceof Error ? error.message : '';
  return AppReleaseError.isDeclarationIssue(code) || SKILL_FAILURE_CODES.has(code) || /^manifest_[45]\d{2}$/.test(code)
    ? code : 'manifest_unavailable';
}

type SkillDeclaration = { skills: AppRecord[]; source: string; networks: string[][] };

function skillDeclaration(result: Declaration): SkillDeclaration {
  const { skills, source, supported, capabilityNetworks } = result;
  const networks = skills.map(skill => supported.filter(network =>
    (skill.capability_ids as string[]).every(id => capabilityNetworks[id].includes(network))));
  return { skills, source, networks };
}
type SkillScan = (SkillDeclaration | string)[];

// A batch may have several callers with different filters. Retain only
// the normalized skills and never expose a shared nested array to callers.
function skillRows(app: AppRecord, catalogs: CatalogDocument[], query: string, result: SkillDeclaration, network?: string) {
  const rows: AppRecord[] = [];
  for (const [i, skill] of result.skills.entries()) {
    if (network && !result.networks[i].includes(network)) continue;
    if (query && ![skill.id, skill.name, skill.description, ...list(skill.keywords)]
      .map(value => str(value)).join(' ').toLowerCase().includes(query)) continue;
    rows.push({
      appId: appIdOf(app), kind: appKindOf(app), appName: str(app.name) || appIdOf(app),
      version: str(app.version) || null, skill: structuredClone(skill), capabilitySource: result.source,
      supportedNetworks: result.networks[i].slice(),
      provenance: catalogMetaFor(app, catalogs),
    });
  }
  return rows;
}

async function scanSkills(apps: AppRecord[], cache: ManifestCache): Promise<SkillScan> {
  const results: SkillScan = new Array(apps.length);
  let next = 0;
  async function worker() {
    while (next < apps.length) {
      const index = next++;
      try {
        results[index] = skillDeclaration(await capabilitiesOf(apps[index], cache));
      } catch (error) {
        results[index] = skillFailureCode(error);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(SKILL_CONCURRENCY, apps.length) }, worker));

  return results;
}

// Join only in-flight work for this exact pair and generation. An arriving
// search after the earliest manifest expiry must start a fresh scan, even
// if the catalogs were revalidated by 304. Single-app reads never queue
// behind the batch. No completed failures or query strings are retained.
async function sharedSkillScan(pair: CatalogPair, cache: ManifestCache): Promise<SkillScan> {
  const now = cacheTime();
  pruneManifests(cache, now);
  const prior = cache.skillScans.get(pair);
  if (prior && now < prior.until) return prior.request;
  const until = Math.min(cache.nextExpiry, now + MANIFEST_TTL_MS);
  const request = scanSkills(pair.apps, cache);
  cache.skillScans.set(pair, { request, until });
  try {
    return await request;
  } finally {
    if (cache.skillScans.get(pair)?.request === request) cache.skillScans.delete(pair);
  }
}

async function listSkills(input: AppRecord, cache: ManifestCache) {
  const network = networkChoice(input.network);
  const query = str(input.query, 120).toLowerCase();
  const base = {
    schemaVersion: 1, skillSchemaVersion: 'neoos.skill-manifest/v1',
    readOnly: true, canSign: false, canBroadcast: false,
  };
  if (input.appId !== undefined) {
    const id = typeof input.appId === 'string' ? input.appId.trim() : '';
    if (!APP_ID.test(id)) fail('app_id_invalid');
    const { app, catalogs } = await findApp(id);
    const result = skillDeclaration(await targetedCapabilities(app, cache));
    const skills = skillRows(app, catalogs, query, result, network);
    return { ...base, count: skills.length, skills };
  }

  // Catalog validation stays all-or-nothing. Report only per-app failures
  // as incomplete discovery, preserving publication order for every query.
  const pair = await loadApps();
  const { apps, catalogs } = pair;
  const results = await sharedSkillScan(pair, cache);
  const skills: AppRecord[] = [];
  const failures: AppRecord[] = [];
  let failedAppCount = 0;
  for (const [index, result] of results.entries()) {
    if (typeof result !== 'string') {
      if (result.skills.length) skills.push(...skillRows(apps[index], catalogs, query, result, network));
      continue;
    }
    failedAppCount++;
    if (failures.length < MAX_SKILL_FAILURES) {
      const app = apps[index];
      failures.push({ appId: appIdOf(app), kind: appKindOf(app), code: result });
    }
  }
  return {
    ...base, count: skills.length, skills, partial: failedAppCount > 0,
    scannedAppCount: apps.length, failedAppCount, failures,
    failuresTruncated: failedAppCount > failures.length,
  };
}

export const APP_INTENT_TOOLS = new Set(['list_apps', 'list_skills', 'get_app_capabilities', 'draft_app_intent']);

export async function dispatchAppIntentTool(name: string, input: AppRecord): Promise<Record<string, unknown>> {
  if (!APP_INTENT_TOOLS.has(name)) fail('unknown_app_intent_tool');
  if (name === 'list_apps') return listApps(input);

  cacheTime();
  const cache = manifestCache;
  if (name === 'list_skills') return listSkills(input, cache);

  const normalized = normalizeInput(input);
  const { app, catalogs } = await findApp(normalized.appId);
  const capabilityResult = await targetedCapabilities(app, cache);
  const { capabilities, supported: releaseNetworks, capabilityNetworks } = capabilityResult;
  const appNetworks = appNetworksOf(app);
  if (name === 'get_app_capabilities') {
    const requested = normalized.network;
    const appSupported = requested !== undefined && releaseNetworks.includes(requested);
    return {
      schemaVersion: 1, intentSchemaVersion: 'neoos.intent-capabilities/v1', skillSchemaVersion: 'neoos.skill-manifest/v1',
      appId: normalized.appId, kind: appKindOf(app), appName: str(app.name) || normalized.appId, version: str(app.version) || null,
      supportedNetworks: appNetworks.slice(), capabilityNetworks,
      ...(capabilityResult.gameRuntime && { gameRuntime: capabilityResult.gameRuntime }),
      ...(requested && { networkScope: {
        network: requested, appSupported,
        capabilityIds: appSupported ? capabilities.filter(cap => capabilityNetworks[String(cap.id)].includes(requested)).map(cap => cap.id) : [],
      } }),
      capabilities, skills: capabilityResult.skills, capabilitySource: capabilityResult.source,
      provenance: catalogMetaFor(app, catalogs), transactionsEnabled: obj(app.platform).transactions ?? null,
      readOnly: true, canSign: false, canBroadcast: false,
    };
  }
  if (!normalized.action) fail('action_required');
  // Contract methods can be shared by actions with different network bindings.
  let capability = capabilities.find(candidate => candidate.id === normalized.action);
  if (!capability) {
    const aliases = capabilities.filter(candidate => str(candidate.method, 100) === normalized.action);
    if (aliases.length > 1) fail('action_ambiguous. Choose a declared action ID.');
    capability = aliases[0];
    if (!capability) fail('action_not_declared');
  }
  if (!['n3', 'neox', 'both'].includes(str(capability.chain, 16))) fail('invalid_capability_chain');
  const supported = capabilityNetworks[String(capability.id)];
  const requiresSignature = capability.mode === 'write' || capability.requiresUserSignature === true;
  const selection = normalized.network || str(app.default_network ?? app.defaultNetwork);
  if (!selection && requiresSignature && appNetworks.length > 1 && supported.length) {
    fail('network_required. Choose a network explicitly (' + supported.join(', ') + ').');
  }
  const network = selection || supported[0];
  if (!network || !supported.includes(network)) unsupportedNetwork(supported);
  const { missing, errors } = validateIntentParams(capability, normalized.params);
  if (!errors.length && appKindOf(app) === 'miniapps' && appIdOf(app) === 'miniapp-neo-swap') {
    const error = validateSwapPrefill(app, capability.id, normalized.params);
    if (error) errors.push(error);
  }
  if (requiresSignature && obj(app.platform).transactions !== undefined && obj(app.platform).transactions !== true) errors.push({ code: 'transactions_disabled', field: 'action', message: 'This app has not enabled transactions.' });
  if (requiresSignature && !normalized.walletAddress) errors.push({ code: 'wallet_required', field: 'walletAddress', message: 'Connect a wallet before reviewing a write intent.' });
  const validation = { valid: errors.length === 0, missing, errors }; const isOpen = normalized.action === 'open' || normalized.action === 'open_app';
  const intentBase = { schemaVersion: 1, intentSchemaVersion: 'neoos.intent-capabilities/v1', kind: 'neoos.app.intent', appId: normalized.appId, appKind: appKindOf(app), appName: str(app.name) || normalized.appId, appVersion: str(app.version) || null, action: normalized.action, params: normalized.params, network, walletAddress: normalized.walletAddress || null, capability: { id: str(capability.id ?? capability.action, 96), name: str(capability.name ?? capability.label, 120) || str(capability.id ?? capability.action, 96), mode: requiresSignature ? 'write' : 'read' }, capabilitySource: capabilityResult.source, provenance: catalogMetaFor(app, catalogs), validation, execution: isOpen ? 'open_app' : requiresSignature ? 'requires_user_confirmation' : 'requires_app_review', requiresUserReview: true, requiresUserSignature: requiresSignature, canSign: false, canBroadcast: false, transaction: null, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(), status: validation.valid ? 'draft' : 'needs_clarification' };
  const fingerprint = { ...intentBase }; delete (fingerprint as Record<string, unknown>).createdAt; delete (fingerprint as Record<string, unknown>).expiresAt;
  return { ...intentBase, intentId: `intent_${canonicalHash(fingerprint)}` };
}

export function clearAppIntentCatalogCache(): void {
  pendingCatalogs.clear();
  cachedCatalogs = new Map();
  manifestCache = createManifestCache();
  lastCacheTime = -Infinity;
}
