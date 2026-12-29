/**
 * Shared by the HTTP adapters: timeout, retry and request errors that are safe to log. Node's
 * fetch quotes URLs and header values (password and API key included) in its errors.
 */

/**
 * Sets a property that keeps a key or URL password out of logs. It is a non-enumerable getter:
 * Bun.inspect prints hidden values but not what a getter returns. Not a `#` field, which throws
 * when the instance is wrapped in a Proxy. Declare the field with `declare`, or the class defines
 * an enumerable one.
 */
export function defineHidden(target: object, name: string, value: unknown): void {
  Object.defineProperty(target, name, { get: () => value });
}

export interface RetryRules {
  maxRetries: number;
  baseDelayMs: number;
  retryable: (err: unknown) => boolean;
  /** The caller's signal: nothing is retried once it aborted. */
  signal?: AbortSignal;
}

/** True for rate limits (429), server errors (5xx), network errors and, unless off, timeouts. */
export function isTransient(
  err: unknown,
  ApiError: new (status: number, body: string) => Error & { readonly status: number },
  timeouts = true,
): boolean {
  if (err instanceof ApiError) return err.status === 429 || err.status >= 500;
  // Network failures surface as TypeError; aborted (timed-out) requests as AbortError.
  const name = (err as { name?: string } | null | undefined)?.name;
  return name === "TypeError" || (timeouts && name === "AbortError");
}

/** Run `attempt`, retrying what `retryable` accepts, with exponential backoff. */
export async function withRetry<T>(rules: RetryRules, attempt: () => Promise<T>): Promise<T> {
  for (let tried = 0; ; tried++) {
    try {
      return await attempt();
    } catch (err) {
      if (rules.signal?.aborted) throw err;
      if (tried >= rules.maxRetries || !rules.retryable(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, rules.baseDelayMs * 2 ** tried));
      // The caller may abort during the backoff; don't start another request after that.
      if (rules.signal?.aborted) throw err;
    }
  }
}

/** Run `work` with a signal that aborts after `timeoutMs` (0 disables) or with the caller's. */
export async function withTimeout<T>(
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const onCallerAbort = () => controller.abort();
  if (callerSignal?.aborted) controller.abort();
  else callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  try {
    return await work(controller.signal);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
  }
}

/** Reads at most `limit` bytes of a response body and cancels the rest. */
export async function readCapped(
  res: Response,
  limit: number,
): Promise<{ text: string; truncated: boolean }> {
  const reader = res.body?.getReader?.();
  if (!reader) {
    // No web stream (no body, or a replaced fetch): nothing to cancel.
    const all = await res.text();
    return { text: all.slice(0, limit), truncated: all.length > limit };
  }
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { text: text + decoder.decode(), truncated: false };
    if (value.byteLength > limit - size) {
      void reader.cancel().catch(() => {});
      text += decoder.decode(value.subarray(0, limit - size), { stream: true });
      return { text, truncated: true };
    }
    size += value.byteLength;
    text += decoder.decode(value, { stream: true });
  }
}

/** Some services echo the credential back; it must not reach logs through the error. */
function redact(text: string, apiKey: string | undefined, truncated: boolean): string {
  // fetch strips surrounding whitespace from the header, so the echo is the trimmed key.
  const key = apiKey?.trim();
  if (!apiKey || !key) return text;
  const clean = text.replaceAll(apiKey, "[redacted]").replaceAll(key, "[redacted]");
  if (!truncated) return clean;
  // The cap may have cut an echoed key in half.
  for (let n = Math.min(key.length - 1, clean.length); n > 0; n--) {
    if (clean.endsWith(key.slice(0, n))) return clean.slice(0, -n);
  }
  return clean;
}

export interface PostRequest<T> {
  /** Names the service in error messages. */
  label: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  /** Only used to redact it from error bodies. */
  apiKey?: string;
  signal?: AbortSignal;
  /** The caller's signal, when it is not `signal` itself or has its own abort reason. */
  callerSignal?: AbortSignal;
  redirect?: "error";
  /** Bytes of a non-OK body kept in the error. */
  errorBodyLimit: number;
  apiError: (status: number, body: string) => Error;
  /** Reads a 2xx response. */
  read: (res: Response) => Promise<T>;
}

/** Why fetch may have refused the request before sending it, without quoting either value. */
function inputHint(url: string, apiKey: string | undefined): string {
  if (/[\0\r\n]|[^\0-\xff]/.test(apiKey?.trim() ?? "")) {
    return ": the apiKey has characters not allowed in an HTTP header";
  }
  try {
    const parsed = new URL(url);
    return parsed.username || parsed.password ? ": the baseUrl has a user name or password" : "";
  } catch {
    return ": the baseUrl is not a valid URL";
  }
}

/**
 * Replaces an error from fetch or from reading the body: its message, `cause` and other fields are
 * dropped and only the system error code is kept. The name is kept because retries depend on it.
 */
function safeError(err: unknown, request: PostRequest<unknown>): Error {
  const { label, signal, callerSignal } = request;
  // The caller's own abort reason is theirs: hand it back.
  if (callerSignal?.aborted && err === callerSignal.reason) return err as Error;
  const source = err as {
    name?: string;
    code?: unknown;
    cause?: { code?: unknown; message?: unknown };
  } | null;
  // JSON.parse quotes the text it could not read.
  if (source?.name === "SyntaxError") {
    return new SyntaxError(`${label} response is not valid JSON`);
  }
  // Bun reports a refused redirect as a code, Node as the cause's message.
  if (
    request.redirect === "error" &&
    (source?.code === "UnexpectedRedirect" || source?.cause?.message === "unexpected redirect")
  ) {
    return new Error(`${label} request failed: the server answered with a redirect`);
  }
  if (source?.name === "AbortError" || signal?.aborted) {
    const why = callerSignal?.aborted ? "" : " (timed out)";
    const aborted = new Error(`${label} request aborted${why}`);
    aborted.name = "AbortError";
    return aborted;
  }
  const code = source?.cause?.code ?? source?.code;
  const detail =
    typeof code === "string" && /^[A-Za-z][A-Za-z0-9_]*$/.test(code)
      ? ` (${code})`
      : inputHint(request.url, request.apiKey);
  const message = `${label} request failed${detail}`;
  return source?.name === "TypeError" ? new TypeError(message) : new Error(message);
}

/** A single POST. A non-OK status throws `apiError`; transport failures throw a safe error. */
export async function post<T>(request: PostRequest<T>): Promise<T> {
  const fail = (err: unknown): never => {
    throw safeError(err, request);
  };
  const res = await fetch(request.url, {
    method: "POST",
    headers: request.headers,
    body: request.body,
    signal: request.signal,
    ...(request.redirect ? { redirect: request.redirect } : {}),
  }).catch(fail);
  if (!res.ok) {
    const { text, truncated } = await readCapped(res, request.errorBodyLimit).catch(() => ({
      text: "",
      truncated: false,
    }));
    throw request.apiError(res.status, redact(text, request.apiKey, truncated));
  }
  return await request.read(res).catch(fail);
}

/** An OpenAI-style chat completion. Returns the reply's `content`, unchecked. */
export async function postChat(
  config: { baseUrl: string; model: string; apiKey?: string; maxTokens?: number },
  prompt: { system: string; user: string; responseFormat?: object },
  request: Pick<PostRequest<unknown>, "label" | "signal" | "callerSignal" | "apiError">,
): Promise<unknown> {
  const { baseUrl, model, apiKey, maxTokens } = config;
  const payload = await post({
    ...request,
    url: `${baseUrl}/chat/completions`,
    headers: {
      "Content-Type": "application/json",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
      ...(prompt.responseFormat ? { response_format: prompt.responseFormat } : {}),
      messages: [
        { role: "system", content: prompt.system },
        { role: "user", content: prompt.user },
      ],
    }),
    apiKey,
    errorBodyLimit: 4096,
    read: (res) =>
      res.json() as Promise<{ choices?: Array<{ message?: { content?: unknown } }> } | null>,
  });
  return payload?.choices?.[0]?.message?.content;
}
