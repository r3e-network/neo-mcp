import { checkExplorerCancellation } from '../contracts/explorer-read';

// Restrict sharing to public MCP reads. Account writes, polling, retries
// and subsequent status checks must always be able to see a newer result.
// The selected service owns its RPC and deadline, never a caller's signal.
type PendingRead<T = unknown> = { result: Promise<T>; subscribers: number };
const pending = new WeakMap<object, Map<string, PendingRead>>();

// A flight also identifies the exact observation for subsequent reads.
// Only simultaneously pending calls can acquire the same object.
export function beginPublicRead<T>(service: object, key: string, start: () => Promise<T>): Readonly<PendingRead<T>> {
  checkExplorerCancellation();
  let pool = pending.get(service);
  if (!pool) {
    pool = new Map();
    pending.set(service, pool);
  }
  const shared = pool.get(key);
  if (shared && shared.subscribers < 64) {
    shared.subscribers++;
    // The service and operation-specific key identify the result type.
    return shared as PendingRead<T>;
  }
  const result = start();
  const flight = { result, subscribers: 1 };
  if (!shared && pool.size < 128) {
    pool.set(key, flight);
    const clear = () => pool.delete(key);
    // Keep the original promise so the two follow-up reads can start as
    // soon as inclusion is known, even when the first lookup was shared.
    void result.then(clear, clear);
  }
  return flight;
}

export function readOnce<T>(service: object, key: string, start: () => Promise<T>, copyOnJoin = false): Promise<T> {
  const { result, subscribers } = beginPublicRead(service, key, start);
  return copyOnJoin && subscribers > 1 ? result.then(value => structuredClone(value)) : result;
}
