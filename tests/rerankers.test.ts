import { afterEach, describe, expect, it, mock } from "bun:test";
import { CohereCompatibleReranker } from "../src/adapters/CohereCompatibleReranker.js";
import { RerankerApiError, RerankerResponseError } from "../src/adapters/rerankHttp.js";
import { TeiReranker } from "../src/adapters/TeiReranker.js";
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

    it("aborts after timeoutMs and retries up to maxRetries", async () => {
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
      expect(calls).toBe(3);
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

  it("test_tei_batches_over_limit", async () => {
    const batches = installTei();
    const out = await new TeiReranker(base).rerank("q", many, 5);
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
    await new TeiReranker(base).rerank("q", many.slice(0, 32), 5);
    expect(batches).toEqual([many.slice(0, 32).map((r) => r.content)]);
  });

  it("test_tei_batch_failure_fails_call", async () => {
    installTei("32");
    await expect(new TeiReranker(base).rerank("q", many, 5)).rejects.toThrow(RerankerApiError);
  });

  it("rejects a batchSize that is not a positive integer", () => {
    for (const batchSize of [0, -1, 1.5, Number.NaN]) {
      expect(() => new TeiReranker({ ...base, batchSize })).toThrow(/batchSize/);
    }
  });
});
