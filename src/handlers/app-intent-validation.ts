import Ajv, { type AnySchema, type ErrorObject } from 'ajv';
import Ajv2019 from 'ajv/dist/2019';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';

type RecordValue = Record<string, unknown>;
type IntentError = { code: string; field: string; message: string };

// Snapshot before any await; reject values JSON would silently drop or coerce.
export function snapshotIntentParams(value: unknown): RecordValue {
  let nodes = 0;
  function visit(item: unknown, depth: number): unknown {
    if (++nodes > 2048 || depth > 16) throw new Error('params_too_complex');
    if (item === null || typeof item === 'boolean' || typeof item === 'string') return item;
    if (typeof item === 'number' && Number.isFinite(item)) return item;
    if (Array.isArray(item)) return Array.from(item, (entry) => visit(entry, depth + 1));
    if (item && typeof item === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(item))) {
      return Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, visit(entry, depth + 1)]));
    }
    throw new Error('params_must_be_json');
  }
  try {
    const params = value === undefined ? {} : visit(value, 0);
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('params_must_be_object');
    if (Object.keys(params).length > 32 || Buffer.byteLength(JSON.stringify(params)) > 16384) throw new Error('params_too_large');
    return params as RecordValue;
  } catch {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'params must be a bounded JSON object.');
  }
}

function schemaError(error: ErrorObject): IntentError {
  const field = error.keyword === 'required'
    ? `${error.instancePath}/${String(error.params.missingProperty)}`
    : error.instancePath;
  return { code: error.keyword === 'required' ? 'missing_parameter' : 'invalid_parameter', field, message: error.message || 'Parameter does not satisfy input_schema.' };
}

// The signed Neo Swap 1.3.1-rc.12 schema permits any non-empty amount
// string. Match its swapPrefill and quoteMath checks once the declared
// schema has validated the asset enums. Retire this when that release
// leaves the catalog. Later releases own their validation rules.
export function validateSwapPrefill(app: RecordValue, action: unknown, params: RecordValue): IntentError | null {
  if (app.release_sha256 !== '2c39263dcabdb09d5fbe6d4de49f72b8fc06945a9432787f69c810385de4bf82'
    || app.version !== '1.3.1-rc.12'
    || (action !== 'get_swap_quote' && action !== 'swap_tokens')) return null;
  const { from, to, amount } = params;
  const external = (asset: unknown) => asset === 'usdttrc20' || asset === 'usdterc20';
  if (from === to || (external(from) && external(to))) {
    return { code: 'invalid_parameter', field: 'to', message: 'Choose distinct assets with at least one Neo N3 leg.' };
  }
  const decimals = from === 'neo3' ? 0 : from === 'gasn3' ? 8 : 6;
  const text = typeof amount === 'string' && amount.length <= 80 ? amount.trim() : '';
  const digits = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!digits || !/[1-9]/.test(text) || (digits[2]?.length ?? 0) > decimals || text.replace('.', '').length > 40) {
    return { code: 'invalid_parameter', field: 'amount',
      message: decimals === 0 ? 'Enter a positive whole number of NEO with up to 40 digits.'
        : `Enter a positive amount with up to 40 digits and at most ${decimals} decimal places.` };
  }
  return null;
}

// These signed readers also verify an N3 checksum. Their schema describes
// the shape of the account but cannot express that check. Keep these pins
// local to the reviewed releases and remove them when those versions retire.
const accountReaders = new Map<string, [version: string, digest: string]>([
  ['miniapp-wallet-health', ['1.1.2-rc.11', '0d9d4d5c96de725a934167d958d903015e688d3833ea6992cb2cd9079e24e5c3']],
  ['miniapp-profitanchor', ['2.0.1-rc.8', '06dd8139ca09e223d8b95abf32d7e63aed11a4cf077b7c2fac5c4fa7a6107a5b']],
  ['miniapp-profitanchor-admin', ['1.0.1-rc.10', '437696a5c5714a25df7aa9b42f4b4c2a4ff9bf1e99f4f84944c47106919e7818']],
  ['miniapp-trustanchor', ['2.0.1-rc.8', '0d9ae9fad520f0fda9349bf3b5899fd28163b1bb101aa562c0fce141c8b572b6']],
  ['miniapp-trustanchor-admin', ['1.0.1-rc.9', 'dbe7661c955630cad0e1189b876f61aebc19eee0873c97bf127d5e11ddac9227']],
]);

export async function validateReleaseInput(
  appId: string, app: RecordValue, action: unknown, params: RecordValue,
): Promise<IntentError | null> {
  if (appId === 'miniapp-neo-swap') return validateSwapPrefill(app, action, params);
  if (appId === 'miniapp-time-capsule' && action === 'seal_capsule' &&
      app.version === '1.1.4' && app.release_sha256 === '396fcb3f6be34e15e872b34511f60031598cb44d3a3774a1812bca8c771bc168' &&
      typeof params.title === 'string' && params.title.trim().length > 100) {
    // JSON Schema counts Unicode code points. The form uses JS string length.
    return { code: 'invalid_parameter', field: 'title', message: 'The title exceeds the capsule form limit. Shorten it to 100 UTF-16 units or fewer.' };
  }
  const balances = appId === 'miniapp-wallet-health';
  if (action !== (balances ? 'query_balances' : 'query_anchor_stats')) return null;
  const field = balances ? 'accountAddress' : 'walletAddress';
  const address = params[field];
  if (typeof address !== 'string' || !address.startsWith('N')) return null;
  const reader = accountReaders.get(appId);
  if (!reader || app.version !== reader[0] || app.release_sha256 !== reader[1]) return null;

  const { wallet, CONST } = await import('@cityofzion/neon-js');
  try {
    if (wallet.isAddress(address, CONST.DEFAULT_ADDRESS_VERSION)) return null;
  } catch {
    // Invalid address encodings may throw instead of returning false.
  }
  return { code: 'invalid_parameter', field, message: 'Check the Neo N3 account address and its checksum.' };
}

export function validateIntentParams(capability: RecordValue, params: RecordValue): { missing: string[]; errors: IntentError[] } {
  const errors: IntentError[] = [];
  const missing: string[] = [];
  const legacy = capability.requiredParams ?? capability.required;
  if (legacy !== undefined) {
    if (!Array.isArray(legacy) || legacy.some((key) => typeof key !== 'string' || !key)) {
      errors.push({ code: 'invalid_input_schema', field: 'required', message: 'Invalid legacy parameter declaration.' });
    } else {
      for (const key of legacy as string[]) {
        if (!Object.prototype.hasOwnProperty.call(params, key) || params[key] === '') {
          missing.push(key);
          errors.push({ code: 'missing_parameter', field: key, message: `Parameter '${key}' is required.` });
        }
      }
    }
  }
  if (capability.input_schema !== undefined) {
    try {
      const schema = capability.input_schema;
      if (typeof schema !== 'boolean' && (!schema || typeof schema !== 'object' || Array.isArray(schema))) throw new Error('invalid_schema');
      const dialect = typeof schema === 'object' ? (schema as RecordValue).$schema : undefined;
      const Validator = dialect === 'https://json-schema.org/draft/2020-12/schema' ? Ajv2020
        : dialect === 'https://json-schema.org/draft/2019-09/schema' ? Ajv2019 : Ajv;
      const ajv = new Validator({ strict: true, allErrors: false, coerceTypes: false, useDefaults: false, removeAdditional: false, ownProperties: true });
      addFormats(ajv);
      const validate = ajv.compile(schema as AnySchema);
      if (!validate(params)) {
        for (const error of validate.errors || []) {
          errors.push(schemaError(error));
          if (error.keyword === 'required') missing.push(error.instancePath ? `${error.instancePath}/${String(error.params.missingProperty)}` : String(error.params.missingProperty));
        }
      }
    } catch {
      errors.push({ code: 'invalid_input_schema', field: 'input_schema', message: 'The declared input schema is invalid or unsupported.' });
    }
  }
  return { missing: [...new Set(missing)], errors };
}

export function canonicalIntentJson(value: unknown): string {
  function sorted(item: unknown): unknown {
    if (Array.isArray(item)) return item.map(sorted);
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, entry]) => [key, sorted(entry)]));
    return item;
  }
  return JSON.stringify(sorted(value));
}
