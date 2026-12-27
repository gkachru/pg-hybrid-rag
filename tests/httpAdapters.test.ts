/** Behavior shared by the five HTTP adapters: what may reach an error, a log or another host. */
import { afterEach, describe, expect, it, mock } from "bun:test";
import { inspect } from "node:util";
import { CohereCompatibleReranker } from "../src/adapters/CohereCompatibleReranker.js";
import { LlamaCppReranker } from "../src/adapters/LlamaCppReranker.js";
import { OpenAiCompatibleEmbedder } from "../src/adapters/OpenAiCompatibleEmbedder.js";
import { OpenAiCompatibleFilterModel } from "../src/adapters/OpenAiCompatibleFilterModel.js";
import { OpenAiCompatibleTranslator } from "../src/adapters/OpenAiCompatibleTranslator.js";
import { RerankerApiError, RerankerResponseError } from "../src/adapters/rerankHttp.js";
import { TeiReranker } from "../src/adapters/TeiReranker.js";
import type { RagResult } from "../src/types.js";

const realFetch = globalThis.fetch;
const servers: Array<{ stop(force?: boolean): unknown }> = [];
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const server of servers.splice(0)) server.stop(true);
});

const KEY = "FAKEKEY-0123456789abcdef";
const docs: RagResult[] = [
  {
    content: "a",
    sourceType: "article",
    sourceId: "1",
    score: 0.1,
    metadata: {},
    attributes: [],
    chunkIndex: "0",
  },
];

interface Settings {
  baseUrl?: string;
  apiKey?: string;
}
const settings = (over: Settings) => ({
  baseUrl: "http://service.test/v1",
  apiKey: KEY,
  model: "m",
  maxRetries: 0,
  ...over,
});

/** Each adapter, with one call that makes it send a request. */
const existing = [
  {
    name: "embedder",
    make: (o: Settings = {}) => new OpenAiCompatibleEmbedder(settings(o)),
    call: (o: Settings = {}) => new OpenAiCompatibleEmbedder(settings(o)).embedQuery("q"),
  },
  {
    name: "translator",
    make: (o: Settings = {}) => new OpenAiCompatibleTranslator(settings(o)),
    call: (o: Settings = {}) =>
      new OpenAiCompatibleTranslator(settings(o)).translate("q", {
        tenantId: "t",
        from: null,
        to: "en",
      }),
  },
  {
    name: "filter model",
    make: (o: Settings = {}) => new OpenAiCompatibleFilterModel(settings(o)),
    call: (o: Settings = {}) =>
      new OpenAiCompatibleFilterModel(settings(o)).generateFilter(
        "q",
        { keys: [] },
        { tenantId: "t" },
      ),
  },
];
const rerankers = [
  {
    name: "Cohere reranker",
    make: (o: Settings = {}) => new CohereCompatibleReranker(settings(o)),
  },
  { name: "TEI reranker", make: (o: Settings = {}) => new TeiReranker(settings(o)) },
  { name: "llama.cpp reranker", make: (o: Settings = {}) => new LlamaCppReranker(settings(o)) },
];

function answer(make: () => Response): void {
  globalThis.fetch = mock(async () => make()) as unknown as typeof fetch;
}

/** A body of `total` bytes in 1 KB pieces that records how far it was read. */
function bigBody(total: number, prefix = "") {
  const state = { sent: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.sent >= total) return controller.close();
      const chunk = state.sent === 0 ? prefix.padEnd(1024, "x") : "x".repeat(1024);
      state.sent += chunk.length;
      controller.enqueue(new TextEncoder().encode(chunk));
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { state, stream };
}

/** Everything a logger could print about an error. */
const printed = (err: unknown) =>
  `${inspect(err, { depth: 8 })}\n${String((err as Error).message)}\n${String((err as Error).cause)}`;

const caught = (p: Promise<unknown>): Promise<Error> =>
  p.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e) => e as Error,
  );

describe.each(existing)("$name errors", ({ call }) => {
  // Messages Node's fetch really produces for these mistakes.
  const nodeErrors = [
    `Headers.append: "Bearer FAKEKEY-a\nFAKEKEY-b" is an invalid header value.`,
    "Request cannot be constructed from a URL that includes credentials: http://u:FAKEPASS@h/v1",
    "Failed to parse URL from FAKEPASS not a url",
  ];

  it("drops the message and cause of a fetch error, keeping its retry class", async () => {
    for (const message of nodeErrors) {
      globalThis.fetch = mock(async () => {
        throw new TypeError(message, { cause: new Error(message) });
      }) as unknown as typeof fetch;
      const err = await caught(call());
      expect(err.name).toBe("TypeError");
      expect(err.cause).toBeUndefined();
      expect(printed(err)).not.toContain("FAKE");
    }
  });

  it("redacts a key echoed in an error body", async () => {
    answer(() => new Response(`bad key ${KEY} (${KEY})`, { status: 401 }));
    const err = await caught(call());
    expect(err.message).toContain("bad key [redacted] ([redacted])");
    expect(printed(err)).not.toContain(KEY);
  });

  it("keeps only the start of a large error body, without half a key, and cancels it", async () => {
    // The key sits across the 4 KB cap.
    const body = `${"y".repeat(4096 - 10)}${KEY}`;
    const { state, stream } = bigBody(1_000_000, body);
    answer(() => new Response(stream, { status: 400 }));
    const err = await caught(call());
    expect(err.message.length).toBeLessThan(4200);
    expect(err.message).toContain("yyyy");
    expect(err.message).not.toContain("FAKEKEY");
    expect(state.cancelled).toBe(true);
    expect(state.sent).toBeLessThan(20_000);
  });

  it("does not quote a 200 body that is not JSON", async () => {
    answer(() => new Response(KEY.replaceAll("-", "_")));
    const err = await caught(call({ apiKey: KEY.replaceAll("-", "_") }));
    expect(err.name).toBe("SyntaxError");
    expect(printed(err)).not.toContain("FAKEKEY");
  });
});

it("translator rejects with the caller's own abort reason", async () => {
  const controller = new AbortController();
  const reason = new Error("deadline");
  controller.abort(reason);
  const translator = new OpenAiCompatibleTranslator(settings({ baseUrl: "http://127.0.0.1:1" }));
  const ctx = { tenantId: "t", from: null, to: "en", signal: controller.signal };
  expect(await caught(translator.translate("q", ctx))).toBe(reason);
});

describe.each(rerankers)("$name limits", ({ make }) => {
  it("does not follow a redirect, and does not retry it", async () => {
    let received = 0;
    const target = Bun.serve({
      port: 0,
      fetch: () => {
        received++;
        return new Response("[]");
      },
    });
    let asked = 0;
    const front = Bun.serve({
      port: 0,
      fetch: () => {
        asked++;
        return Response.redirect(`http://127.0.0.1:${target.port}/rerank`, 307);
      },
    });
    servers.push(target, front);
    const reranker = make({ baseUrl: `http://127.0.0.1:${front.port}` });
    const err = await caught(reranker.rerank("q", docs, 1));
    expect(err.message).toContain("redirect");
    expect(printed(err)).not.toContain("127.0.0.1");
    expect(received).toBe(0);
    expect(asked).toBe(1);
  });

  it("keeps about 1 KB of an error body", async () => {
    const { state, stream } = bigBody(1_000_000);
    answer(() => new Response(stream, { status: 400 }));
    const err = await caught(make().rerank("q", docs, 1));
    expect(err).toBeInstanceOf(RerankerApiError);
    expect(err.message.length).toBeLessThan(1100);
    expect(state.cancelled).toBe(true);
    expect(state.sent).toBeLessThan(20_000);
  });

  it("refuses a success body over 10 MB without reading it all or retrying", async () => {
    const { state, stream } = bigBody(50_000_000);
    const fetch = mock(async () => new Response(stream));
    globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
    const reranker = make();
    const err = await caught(reranker.rerank("q", docs, 1));
    expect(err).toBeInstanceOf(RerankerResponseError);
    expect(err.message).toContain("10 MB");
    expect(state.cancelled).toBe(true);
    expect(state.sent).toBeLessThan(11_000_000);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

const chat = (content: string) => ({ choices: [{ message: { content } }] });
const replies: Record<string, unknown> = {
  embedder: { data: [{ embedding: [1] }] },
  translator: chat("hello"),
  "filter model": chat('{"filter":null}'),
  "Cohere reranker": { results: [{ index: 0, relevance_score: 1 }] },
  "TEI reranker": [{ index: 0, score: 1 }],
  "llama.cpp reranker": { results: [{ index: 0, relevance_score: 1 }] },
};
const proxied = <T extends object>(target: T): T => new Proxy(target, {});
const ctx = { tenantId: "t", from: null, to: "en" };
const throughProxy = [
  () => proxied(new OpenAiCompatibleEmbedder(settings({}))).embedQuery("q"),
  () => proxied(new OpenAiCompatibleTranslator(settings({}))).translate("q", ctx),
  () =>
    proxied(new OpenAiCompatibleFilterModel(settings({}))).generateFilter("q", { keys: [] }, ctx),
  () => proxied(new CohereCompatibleReranker(settings({}))).rerank("q", docs, 1),
  () => proxied(new TeiReranker(settings({}))).rerank("q", docs, 1),
  () => proxied(new LlamaCppReranker(settings({}))).rerank("q", docs, 1),
];

// Tracing and mocking tools wrap instances this way.
it.each(
  Object.keys(replies).map((name, i) => ({ name, call: throughProxy[i] })),
)("$name works through a Proxy", async ({ name, call }) => {
  answer(() => new Response(JSON.stringify(replies[name])));
  expect(await call()).toBeDefined();
});

it.each([...existing, ...rerankers])("$name does not print its secrets", ({ make }) => {
  const instance = make({ baseUrl: "http://u:FAKEPASS@h/v1" });
  for (const shown of [instance, proxied(instance)]) {
    const out = [inspect(shown, { depth: 8 }), Bun.inspect(shown), JSON.stringify(shown)].join();
    expect(out).not.toContain("FAKE");
  }
});
