import type { RerankerProvider } from "../interfaces.js";
import type { RagResult } from "../types.js";
import { defineHidden } from "./httpClient.js";
import { applyScores, postRerank, type RerankHttpConfig } from "./rerankHttp.js";

export interface LlamaCppRerankerConfig extends RerankHttpConfig {
  /** Only needed when the server hosts several models. */
  model?: string;
  /**
   * Apply the sigmoid to each score (default: true). BERT-style models such as bge-reranker-v2-m3
   * answer with raw logits, and the score cutoffs expect 0..1. Set false for models whose scores
   * are already 0..1, such as Qwen3 rerankers.
   */
  normalizeScores?: boolean;
}

/** Reranker for `llama-server --reranking` (`POST <baseUrl>/rerank`). */
export class LlamaCppReranker implements RerankerProvider {
  /** Hidden from util.inspect and JSON.stringify: it holds the apiKey. */
  private declare readonly config: LlamaCppRerankerConfig;

  constructor(config: LlamaCppRerankerConfig) {
    defineHidden(this, "config", config);
  }

  async rerank(query: string, results: RagResult[], topN: number): Promise<RagResult[]> {
    if (results.length === 0) return [];
    const { model, normalizeScores = true } = this.config;
    const payload = await postRerank(this.config, {
      ...(model ? { model } : {}),
      query,
      documents: results.map((r) => r.content),
    });
    const entries = (payload as { results?: unknown } | null | undefined)?.results;
    const ranked = applyScores(results, entries, "relevance_score", topN);
    if (!normalizeScores) return ranked;
    // Converted after sorting: high logits all round to 1 and would lose their order.
    return ranked.map((r) => ({ ...r, score: 1 / (1 + Math.exp(-r.score)) }));
  }
}
