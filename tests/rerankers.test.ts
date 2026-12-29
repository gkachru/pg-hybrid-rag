import { afterEach, describe, expect, it, mock } from "bun:test";
import { inspect } from "node:util";
import { CohereCompatibleReranker } from "../src/adapters/CohereCompatibleReranker.js";
import { LlamaCppReranker } from "../src/adapters/LlamaCppReranker.js";
import { RerankerApiError, RerankerResponseError } from "../src/adapters/rerankHttp.js";
import { TeiReranker } from "../src/adapters/TeiReranker.js";
import type { RagDatabase } from "../src/interfaces.js";
import { RagPipeline } from "../src/RagPipeline.js";
import type { RagResult } from "../src/types.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const result = (content: string): RagResult => ({
  content,
  sourceType: "article",
  sourceId: `id-${content}`,
  score: 0.1,
  metadata: { k: content },
  attributes: [],
  chunkIndex: "3",
  legScores: { vector: 0.5 },
});
const docs = [result("a"), result("b"), result("c")];

type Call = { url: string; headers: Record<string, string>; body: unknown };

/** Mock fetch answering each call with the next reply (the last one repeats). */
function installFetch(...replies: Array<() => Response | Promise<Response>>): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = mock(async (url: string, init: RequestInit) => {
    calls.push({
      url,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(init.body as string),
    });
    return replies[Math.min(calls.length, replies.length) - 1]();
  }) as unknown as typeof fetch;
  return calls;
}
const json = (body: unknown) => () => new Response(JSON.stringify(body));
const status = (code: number) => () => new Response("nope", { status: code });

const base = { baseUrl: "http://rerank", retryBaseDelayMs: 1 };

const kinds = [
  {
    name: "CohereCompatibleReranker",
    make: (extra: object = {}) => new CohereCompatibleReranker({ ...base, model: "m", ...extra }),
    reply: (entries: Array<[unknown, unknown]>) =>
      json({ results: entries.map(([index, s]) => ({ index, relevance_score: s })) }),
    body: { model: "m", query: "q", documents: ["a", "b", "c"] },
  },
  {
    name: "TeiReranker",
    make: (extra: object = {}) => new TeiReranker({ ...base, ...extra }),
    reply: (entries: Array<[unknown, unknown]>) =>
      json(entries.map(([index, score]) => ({ index, score }))),
    body: { query: "q", texts: ["a", "b", "c"], truncate: true },
  },
  {
    // Conversion off: the shared assertions compare the scores as sent.
    name: "LlamaCppReranker",
    make: (extra: object = {}) =>
      new LlamaCppReranker({ ...base, normalizeScores: false, ...extra }),
    reply: (entries: Array<[unknown, unknown]>) =>
      json({ results: entries.map(([index, s]) => ({ index, relevance_score: s })) }),
    body: { query: "q", documents: ["a", "b", "c"] },
  },
];

for (const { name, make, reply, body } of kinds) {
  describe(name, () => {
    it("test_out_of_range_index_throws", async () => {
      for (const index of [3, -1, 1.5, undefined, "0"]) {
        const calls = installFetch(reply([[index, 0.5]]));
        await expect(make().rerank("q", docs, 3)).rejects.toThrow(RerankerResponseError);
        expect(calls).toHaveLength(1);
      }
    });

    it("rejects a repeated index", async () => {
      installFetch(
        reply([
          [0, 0.5],
          [0, 0.4],
        ]),
      );
      await expect(make().rerank("q", docs, 3)).rejects.toThrow(RerankerResponseError);
    });

    it("rejects an empty answer for a non-empty input", async () => {
      const calls = installFetch(reply([]));
      await expect(make().rerank("q", docs, 3)).rejects.toThrow(RerankerResponseError);
      expect(calls).toHaveLength(1);
    });

    it("redacts an apiKey echoed back in an error body", async () => {
      installFetch(() => new Response("bad key sk-secret (sk-secret)", { status: 401 }));
      const err = await make({ apiKey: "sk-secret" })
        .rerank("q", docs, 3)
        .catch((e) => e);
      expect(err.status).toBe(401);
      expect(err.message).toContain("bad key [redacted] ([redacted])");
      expect(err.message).not.toContain("sk-secret");
    });

    it("redacts the trimmed form of a padded apiKey", async () => {
      for (const apiKey of ["sk-secret\n", "  sk-secret"]) {
        installFetch(() => new Response("bad key sk-secret", { status: 401 }));
        const err = await make({ apiKey })
          .rerank("q", docs, 3)
          .catch((e) => e);
        expect(err.message).toContain("bad key [redacted]");
        expect(err.message).not.toContain("sk-secret");
      }
    });

    it("rejects an unusable baseUrl without printing it or fetching", async () => {
      for (const baseUrl of ["http://user:hunter2@rerank", "hunter2 not a url", "ftp://hunter2"]) {
        const calls = installFetch(reply([[0, 1]]));
        const err = await make({ baseUrl })
          .rerank("q", docs, 3)
          .catch((e) => e);
        expect(err.message).toContain("baseUrl");
        expect(err.message).not.toContain("hunter2");
        expect(calls).toHaveLength(0);
      }
    });

    it("keeps only the system code of a fetch error, and still retries it", async () => {
      const cause = Object.assign(new Error("connect http://rerank/hunter2"), {
        code: "ECONNREFUSED",
      });
      const calls = installFetch(() =>
        Promise.reject(new TypeError("fetch failed: http://rerank/hunter2", { cause })),
      );
      const err = await make()
        .rerank("q", docs, 3)
        .catch((e) => e);
      expect(err.message).toBe("Reranker request failed (ECONNREFUSED)");
      expect(err.cause).toBeUndefined();
      expect(Bun.inspect(err)).not.toContain("hunter2");
      expect(calls).toHaveLength(2);
    });

    it("refuses an apiKey that is not a valid header value, without printing it", async () => {
      for (const apiKey of ["sk-secret\nx", "sk-secret\rx", "sk-secret\u0000", "sk-secret\u20ac"]) {
        const calls = installFetch(reply([[0, 1]]));
        const err = await make({ apiKey })
          .rerank("q", docs, 3)
          .catch((e) => e);
        expect(err.message).toContain("apiKey");
        expect(err.message).not.toContain("sk-secret");
        expect(calls).toHaveLength(0);
      }
    });

    it("test_non_finite_score_throws", async () => {
      for (const score of [null, undefined, "0.5"]) {
        installFetch(reply([[0, score]]));
        await expect(make().rerank("q", docs, 3)).rejects.toThrow(RerankerResponseError);
      }
    });

    it("rejects a body of the wrong shape without retrying", async () => {
      for (const bad of [{ error: "x" }, null, "text"]) {
        const calls = installFetch(json(bad));
        await expect(make().rerank("q", docs, 3)).rejects.toThrow(RerankerResponseError);
        expect(calls).toHaveLength(1);
      }
    });

    it("test_keeps_result_fields, sorts by score and returns only what was answered", async () => {
      const calls = installFetch(
        reply([
          [0, -1],
          [2, 0.9],
        ]),
      );
      expect(await make().rerank("q", docs, 3)).toEqual([
        { ...docs[2], score: 0.9 },
        { ...docs[0], score: -1 },
      ]);
      expect(calls[0].url).toBe("http://rerank/rerank");
      expect(calls[0].body).toEqual(body);
      expect(calls[0].headers.Authorization).toBeUndefined();
    });

    it("cuts to topN and sends the apiKey", async () => {
      const calls = installFetch(
        reply([
          [0, 0.1],
          [1, 0.2],
        ]),
      );
      const out = await make({ apiKey: "k" }).rerank("q", docs, 1);
      expect(out.map((r) => r.content)).toEqual(["b"]);
      expect(calls[0].headers.Authorization).toBe("Bearer k");
    });

    it("test_empty_results_no_request", async () => {
      const calls = installFetch(status(500));
      expect(await make().rerank("q", [], 5)).toEqual([]);
      expect(calls).toHaveLength(0);
    });

    it("retries 429, 5xx and network errors once by default", async () => {
      const network = () => Promise.reject(new TypeError("fetch failed"));
      for (const failure of [status(429), status(503), network]) {
        const calls = installFetch(failure, reply([[0, 1]]));
        expect(await make().rerank("q", docs, 3)).toHaveLength(1);
        expect(calls).toHaveLength(2);
      }
      const calls = installFetch(status(500));
      await expect(make().rerank("q", docs, 3)).rejects.toThrow(RerankerApiError);
      expect(calls).toHaveLength(2);
    });

    it("does not retry other 4xx and reports status and body", async () => {
      const calls = installFetch(status(400));
      const err = await make()
        .rerank("q", docs, 3)
        .catch((e) => e);
      expect(err).toBeInstanceOf(RerankerApiError);
      expect(err.status).toBe(400);
      expect(err.message).toContain("nope");
      expect(calls).toHaveLength(1);
    });

    it("aborts after timeoutMs and does not retry a timeout", async () => {
      let calls = 0;
      globalThis.fetch = mock((_url: string, init: RequestInit) => {
        calls++;
        return new Promise((_resolve, rejectFetch) => {
          init.signal?.addEventListener("abort", () =>
            rejectFetch(new DOMException("aborted", "AbortError")),
          );
        });
      }) as unknown as typeof fetch;
      await expect(make({ timeoutMs: 5, maxRetries: 2 }).rerank("q", docs, 3)).rejects.toThrow(
        "aborted",
      );
      expect(calls).toBe(1);
    });
  });
}

describe("TeiReranker batching", () => {
  const many = Array.from({ length: 70 }, (_, i) => result(String(i)));

  /** Scores each text by its number, so the best documents are in the last batch. */
  function installTei(failBatchStartingAt?: string): string[][] {
    const batches: string[][] = [];
    globalThis.fetch = mock(async (_url: string, init: { body: string }) => {
      const { texts } = JSON.parse(init.body) as { texts: string[] };
      batches.push(texts);
      if (texts[0] === failBatchStartingAt) return new Response("too big", { status: 413 });
      return new Response(
        JSON.stringify(texts.map((t, index) => ({ index, score: (Number(t) * 37) % 70 }))),
      );
    }) as unknown as typeof fetch;
    return batches;
  }

  it("sends requests of 8 by default and merges their scores", async () => {
    const batches = installTei();
    const twenty = many.slice(0, 20);
    const out = await new TeiReranker(base).rerank("q", twenty, 20);
    expect(batches.map((b) => b.length)).toEqual([8, 8, 4]);
    expect(out).toEqual(
      twenty.map((r, i) => ({ ...r, score: (i * 37) % 70 })).sort((a, b) => b.score - a.score),
    );
  });

  it("test_tei_batches_over_limit", async () => {
    const batches = installTei();
    const out = await new TeiReranker({ ...base, batchSize: 32 }).rerank("q", many, 5);
    expect(batches.map((b) => b.length)).toEqual([32, 32, 6]);
    expect(batches.flat()).toEqual(many.map((r) => r.content));
    const expected = many
      .map((r, i) => ({ ...r, score: (i * 37) % 70 }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 5);
    expect(out).toEqual(expected);
  });

  it("honors a configured batchSize", async () => {
    const batches = installTei();
    await new TeiReranker({ ...base, batchSize: 64 }).rerank("q", many, 5);
    expect(batches.map((b) => b.length)).toEqual([64, 6]);
  });

  it("test_tei_one_batch_unchanged", async () => {
    const batches = installTei();
    await new TeiReranker(base).rerank("q", many.slice(0, 8), 5);
    expect(batches).toEqual([many.slice(0, 8).map((r) => r.content)]);
  });

  it("test_tei_batch_failure_fails_call", async () => {
    installTei("32");
    const reranker = new TeiReranker({ ...base, batchSize: 32 });
    await expect(reranker.rerank("q", many, 5)).rejects.toThrow(RerankerApiError);
  });

  it("rejects a batchSize that is not a positive integer", () => {
    for (const batchSize of [0, -1, 1.5, Number.NaN]) {
      expect(() => new TeiReranker({ ...base, batchSize })).toThrow(/batchSize/);
    }
  });
});

describe("LlamaCppReranker scores", () => {
  const answer = (...scores: number[]) =>
    installFetch(json({ results: scores.map((s, index) => ({ index, relevance_score: s })) }));

  it("applies the sigmoid to raw logits by default", async () => {
    answer(3.2998, -3.2591, -11.0277);
    const out = await new LlamaCppReranker(base).rerank("q", docs, 3);
    expect(out.map((r) => r.content)).toEqual(["a", "b", "c"]);
    expect(out[0].score).toBeCloseTo(0.9644, 4);
    expect(out[1].score).toBeCloseTo(0.037, 4);
    expect(out[2].score).toBeCloseTo(0, 4);
    expect(out[0]).toEqual({ ...docs[0], score: out[0].score });
  });

  it("returns scores unchanged with normalizeScores false", async () => {
    answer(0.9, 0.2, 0);
    const reranker = new LlamaCppReranker({ ...base, normalizeScores: false });
    expect((await reranker.rerank("q", docs, 3)).map((r) => r.score)).toEqual([0.9, 0.2, 0]);
  });

  it("sends model only when set", async () => {
    let calls = answer(1);
    await new LlamaCppReranker(base).rerank("q", docs, 1);
    expect(calls[0].body).toEqual({ query: "q", documents: ["a", "b", "c"] });
    calls = answer(1);
    await new LlamaCppReranker({ ...base, model: "m" }).rerank("q", docs, 1);
    expect(calls[0].body).toEqual({ model: "m", query: "q", documents: ["a", "b", "c"] });
  });

  it("orders by the raw score, before the sigmoid rounds it to 1", async () => {
    answer(40, 50);
    const out = await new LlamaCppReranker(base).rerank("q", docs, 2);
    expect(out.map((r) => [r.content, r.score])).toEqual([
      ["b", 1],
      ["a", 1],
    ]);
  });

  it("maps a huge negative logit to 0", async () => {
    answer(-1e6);
    const [first] = await new LlamaCppReranker(base).rerank("q", docs, 1);
    expect(first.score).toBe(0);
  });

  it("hides the apiKey and baseUrl", () => {
    const reranker = new LlamaCppReranker({ baseUrl: "http://hidden-host", apiKey: "sk-secret" });
    const out = `${inspect(reranker, { depth: 8 })}${JSON.stringify(reranker)}`;
    expect(out).not.toContain("hidden-host");
    expect(out).not.toContain("sk-secret");
  });

  it("keeps relevant results through the pipeline's default cutoffs", async () => {
    answer(3.3, -3.26);
    const db = {
      hybridSearch: mock(async () => ({
        vectorRows: docs.slice(0, 2).map((d) => ({ ...d, id: d.sourceId, metadata: "{}" })),
        keywordRows: [],
        ftsRows: [],
      })),
    } as unknown as RagDatabase;
    const pipeline = new RagPipeline({
      tenantId: "t",
      db,
      embedder: { embed: async () => [[1]], embedQuery: async () => [1] },
      reranker: new LlamaCppReranker(base),
    });
    const out = await pipeline.search("q", { rerank: true, language: "en" });
    expect(out.map((r) => r.content)).toEqual(["a", "b"]);
  });
});

describe("LlamaCppReranker with several servers", () => {
  const logits: Record<string, number> = { a: -2, b: 3, c: 40, d: 50, e: 0 };
  const five = Object.keys(logits).map(result);
  const urls = ["http://one", "http://two"];

  /** Each server scores the documents it was sent; `failing` answers 500. */
  function installServers(failing?: string) {
    const calls: Array<{ url: string; documents: string[]; auth?: string }> = [];
    globalThis.fetch = mock(async (url: string, init: RequestInit) => {
      const { documents } = JSON.parse(init.body as string) as { documents: string[] };
      calls.push({
        url,
        documents,
        auth: (init.headers as Record<string, string>).Authorization,
      });
      if (failing && url.startsWith(failing)) return new Response("nope", { status: 500 });
      const results = documents.map((d, index) => ({ index, relevance_score: logits[d] }));
      return new Response(JSON.stringify({ results }));
    }) as unknown as typeof fetch;
    return calls;
  }

  it("splits the candidates evenly and ranks all scores together", async () => {
    const calls = installServers();
    const reranker = new LlamaCppReranker({ ...base, baseUrl: urls, apiKey: "k" });
    const out = await reranker.rerank("q", five, 4);
    expect(calls).toEqual([
      { url: "http://one/rerank", documents: ["a", "b", "c"], auth: "Bearer k" },
      { url: "http://two/rerank", documents: ["d", "e"], auth: "Bearer k" },
    ]);
    // d and c both round to 1, so this also checks that raw scores decide the order.
    expect(out.map((r) => r.content)).toEqual(["d", "c", "b", "e"]);
    expect(out[3].score).toBe(0.5);
  });

  it("does not call a server that has nothing to score", async () => {
    const calls = installServers();
    await new LlamaCppReranker({ ...base, baseUrl: urls }).rerank("q", five.slice(0, 1), 5);
    expect(calls.map((c) => c.url)).toEqual(["http://one/rerank"]);
  });

  it("fails the whole call when one server fails", async () => {
    installServers("http://two");
    const reranker = new LlamaCppReranker({ ...base, baseUrl: urls, maxRetries: 0 });
    await expect(reranker.rerank("q", five, 5)).rejects.toThrow(RerankerApiError);
  });

  it("keeps the input order on ties, as with one server", async () => {
    installFetch(json({ results: [0, 1].map((index) => ({ index, relevance_score: 1 })) }));
    const four = ["a", "b", "c", "d"].map(result);
    const out = await new LlamaCppReranker({ ...base, baseUrl: urls }).rerank("q", four, 3);
    expect(out.map((r) => r.content)).toEqual(["a", "b", "c"]);
  });

  it("is not affected by later changes to the caller's array", async () => {
    const calls = installServers();
    const mine = [...urls];
    const reranker = new LlamaCppReranker({ ...base, baseUrl: mine });
    mine.length = 0;
    await reranker.rerank("q", five, 5);
    expect(calls).toHaveLength(2);
  });

  it("rejects an empty list and hides the URLs", () => {
    expect(() => new LlamaCppReranker({ ...base, baseUrl: [] })).toThrow("at least one server");
    const reranker = new LlamaCppReranker({ baseUrl: urls });
    expect(`${inspect(reranker, { depth: 8 })}${JSON.stringify(reranker)}`).not.toContain("one");
  });
});

describe("split rerank requests", () => {
  const splitters = {
    LlamaCppReranker: () =>
      new LlamaCppReranker({ baseUrl: ["http://bad", "http://slow"], retryBaseDelayMs: 1 }),
    TeiReranker: () =>
      new TeiReranker({ baseUrl: "http://one", batchSize: 2, retryBaseDelayMs: 1 }),
  };
  for (const [name, make] of Object.entries(splitters)) {
    it(`${name} aborts the other requests, without retries, when one fails`, async () => {
      let calls = 0;
      let aborted = 0;
      globalThis.fetch = mock((_url: string, init: RequestInit) => {
        if (++calls === 1) return Promise.resolve(new Response("no", { status: 400 }));
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            aborted++;
            reject(init.signal?.reason);
          });
        });
      }) as unknown as typeof fetch;
      const four = ["a", "b", "c", "d"].map(result);
      const err = await make()
        .rerank("q", four, 4)
        .catch((e) => e);
      // The failure that caused the abort is reported, not the abort.
      expect(err).toBeInstanceOf(RerankerApiError);
      await Bun.sleep(20);
      expect([calls, aborted]).toEqual([2, 1]);
    });
  }
});
