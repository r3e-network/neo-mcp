export class ResponseTooLargeError extends Error {
  constructor(label: string, maxBytes: number) {
    super(`${label} response exceeds ${maxBytes} bytes`);
  }
}

/** Limit actual bytes returned by fetch even if the wire length is absent or smaller. */
export async function readBoundedBody(
  response: Response,
  maxBytes: number,
  label: string,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError('maxBytes must be a positive safe integer');
  }

  const contentLength = response.headers?.get?.('content-length');
  if (contentLength && /^\d+$/.test(contentLength) && BigInt(contentLength) > BigInt(maxBytes)) {
    // No more reads are possible. A slow transport cleanup must not hold the caller open.
    void response.body?.cancel().catch(() => undefined);
    throw new ResponseTooLargeError(label, maxBytes);
  }

  if (!response.body) return null;

  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        cancel();
        throw new ResponseTooLargeError(label, maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }

  return Buffer.concat(chunks, totalBytes);
}

export async function readBoundedJson<T>(
  response: Response,
  maxBytes: number,
  label: string,
  signal?: AbortSignal,
  reviver?: (key: string, value: unknown, context?: { source?: string }) => unknown,
): Promise<T> {
  const bytes = await readBoundedBody(response, maxBytes, label, signal);
  if (bytes === null) {
    // Test doubles may expose only json(); native fetch responses use the bounded stream path.
    return await response.json() as T;
  }

  const text = bytes.toString('utf8');
  try {
    return JSON.parse(text, reviver) as T;
  } catch {
    throw new Error(`${label} returned invalid JSON`);
  }
}
