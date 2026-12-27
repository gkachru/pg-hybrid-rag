import type { RerankerProvider } from "../interfaces.js";
import type { RagResult } from "../types.js";
import { defineHidden } from "./httpClient.js";
import { applyScores, postRerank, type RerankHttpConfig } from "./rerankHttp.js";

export interface TeiRerankerConfig extends RerankHttpConfig {
  /**
   * Max texts per request (default: 8, which common server settings accept). Raise it up to the
   * server's `max_client_batch_size` (reported by `GET /info`) for fewer requests.
   */
  batchSize?: number;
}

/**
 * Reranker for Hugging Face Text Embeddings Inference: `POST <baseUrl>/rerank` with
 * `{ query, texts }`, answered by an array of `{ index, score }`. More than `batchSize` results
 * are sent as parallel requests; if any of them fails, the whole call fails.
 */
export class TeiReranker implements RerankerProvider {
  private readonly batchSize: number;
  /** Hidden from util.inspect and JSON.stringify: it holds the apiKey. */
  private declare readonly config: TeiRerankerConfig;

  constructor(config: TeiRerankerConfig) {
    defineHidden(this, "config", config);
    this.batchSize = config.batchSize ?? 8;
    if (!Number.isInteger(this.batchSize) || this.batchSize < 1) {
      throw new Error(`TeiReranker batchSize must be a positive integer, got ${this.batchSize}`);
    }
  }

  async rerank(query: string, results: RagResult[], topN: number): Promise<RagResult[]> {
    const batches: RagResult[][] = [];
    for (let i = 0; i < results.length; i += this.batchSize) {
      batches.push(results.slice(i, i + this.batchSize));
    }
    const scored = await Promise.all(
      batches.map(async (batch) => {
        const payload = await postRerank(this.config, {
          query,
          texts: batch.map((r) => r.content),
          truncate: true,
        });
        // Indexes in the response are relative to this batch.
        return applyScores(batch, payload, "score", batch.length);
      }),
    );
    // A score belongs to one query-text pair, so scores from different batches compare.
    return scored
      .flat()
      .sort((a, b) => b.score - a.score)
      .slice(0, topN);
  }
}
