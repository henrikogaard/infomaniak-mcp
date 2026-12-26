import { traceHttpRequest } from "../trace.js";

export interface HttpResponse {
  ok: boolean;
  status: number;
  statusText: string;
  headers?: {
    get(name: string): string | null;
  };
  body?: ReadableStream<Uint8Array> | null;
  json(): Promise<unknown>;
  text(): Promise<string>;
  arrayBuffer?(): Promise<ArrayBuffer>;
}

export interface HttpRequestInit extends RequestInit {
  retryNonIdempotent?: boolean;
  /** A PUT can have side effects, such as sending invitations, even if the resource is unchanged. */
  disableRetry?: boolean;
}

export type HttpFetch = (url: string, init: HttpRequestInit) => Promise<HttpResponse>;

export interface HttpRequestMetrics {
  url: string;
  method: string;
  status?: number;
  durationMs: number;
  attempts: number;
  traceId?: string;
}

export interface ThrottledHttpClientOptions {
  fetch?: HttpFetch;
  maxConcurrent?: number;
  retries?: number;
  retryBaseDelayMs?: number;
  timeoutMs?: number;
  onRequestComplete?: (metrics: HttpRequestMetrics) => void;
}

export interface ReadHttpBodyOptions {
  maxBytes: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface QueueItem<T> {
  run: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

const DEFAULT_MAX_CONCURRENT = 4;
const DEFAULT_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 250;
const DEFAULT_TIMEOUT_MS = 30_000;
const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]);

export class ThrottledHttpClient {
  private readonly fetchImpl: HttpFetch;
  private readonly maxConcurrent: number;
  private readonly retries: number;
  private readonly retryBaseDelayMs: number;
  private readonly timeoutMs: number;
  private readonly onRequestComplete?: (metrics: HttpRequestMetrics) => void;
  private readonly queue: Array<QueueItem<unknown>> = [];
  private active = 0;

  constructor(options: ThrottledHttpClientOptions = {}) {
    this.fetchImpl = options.fetch ?? (fetch as unknown as HttpFetch);
    this.maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT));
    this.retries = Math.max(0, Math.floor(options.retries ?? DEFAULT_RETRIES));
    this.retryBaseDelayMs = Math.max(0, Math.floor(options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS));
    this.timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
    this.onRequestComplete = options.onRequestComplete;
  }

  fetch(url: string, init: HttpRequestInit = {}): Promise<HttpResponse> {
    return this.enqueue(() => this.fetchWithRetry(url, init));
  }

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({ run, resolve: resolve as (value: unknown) => void, reject });
      this.drainQueue();
    });
  }

  private drainQueue(): void {
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      const item = this.queue.shift();
      if (!item) return;
      this.active += 1;
      item.run()
        .then(item.resolve)
        .catch(item.reject)
        .finally(() => {
          this.active -= 1;
          this.drainQueue();
        });
    }
  }

  private async fetchWithRetry(url: string, init: HttpRequestInit): Promise<HttpResponse> {
    const startedAt = Date.now();
    const method = (init.method ?? "GET").toUpperCase();
    let attempts = 0;
    let lastStatus: number | undefined;
    const { retryNonIdempotent, disableRetry, ...fetchInit } = init;

    try {
      for (let attempt = 0; attempt <= this.retries; attempt += 1) {
        attempts = attempt + 1;
        const response = await this.fetchOnce(url, fetchInit);
        lastStatus = response.status;

        if (
          disableRetry ||
          !shouldRetryStatus(method, response.status, retryNonIdempotent === true) ||
          attempt >= this.retries
        ) {
          return response;
        }

        await delay(retryDelayMs(response, attempt, this.retryBaseDelayMs));
      }
    } finally {
      this.onRequestComplete?.({
        url,
        method,
        status: lastStatus,
        durationMs: Date.now() - startedAt,
        attempts,
      });
      traceHttpRequest({
        url,
        method,
        status: lastStatus,
        durationMs: Date.now() - startedAt,
        attempts,
      });
    }

    throw new Error("HTTP retry loop exited unexpectedly.");
  }

  private async fetchOnce(url: string, init: RequestInit): Promise<HttpResponse> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(url, {
        ...init,
        signal: mergeAbortSignals(init.signal, controller.signal),
      });
    } finally {
      clearTimeout(timeout);
    }
  }
}

export function isIdempotentHttpMethod(method: string): boolean {
  return IDEMPOTENT_METHODS.has(method.toUpperCase());
}

export async function readHttpBodyWithLimit(
  response: HttpResponse,
  options: ReadHttpBodyOptions
): Promise<Buffer> {
  const maxBytes = options.maxBytes;
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new Error("Download maxBytes must be a positive number");
  }

  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) {
      controller.abort();
    } else {
      options.signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  let timeout: ReturnType<typeof setTimeout> | undefined;
  if (options.timeoutMs && options.timeoutMs > 0) {
    timeout = setTimeout(() => controller.abort(), options.timeoutMs);
  }

  try {
    if (response.body && typeof response.body.getReader === "function") {
      return await readStreamWithLimit(response.body, maxBytes, controller.signal);
    }
    if (response.arrayBuffer) {
      const buffer = Buffer.from(await abortablePromise(response.arrayBuffer(), controller.signal));
      if (buffer.length > maxBytes) {
        throw new Error(`Download exceeded maximum size of ${maxBytes} bytes`);
      }
      return buffer;
    }
    throw new Error("Download response did not expose binary content.");
  } finally {
    if (timeout) clearTimeout(timeout);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}

function shouldRetryStatus(method: string, status: number, retryNonIdempotent: boolean): boolean {
  if (!isRetryableStatus(status)) return false;
  return retryNonIdempotent || isIdempotentHttpMethod(method);
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function retryDelayMs(response: HttpResponse, attempt: number, baseDelayMs: number): number {
  const retryAfter = response.headers?.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) {
      return Math.max(0, seconds * 1000);
    }
    const timestamp = Date.parse(retryAfter);
    if (!Number.isNaN(timestamp)) {
      return Math.max(0, timestamp - Date.now());
    }
  }
  return baseDelayMs * (2 ** attempt);
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mergeAbortSignals(parent: AbortSignal | null | undefined, timeoutSignal: AbortSignal): AbortSignal {
  if (!parent) return timeoutSignal;
  const anyFactory = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof anyFactory === "function") {
    return anyFactory([parent, timeoutSignal]);
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (parent.aborted || timeoutSignal.aborted) {
    controller.abort();
    return controller.signal;
  }
  parent.addEventListener("abort", abort, { once: true });
  timeoutSignal.addEventListener("abort", abort, { once: true });
  return controller.signal;
}

async function readStreamWithLimit(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal
): Promise<Buffer> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      if (signal.aborted) {
        throw new Error("Download timed out");
      }
      const { done, value } = await abortablePromise(reader.read(), signal);
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`Download exceeded maximum size of ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Reader may already be released after cancel().
    }
  }

  return Buffer.concat(chunks, total);
}

function abortablePromise<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new Error("Download timed out"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("Download timed out"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}
