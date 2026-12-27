import type { RerankerProvider } from "../interfaces.js";
import type { RagResult } from "../types.js";
import { defineHidden } from "./httpClient.js";
import { applyScores, postRerank, type RerankHttpConfig } from "./rerankHttp.js";

export interface CohereCompatibleRerankerConfig extends RerankHttpConfig {
  model: string;
}

/**
 * Reranker for a Cohere-style `POST <baseUrl>/rerank` endpoint (Infinity and several hosted APIs):
 * `{ model, query, documents }` in, `{ results: [{ index, relevance_score }] }` out.
 */
export class CohereCompatibleReranker implements RerankerProvider {
  /** Hidden from util.inspect and JSON.stringify: it holds the apiKey. */
  private declare readonly config: CohereCompatibleRerankerConfig;

  constructor(config: CohereCompatibleRerankerConfig) {
    defineHidden(this, "config", config);
  }

  async rerank(query: string, results: RagResult[], topN: number): Promise<RagResult[]> {
    if (results.length === 0) return [];
    const payload = await postRerank(this.config, {
      model: this.config.model,
      query,
      documents: results.map((r) => r.content),
    });
    const entries = (payload as { results?: unknown } | null | undefined)?.results;
    return applyScores(results, entries, "relevance_score", topN);
  }
}
