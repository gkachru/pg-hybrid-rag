# Rerankers

The package ships two HTTP implementations of [`RerankerProvider`](/reference/interfaces#rerankerprovider). For usage, see [Rerank results](/how-to/rerank).

```ts
import { CohereCompatibleReranker, RagPipeline, TeiReranker } from "pg-hybrid-rag";

const reranker = new CohereCompatibleReranker({
  baseUrl: "http://localhost:7997",
  model: "BAAI/bge-reranker-v2-m3",
});
const tei = new TeiReranker({ baseUrl: "http://localhost:8080" });
const pipeline = new RagPipeline({ tenantId, db, embedder, reranker });
```

## Configuration

| Option | Type | Default | Description |
|---|---|---|---|
| `baseUrl` | `string` | required | The request goes to `<baseUrl>/rerank`. Must be an `http` or `https` URL without a user name or password; otherwise the call throws, without printing the URL. |
| `apiKey` | `string` | none | Sent as `Authorization: Bearer <apiKey>`. |
| `model` | `string` | required | `CohereCompatibleReranker` only. |
| `batchSize` | `number` | `32` | `TeiReranker` only: maximum texts per request, matching TEI's default `--max-client-batch-size`. Raise it only when the server's limit is higher. Must be a positive integer. |
| `timeoutMs` | `number` | `5000` | Per request; `0` disables it. A timed-out request is not retried. |
| `maxRetries` | `number` | `1` | Retries on 429, 5xx and network errors. |
| `retryBaseDelayMs` | `number` | `250` | Base delay for exponential backoff. |

## Request and response

| Class | Request body | Expected response |
|---|---|---|
| `CohereCompatibleReranker` | `{ model, query, documents }` | `{ results: [{ index, relevance_score }] }` |
| `TeiReranker` | `{ query, texts, truncate: true }` | `[{ index, score }]` |

`rerank(query, results, topN)` returns the inputs with `score` replaced by the service's score, best first, cut to `topN`. Inputs the service does not score are left out. An empty input returns `[]` without a request.

`TeiReranker` sends more than `batchSize` results as parallel requests and ranks all scores together. If any request fails, the call fails.

## Errors

An `apiKey` that is not a valid HTTP header value throws an `Error` that does not include the key, before any request. A non-OK status throws [`RerankerApiError`](/reference/errors#rerankerapierror), with the key redacted from the response body, which is cut to 1 KB. A response of another shape, one that scores none of a non-empty input, or one with a bad or repeated `index` or a non-numeric score, throws [`RerankerResponseError`](/reference/errors#rerankerresponseerror), which is not retried. Inside `RagPipeline`, a failed rerank logs a warning and returns the fused results.

A redirect is refused, so that the query and documents are not sent to another host. A response over 10 MB throws `RerankerResponseError`. Request failures are plain errors without the URL, the key or a `cause`, for example `Reranker request failed (ECONNREFUSED)`.

Because timeouts are not retried, a service that does not answer costs about `timeoutMs` per search, and once per language step with `fallbackLanguages`.
