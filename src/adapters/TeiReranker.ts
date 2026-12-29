import type { RerankerProvider } from "../interfaces.js";
import type { RagResult } from "../types.js";
import { defineHidden } from "./httpClient.js";
import { applyScores, postRerank, type RerankHttpConfig, rerankInParts } from "./rerankHttp.js";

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
    return rerankInParts(results, this.batchSize, topN, async (batch, _i, signal) => {
      const body = { query, texts: batch.map((r) => r.content), truncate: true };
      const payload = await postRerank(this.config, body, signal);
      // Indexes in the response are relative to this batch.
      return applyScores(batch, payload, "score", batch.length);
    });
  }
}
