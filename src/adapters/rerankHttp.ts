import type { RagResult } from "../types.js";

/** Settings shared by the HTTP rerankers. */
export interface RerankHttpConfig {
  baseUrl: string;
  apiKey?: string;
  /** Per-request timeout in ms before the request is aborted (default: 5000). Set 0 to disable. */
  timeoutMs?: number;
  /** Max retry attempts after the first try, on 429/5xx/network/timeout errors (default: 1). */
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

/** Retry rate limits (429), server errors (5xx), network errors and timeouts. */
function isRetryableError(err: unknown): boolean {
  if (err instanceof RerankerApiError) return err.status === 429 || err.status >= 500;
  if (err instanceof RerankerResponseError) return false;
  // Network failures surface as TypeError; aborted (timed-out) requests as AbortError.
  const name = (err as { name?: string } | null | undefined)?.name;
  return name === "AbortError" || name === "TypeError";
}

/**
 * Replaces a transport error: Node's fetch can quote the full URL in its message and `cause`, so
 * only the system error code is kept. The name is kept because retries are decided by it.
 */
function transportError(err: unknown): Error {
  const source = err as { name?: string; code?: unknown; cause?: { code?: unknown } } | null;
  const code = source?.cause?.code ?? source?.code;
  const aborted = source?.name === "AbortError";
  const suffix = typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code) ? ` (${code})` : "";
  const safe = new Error(`Reranker request ${aborted ? "aborted (timed out)" : "failed"}${suffix}`);
  if (aborted) safe.name = "AbortError";
  else if (source?.name === "TypeError") safe.name = "TypeError";
  return safe;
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
async function postOnce(config: RerankHttpConfig, body: unknown): Promise<unknown> {
  const timeoutMs = config.timeoutMs ?? 5000;
  const controller = new AbortController();
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  try {
    const res = await fetch(`${config.baseUrl}/rerank`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      let text = await res.text().catch(() => "");
      // Some services echo the credential back; it must not reach logs through the error.
      // fetch strips surrounding whitespace from the header, so the echo is the trimmed key.
      const key = config.apiKey?.trim();
      if (config.apiKey && key) {
        text = text.replaceAll(config.apiKey, "[redacted]").replaceAll(key, "[redacted]");
      }
      throw new RerankerApiError(res.status, text);
    }
    return await res.json();
  } catch (err) {
    if (err instanceof RerankerApiError || err instanceof SyntaxError) throw err;
    throw transportError(err);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** POST a rerank request, retrying transient failures with exponential backoff. */
export async function postRerank(config: RerankHttpConfig, body: unknown): Promise<unknown> {
  const maxRetries = config.maxRetries ?? 1;
  const baseDelayMs = config.retryBaseDelayMs ?? 250;
  // Node's fetch quotes an invalid header value, key included, in its error: refuse it here.
  // (Leading and trailing whitespace is stripped by fetch itself, so it is allowed.)
  if (/[\0\r\n]|[^\0-\xff]/.test(config.apiKey?.trim() ?? "")) {
    throw new Error("Reranker apiKey contains characters not allowed in an HTTP header");
  }
  assertUsableUrl(config.baseUrl);
  for (let attempt = 0; ; attempt++) {
    try {
      return await postOnce(config, body);
    } catch (err) {
      if (attempt >= maxRetries || !isRetryableError(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * 2 ** attempt));
    }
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
