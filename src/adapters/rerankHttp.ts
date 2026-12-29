import type { RagResult } from "../types.js";
import { post, readCapped, withRetry, withTimeout } from "./httpClient.js";

const ERROR_BODY_LIMIT = 1024;
/** Far above any real score list: it only stops a runaway response from filling memory. */
const RESPONSE_LIMIT = 10 * 1024 * 1024;

/** Settings shared by the HTTP rerankers. */
export interface RerankHttpConfig {
  baseUrl: string;
  apiKey?: string;
  /** Per-request timeout in ms before the request is aborted (default: 5000). Set 0 to disable. */
  timeoutMs?: number;
  /**
   * Max retry attempts after the first try, on 429/5xx/network errors (default: 1). A timeout is
   * not retried: a search is waiting for it.
   */
  maxRetries?: number;
  /** Base delay in ms for exponential backoff between retries (default: 250). */
  retryBaseDelayMs?: number;
}

/** Error carrying the HTTP status of a non-OK rerank API response. */
export class RerankerApiError extends Error {
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`Reranker API error ${status}: ${body}`);
    this.name = "RerankerApiError";
  }
}

/** Error for a 200 response that does not match the expected shape. Non-retryable. */
export class RerankerResponseError extends Error {
  constructor(message: string) {
    super(`Reranker API response error: ${message}`);
    this.name = "RerankerResponseError";
  }
}

/** Retry rate limits (429), server errors (5xx) and network errors, but not timeouts. */
function isRetryableError(err: unknown): boolean {
  if (err instanceof RerankerApiError) return err.status === 429 || err.status >= 500;
  // Network failures surface as TypeError.
  return (err as { name?: string } | null | undefined)?.name === "TypeError";
}

/** Checked before fetching, so that no error has to quote a bad URL. */
function assertUsableUrl(baseUrl: string): void {
  let url: URL | undefined;
  try {
    url = new URL(`${baseUrl}/rerank`);
  } catch {
    url = undefined;
  }
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) {
    throw new Error("Reranker baseUrl must be an http(s) URL without a user name or password");
  }
}

/** A single POST to `<baseUrl>/rerank`, aborted if it exceeds `timeoutMs`. */
async function postOnce(
  config: RerankHttpConfig,
  body: string,
  callerSignal: AbortSignal | undefined,
): Promise<unknown> {
  const answer = await withTimeout(config.timeoutMs ?? 5000, callerSignal, (signal) =>
    post({
      label: "Reranker",
      url: `${config.baseUrl}/rerank`,
      headers: {
        "Content-Type": "application/json",
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body,
      apiKey: config.apiKey,
      signal,
      callerSignal,
      // A redirect would send the query and the document texts to another host.
      redirect: "error",
      errorBodyLimit: ERROR_BODY_LIMIT,
      apiError: (status, text) => new RerankerApiError(status, text),
      read: async (res) => {
        const { text, truncated } = await readCapped(res, RESPONSE_LIMIT);
        return truncated ? null : { payload: JSON.parse(text) as unknown };
      },
    }),
  );
  if (!answer) throw new RerankerResponseError("response is larger than 10 MB");
  return answer.payload;
}

/** POST a rerank request, retrying transient failures until `signal` aborts. */
export async function postRerank(
  config: RerankHttpConfig,
  body: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  // Node's fetch quotes an invalid header value, key included, in its error: refuse it here.
  // (Leading and trailing whitespace is stripped by fetch itself, so it is allowed.)
  if (/[\0\r\n]|[^\0-\xff]/.test(config.apiKey?.trim() ?? "")) {
    throw new Error("Reranker apiKey contains characters not allowed in an HTTP header");
  }
  assertUsableUrl(config.baseUrl);
  const serialized = JSON.stringify(body);
  return withRetry(
    {
      maxRetries: config.maxRetries ?? 1,
      baseDelayMs: config.retryBaseDelayMs ?? 250,
      retryable: isRetryableError,
      signal,
    },
    () => postOnce(config, serialized, signal),
  );
}

/**
 * Scores consecutive slices of at most `size` results in parallel and ranks all of them together:
 * a score belongs to one query-text pair, so scores from different requests compare. Ties keep the
 * input order. If one request fails, the call fails and the other requests are aborted, so that no
 * server keeps working for a rerank that is already lost.
 */
export async function rerankInParts(
  results: RagResult[],
  size: number,
  topN: number,
  score: (part: RagResult[], partIndex: number, signal: AbortSignal) => Promise<RagResult[]>,
): Promise<RagResult[]> {
  const parts: RagResult[][] = [];
  for (let i = 0; i < results.length; i += size) parts.push(results.slice(i, i + size));
  const controller = new AbortController();
  try {
    const scored = await Promise.all(parts.map((part, i) => score(part, i, controller.signal)));
    return scored
      .flat()
      .sort((a, b) => b.score - a.score)
      .slice(0, topN);
  } catch (err) {
    controller.abort();
    throw err;
  }
}

/**
 * Map scored entries back onto their inputs by `index`, best first, cut to `topN`. A bad index or
 * score, or an empty answer, throws rather than silently dropping rows; inputs the service did not
 * score are left out.
 */
export function applyScores(
  results: RagResult[],
  entries: unknown,
  scoreField: string,
  topN: number,
): RagResult[] {
  if (!Array.isArray(entries)) {
    throw new RerankerResponseError("response is missing the results array");
  }
  // Callers never send an empty input, so this would silently turn every match into no results.
  if (entries.length === 0) {
    throw new RerankerResponseError("response scored none of the documents");
  }
  const seen = new Set<number>();
  const scored = entries.map((entry) => {
    const fields = (entry ?? {}) as Record<string, unknown>;
    const { index } = fields;
    const score = fields[scoreField];
    if (typeof index !== "number" || !Number.isInteger(index) || !results[index]) {
      throw new RerankerResponseError(`missing or out-of-range \`index\`: ${String(index)}`);
    }
    if (seen.has(index)) throw new RerankerResponseError(`repeated \`index\`: ${index}`);
    seen.add(index);
    if (typeof score !== "number" || !Number.isFinite(score)) {
      throw new RerankerResponseError(`\`${scoreField}\` is not a finite number: ${String(score)}`);
    }
    return { ...results[index], score };
  });
  return scored.sort((a, b) => b.score - a.score).slice(0, topN);
}
