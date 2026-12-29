# Rerank results with a cross-encoder

This guide shows how to connect a cross-encoder reranking service, choose how many fused candidates it scores, and drop unrelated results after reranking. Reranking reorders the fused candidates by a model that reads the query and each chunk together; it costs one model call per search.

For why reranking a bounded union of candidates helps, and how the cutoffs behave, see [Fusion and reranking](/explanation/fusion-and-reranking).

## Before you begin

You need a reranking service reachable over HTTP, such as a self-hosted cross-encoder behind a Cohere-style `/rerank` endpoint, Hugging Face Text Embeddings Inference (TEI) or a llama.cpp server. The reranker reads text only, so it is independent of your embedding model.

## Use a shipped reranker

Three HTTP rerankers ship with the library. All send `POST ${baseUrl}/rerank`.

| Class | For | Request and response |
| --- | --- | --- |
| `CohereCompatibleReranker` | Infinity and several hosted APIs | `{ model, query, documents }` to `{ results: [{ index, relevance_score }] }` |
| `TeiReranker` | Hugging Face Text Embeddings Inference | `{ query, texts, truncate: true }` to `[{ index, score }]` |
| `LlamaCppReranker` | llama.cpp's `llama-server --reranking` | `{ query, documents }` to `{ results: [{ index, relevance_score }] }` |

```ts
import { CohereCompatibleReranker, LlamaCppReranker, TeiReranker } from "pg-hybrid-rag";

const cohereStyle = new CohereCompatibleReranker({
  baseUrl: "http://localhost:7997",
  model: "BAAI/bge-reranker-v2-m3",
});

const tei = new TeiReranker({ baseUrl: "http://localhost:8080" });

const llamaCpp = new LlamaCppReranker({ baseUrl: "http://localhost:8012" });
```

The TEI format is TEI's API, not this library's; check it against the TEI version you run.

All accept `apiKey`, `timeoutMs` (default 5000, `0` disables), `maxRetries` (default 1) and `retryBaseDelayMs` (default 250). `CohereCompatibleReranker` sends all candidates in one request, so if your service caps documents per request below your candidate count, raise the cap or write your own provider with batching. `TeiReranker` splits them into requests of `batchSize` (default 8), sent in parallel. `LlamaCppReranker` also sends one request. See the [reranker reference](/reference/rerankers). In a [saved config](/how-to/saved-pipelines), the type names are `cohere-compatible`, `tei` and `llama-cpp`.

### Match TEI's batch limit

A TEI server refuses a request with more texts than its `--max-client-batch-size` (HTTP 422). The search then falls back to the fused order with a warning, so reranking looks as if it has no effect. The default `batchSize` of 8 suits most servers. To send fewer, larger requests, read the limit from `max_client_batch_size` in `GET <baseUrl>/info` and set `batchSize` up to that value:

```ts
import { TeiReranker } from "pg-hybrid-rag";

const tei = new TeiReranker({ baseUrl: "http://localhost:8080", batchSize: 32 });
```

### Use a llama.cpp server

Start `llama-server` with a reranker model and `--reranking`:

```bash
llama-server -m bge-reranker-v2-m3-Q8_0.gguf --reranking --ubatch-size 2048 --port 8012
```

- **Scores.** For models such as `bge-reranker-v2-m3`, llama.cpp returns raw scores, for example `3.30` and `-3.26` where Infinity returns `0.967` and `0.053`. `LlamaCppReranker` converts them to 0 to 1, so the cutoffs below and `minMatch.reranker` work as with the other servers. With `CohereCompatibleReranker`, which also reaches this server, the scores stay raw and the default cutoff drops relevant results.
- **Qwen3 rerankers.** llama.cpp already returns 0 to 1 for these. Set `normalizeScores: false`, so that the scores aren't converted twice.
- **Input size.** For bge-style models, the query and one chunk together must fit in `--ubatch-size` (512 tokens by default). One chunk that is too long fails the whole request, and the search falls back to the fused order.

- **Several servers.** Pass an array of URLs to split each search's candidates evenly between servers that run the same model:

```ts
import { LlamaCppReranker } from "pg-hybrid-rag";

const twoServers = new LlamaCppReranker({
  baseUrl: ["http://localhost:8083/v1", "http://localhost:8084/v1"],
});
```

In a [saved config](/how-to/saved-pipelines), list the extra servers in the connection's `replicaUrls`. If one server fails, the whole rerank fails and the search falls back to the fused order.

## Write your own RerankerProvider

Implement the interface for any other API shape. The pipeline calls `rerank(query, results, topN)`:

| Argument | What the pipeline passes |
| --- | --- |
| `query` | The query lowercased, with trailing punctuation stripped and the per-search `normalizer` applied. Stop words are kept; the lexical normalizer and segmenter are not applied. |
| `results` | The fused candidates, best first: up to `max(topK, rerankCandidates)` of them, or only the close ones with `rerankVectorGap`. |
| `topN` | `topK` |

Return the results with `score` set to the reranker's score. Keep the other fields (`content`, `sourceId`, `metadata`, `attributes`) by spreading the input result. The pipeline sorts what you return by `score`, applies the cutoffs below and keeps the first `topK`, so a provider that ignores `topN` or returns results out of order still yields at most `topK` results.

This provider calls a Cohere-style endpoint, the shape `CohereCompatibleReranker` handles; copy it and change the path and fields to match your service.

```ts
import type { RagResult, RerankerProvider } from "pg-hybrid-rag";

export function createReranker(baseUrl: string, model: string, apiKey?: string): RerankerProvider {
  return {
    async rerank(query, results, topN) {
      const res = await fetch(`${baseUrl}/rerank`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({ model, query, documents: results.map((r) => r.content) }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`Reranker returned ${res.status}`);
      const body = (await res.json()) as {
        results?: Array<{ index: number; relevance_score: number }>;
      };
      // The response order is not guaranteed; map scores back by index.
      const scored: RagResult[] = [];
      for (const r of body.results ?? []) {
        const original = results[r.index];
        if (original) scored.push({ ...original, score: r.relevance_score });
      }
      return scored.sort((a, b) => b.score - a.score).slice(0, topN);
    },
  };
}
```

A service with another shape differs only in the request body and the response parsing. For TEI's `{ query, texts }` shape:

```ts
import type { RagResult, RerankerProvider } from "pg-hybrid-rag";

const teiReranker: RerankerProvider = {
  async rerank(query, results, topN) {
    const res = await fetch("http://localhost:8080/rerank", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, texts: results.map((r) => r.content), truncate: true }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`Reranker returned ${res.status}`);
    const ranked = (await res.json()) as Array<{ index: number; score: number }>;
    const scored: RagResult[] = [];
    for (const r of ranked) {
      const original = results[r.index];
      if (original) scored.push({ ...original, score: r.score });
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, topN);
  },
};
```

If your service caps the number of documents per request, split `results` into batches, score each batch, and map each batch's indexes back to its own slice before you merge and sort.

## Attach the reranker and enable it

Pass the provider to the pipeline, then set `rerank: true` on each search that should use it.

```ts
import { RagPipeline, type RerankerProvider } from "pg-hybrid-rag";

declare const reranker: RerankerProvider;

const pipeline = new RagPipeline({ tenantId, db, embedder, reranker });

const results = await pipeline.search("how do I change my billing address", {
  language: "en",
  rerank: true,
});
```

Both are required. `rerank: true` on a pipeline without a `reranker` silently skips reranking.

## Rerank a deeper candidate set

By default the reranker scores only the fused top `topK`. Set `rerankCandidates` to let it score more fused candidates; the search still returns at most `topK`. This lets the reranker promote a relevant chunk that fusion ranked just below the cut.

Each leg returns at most `topK × candidateMultiplier` rows (default multiplier `2`), so the union can be smaller than `rerankCandidates`. Raise `candidateMultiplier` with it:

```ts
await pipeline.search("how do I change my billing address", {
  language: "en",
  topK: 5,
  rerank: true,
  rerankCandidates: 20, // reranker scores up to 20 fused candidates
  candidateMultiplier: 4, // each leg returns up to 20 rows
});
```

Reranking cost grows with the number of candidates scored. Measure the quality gain against the latency on your own queries; see [Tune relevance](/how-to/tune-relevance).

## Rerank only close candidates

When one chunk's vector score is clearly ahead, reranking may not change the winner. Set `rerankVectorGap` to skip that work, which helps most with a reranker on a CPU:

```ts
await pipeline.search("how do I change my billing address", {
  language: "en",
  rerank: true,
  rerankCandidates: 10, // the most candidates to rerank
  rerankVectorGap: 0.075, // only those within 0.075 of the best cosine
});
```

- Candidates within the gap are reranked and come first. The others follow in fused order.
- If only one candidate is within the gap, it comes first and the reranker is not called.
- **Keyword and full-text matches get no exception.** A chunk with a low vector score, or none, is not reranked and cannot rise above the close ones, even when it is an exact match. Leave the gap unset if your queries depend on such matches, for example product codes. If the gap is saved in a pipeline config, pass `rerankVectorGap: null` to turn it off for one search.
- `vectorMinScore` applies first: a chunk below it has no vector score here, however small the gap. Its default of `0.8` suits e5 models and is too high for bge-m3; see [Tune relevance](/how-to/tune-relevance).
- Results that were not reranked keep their fused `score`, and `rerankerMinRelativeScore` does not apply to them. That cutoff can therefore drop a close candidate while one further away stays. Use the order of the results, not `score`, to compare them with reranked ones.
- With `rerankerMinAbsoluteScore` or a `minMatch.reranker` threshold, results need a reranker score. The reranker then always runs, and candidates outside the gap are dropped.
- If no candidate has a vector score, for example with `vectorWeight: 0`, all are reranked.

The right gap depends on your embedding model and content. Try several values on your own queries.

## Drop unrelated results

Two cutoffs run on the reranked list. A result must clear every active one.

| Option | Default | Effect |
| --- | --- | --- |
| `rerankerMinRelativeScore` | `0.01` | Drops results scoring below this fraction of the top reranked score. Skipped when the top score is `0` or negative. Set `0` to disable. |
| `rerankerMinAbsoluteScore` | `0` (off) | Drops results scoring below this value, in the model's own units. Only values above `0` take effect. |

Both cutoffs work best with scores from 0 to 1. Some servers return raw logits instead, which can be negative: the relative cutoff then drops every negative score when the top score is positive, and does nothing when it isn't. Convert such scores in your provider, for example with the sigmoid `1 / (1 + Math.exp(-score))`; `LlamaCppReranker` does this. Turn on the absolute floor only after you have looked at your reranker's scores for queries with known relevant and unrelated results:

```ts
await pipeline.search("how do I change my billing address", {
  language: "en",
  rerank: true,
  rerankerMinRelativeScore: 0.05,
  rerankerMinAbsoluteScore: 0.2, // calibrate to your model first
});
```

`minRelevance` works on fused scores and runs before reranking, so it reduces the candidates the reranker sees rather than filtering its output.

## Handle reranker failures

If `rerank()` throws, the pipeline logs a `warn` ("Reranker failed, falling back to RRF results"), sets `error: true` on the `rag.rerank` span, and returns the fused candidates instead, capped at `topK`.

The pipeline sets no timeout on the reranker. The shipped rerankers have their own; set one in your provider, as the samples above do with `AbortSignal.timeout`, so a slow service falls back instead of holding the search open.

The shipped rerankers don't retry a timeout: a dead service costs about `timeoutMs` per search, and once per language step with `fallbackLanguages`. They also refuse redirects, reject a response over 10 MB and cut an error body to 1 KB.

After reranking, `RagResult.score` holds the reranker's score; without reranking, or after a fallback, it holds the fused score. Do not compare scores across the two.

## Related

- [Tune relevance](/how-to/tune-relevance)
- [Monitor searches](/how-to/observability)
- [RagPipeline reference](/reference/rag-pipeline)
- [Interfaces reference](/reference/interfaces)
- [Fusion and reranking](/explanation/fusion-and-reranking)
