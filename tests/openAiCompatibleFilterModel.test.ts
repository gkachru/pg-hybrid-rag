import { afterEach, describe, expect, it, mock } from "bun:test";
import {
  FilterModelResponseError,
  OpenAiCompatibleFilterModel,
} from "../src/adapters/OpenAiCompatibleFilterModel.js";
import { FILTER_GENERATION_SCHEMA } from "../src/metadata/filterSchema.js";
import type { MetadataCatalog } from "../src/types.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const catalog: MetadataCatalog = {
  tenantId: "t",
  generatedAt: "2026-01-01T00:00:00Z",
  keys: [
    {
      ns: "knowmax",
      key: "region",
      registered: true,
      description: "Customer home region",
      declaredType: "string",
      observed: [{ type: "string", articleCount: 3 }],
    },
  ],
};
const ctx = { tenantId: "t", language: "en" };

const chat = (content: string, status = 200) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status });

function mk(overrides = {}) {
  return new OpenAiCompatibleFilterModel({
    baseUrl: "http://x/v1",
    model: "m",
    retryBaseDelayMs: 0,
    ...overrides,
  });
}

describe("OpenAiCompatibleFilterModel", () => {
  it("sends strict json_schema request with briefing", async () => {
    const f = mock(async (_u: string, _i: { body: string }) => chat('{"filter":null}'));
    globalThis.fetch = f as unknown as typeof fetch;
    await mk({ apiKey: "k" }).generateFilter("EU stuff", catalog, ctx);
    const [url, init] = f.mock.calls[0] as [string, { body: string }];
    expect(url).toBe("http://x/v1/chat/completions");
    const body = JSON.parse(init.body);
    expect(body.temperature).toBe(0);
    expect(body.response_format.type).toBe("json_schema");
    expect(body.response_format.json_schema.name).toBe("rag_filter");
    expect(body.response_format.json_schema.strict).toBe(true);
    expect(body.response_format.json_schema.schema).toEqual(
      JSON.parse(JSON.stringify(FILTER_GENERATION_SCHEMA)),
    );
    expect(body.messages[0].role).toBe("system");
    expect(body.messages[0].content).toContain("- ns=knowmax key=region type=string");
    expect(body.messages[1]).toEqual({ role: "user", content: "EU stuff" });
  });

  it("default system prompt asks for every constraint and shows and/not/or examples", async () => {
    const f = mock(async (_u: string, _i: { body: string }) => chat('{"filter":null}'));
    globalThis.fetch = f as unknown as typeof fetch;
    await mk().generateFilter("q", catalog, ctx);
    const system: string = JSON.parse((f.mock.calls[0] as [string, { body: string }])[1].body)
      .messages[0].content;
    expect(system).toContain("Capture EVERY constraint the query states");
    expect(system).toContain('{"filter": {"and": [');
    expect(system).toContain('{"not": {');
    expect(system).toContain('{"filter": {"or": [');
    // Each example output line is a valid filter envelope.
    const examples = system.split("\n").filter((l) => l.startsWith('{"filter":'));
    expect(examples.length).toBe(4);
    for (const line of examples) expect(() => JSON.parse(line)).not.toThrow();
    // The briefing still follows the instructions.
    expect(system.indexOf("Available keys:")).toBeGreaterThan(system.indexOf("Examples"));
  });

  it("systemPrompt replaces the default instructions", async () => {
    const f = mock(async (_u: string, _i: { body: string }) => chat('{"filter":null}'));
    globalThis.fetch = f as unknown as typeof fetch;
    await mk({ systemPrompt: "custom" }).generateFilter("q", catalog, ctx);
    const system: string = JSON.parse((f.mock.calls[0] as [string, { body: string }])[1].body)
      .messages[0].content;
    expect(system.startsWith("custom\n\nAvailable keys:\n")).toBe(true);
    expect(system).not.toContain("Capture EVERY constraint");
  });

  it("returns the filter object", async () => {
    const filter = {
      key: "region",
      op: "equals",
      value: "EU",
      ns: null,
      type: null,
      caseSensitive: null,
    };
    globalThis.fetch = mock(async () =>
      chat(JSON.stringify({ filter })),
    ) as unknown as typeof fetch;
    expect(await mk().generateFilter("q", catalog, ctx)).toEqual(filter);
  });

  it("returns null for no filter", async () => {
    globalThis.fetch = mock(async () => chat('{"filter":null}')) as unknown as typeof fetch;
    expect(await mk().generateFilter("q", catalog, ctx)).toBeNull();
  });

  it("throws FilterModelResponseError without retry on non-JSON content", async () => {
    const f = mock(async () => chat("not json"));
    globalThis.fetch = f as unknown as typeof fetch;
    await expect(mk({ maxRetries: 3 }).generateFilter("q", catalog, ctx)).rejects.toBeInstanceOf(
      FilterModelResponseError,
    );
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("throws on JSON without a filter field", async () => {
    globalThis.fetch = mock(async () => chat('{"x":1}')) as unknown as typeof fetch;
    await expect(mk().generateFilter("q", catalog, ctx)).rejects.toBeInstanceOf(
      FilterModelResponseError,
    );
  });

  it("retries a 503 then succeeds", async () => {
    const f = mock()
      .mockResolvedValueOnce(new Response("busy", { status: 503 }))
      .mockResolvedValueOnce(chat('{"filter":null}'));
    globalThis.fetch = f as unknown as typeof fetch;
    expect(await mk().generateFilter("q", catalog, ctx)).toBeNull();
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("fails fast on 400", async () => {
    const f = mock(async () => new Response("bad", { status: 400 }));
    globalThis.fetch = f as unknown as typeof fetch;
    await expect(mk().generateFilter("q", catalog, ctx)).rejects.toThrow("400");
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("aborts on timeout and retries per maxRetries", async () => {
    const f = mock(
      (_u: string, init: { signal: AbortSignal }) =>
        new Promise((_, reject) => {
          init.signal.addEventListener("abort", () => {
            const e = new Error("aborted");
            e.name = "AbortError";
            reject(e);
          });
        }),
    );
    globalThis.fetch = f as unknown as typeof fetch;
    await expect(
      mk({ timeoutMs: 10, maxRetries: 1 }).generateFilter("q", catalog, ctx),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("cancels the in-flight fetch and does not retry after the caller aborts", async () => {
    let fetchSignal: AbortSignal | undefined;
    const f = mock((_u: string, init: { signal: AbortSignal }) => {
      fetchSignal = init.signal;
      return new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => {
          const e = new Error("aborted");
          e.name = "AbortError";
          reject(e);
        });
      });
    });
    globalThis.fetch = f as unknown as typeof fetch;
    const ac = new AbortController();
    const pending = mk({ timeoutMs: 0, maxRetries: 3 }).generateFilter("q", catalog, {
      ...ctx,
      signal: ac.signal,
    });
    await Promise.resolve();
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchSignal?.aborted).toBe(true);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("makes no retry when the caller aborts during the backoff delay", async () => {
    const ac = new AbortController();
    const f = mock(async () => {
      setTimeout(() => ac.abort(), 5); // abort lands inside the 50ms backoff
      return new Response("busy", { status: 503 });
    });
    globalThis.fetch = f as unknown as typeof fetch;
    await expect(
      mk({ maxRetries: 3, retryBaseDelayMs: 50 }).generateFilter("q", catalog, {
        ...ctx,
        signal: ac.signal,
      }),
    ).rejects.toThrow("503");
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("makes no retry when the caller signal is already aborted", async () => {
    const f = mock((_u: string, init: { signal: AbortSignal }) =>
      init.signal.aborted
        ? Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
        : Promise.resolve(chat('{"filter":null}')),
    );
    globalThis.fetch = f as unknown as typeof fetch;
    const ac = new AbortController();
    ac.abort();
    await expect(
      mk({ maxRetries: 3 }).generateFilter("q", catalog, { ...ctx, signal: ac.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("sends max_tokens only when configured", async () => {
    const f = mock(async (_u: string, _i: { body: string }) => chat('{"filter":null}'));
    globalThis.fetch = f as unknown as typeof fetch;
    await mk().generateFilter("q", catalog, ctx);
    await mk({ maxTokens: 256 }).generateFilter("q", catalog, ctx);
    const bodies = f.mock.calls.map((c) => JSON.parse((c as [string, { body: string }])[1].body));
    expect("max_tokens" in bodies[0]).toBe(false);
    expect(bodies[1].max_tokens).toBe(256);
  });

  it("rejects a non-positive-integer maxTokens", () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => mk({ maxTokens: bad })).toThrow(/maxTokens/);
    }
  });
});
