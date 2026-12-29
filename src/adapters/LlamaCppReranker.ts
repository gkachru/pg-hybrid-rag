import type { RerankerProvider } from "../interfaces.js";
import type { RagResult } from "../types.js";
import { defineHidden } from "./httpClient.js";
import { applyScores, postRerank, type RerankHttpConfig, rerankInParts } from "./rerankHttp.js";

export interface LlamaCppRerankerConfig extends Omit<RerankHttpConfig, "baseUrl"> {
  /**
   * One server, or several running the same model. With several, each search's candidates are
   * split evenly between them and sent in parallel; if any request fails, the whole call fails.
   */
  baseUrl: string | readonly string[];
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
  /** Hidden for the same reason as `config`. */
  private declare readonly baseUrls: readonly string[];

  constructor(config: LlamaCppRerankerConfig) {
    defineHidden(this, "config", config);
    const { baseUrl } = config;
    defineHidden(this, "baseUrls", Array.isArray(baseUrl) ? [...baseUrl] : [baseUrl]);
    if (this.baseUrls.length === 0) {
      throw new Error("LlamaCppReranker baseUrl must name at least one server");
    }
  }

  async rerank(query: string, results: RagResult[], topN: number): Promise<RagResult[]> {
    if (results.length === 0) return [];
    const { model, normalizeScores = true } = this.config;
    const size = Math.ceil(results.length / this.baseUrls.length);
    const ranked = await rerankInParts(results, size, topN, async (part, i, signal) => {
      const payload = await postRerank(
        { ...this.config, baseUrl: this.baseUrls[i] },
        { ...(model ? { model } : {}), query, documents: part.map((r) => r.content) },
        signal,
      );
      const entries = (payload as { results?: unknown } | null | undefined)?.results;
      // Indexes in the response are relative to this part.
      return applyScores(part, entries, "relevance_score", part.length);
    });
    if (!normalizeScores) return ranked;
    // Converted after sorting: high logits all round to 1 and would lose their order.
    return ranked.map((r) => ({ ...r, score: 1 / (1 + Math.exp(-r.score)) }));
  }
}
