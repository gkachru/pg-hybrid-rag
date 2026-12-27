import { CapabilityUnsupportedError } from "./errors.js";
import type {
  EmbeddingProvider,
  Normalizer,
  RagDatabase,
  RagLogger,
  Segmenter,
  TextChunker,
} from "./interfaces.js";
import { normalizeAttributes, serializeAttributes } from "./metadata/attributes.js";
import type { AttributeInput, AttributeLimits, Chunk } from "./types.js";

const DEFAULT_RETENTION_BATCH_SIZE = 5000;
const MAX_RETENTION_BATCH_SIZE = 50000;

const noopLogger: RagLogger = {
  info: () => {},
  warn: () => {},
};

export interface RagIndexerConfig {
  tenantId: string;
  db: RagDatabase;
  embedder: EmbeddingProvider;
  /** Optional lexical normalizer; applied to content for the `content_normalized` column. */
  normalizer?: Normalizer;
  /** Optional word segmenter; applied AFTER the normalizer to content_normalized (Thai/CJK). */
  segmenter?: Segmenter;
  logger?: RagLogger;
  /** Overrides for the per-article attribute limits (defaults: DEFAULT_ATTRIBUTE_LIMITS). */
  attributeLimits?: Partial<AttributeLimits>;
  /** Splits raw text for `indexText`. */
  chunker?: TextChunker;
}

export interface IndexTextOptions {
  /** Language of the text; wins over `metadata.language`. */
  language: string;
  /** Stamped on every chunk. */
  metadata?: Record<string, string>;
  attributes?: AttributeInput[];
}

/** Precomputed embeddings: one per chunk, each a non-empty vector of finite numbers, same length. */
function assertValidEmbeddings(embeddings: number[][], chunkCount: number): void {
  if (!Array.isArray(embeddings) || embeddings.length !== chunkCount) {
    throw new Error(
      `embeddings has ${Array.isArray(embeddings) ? embeddings.length : "no"} entries for ${chunkCount} chunks`,
    );
  }
  const dim = embeddings[0]?.length;
  embeddings.forEach((v, i) => {
    if (!Array.isArray(v) || v.length === 0) {
      throw new Error(`embeddings[${i}] must be a non-empty array of numbers`);
    }
    if (v.length !== dim) {
      throw new Error(`embeddings[${i}] has ${v.length} dimensions, expected ${dim}`);
    }
    if (!v.every((x) => typeof x === "number" && Number.isFinite(x))) {
      throw new Error(`embeddings[${i}] must contain only finite numbers`);
    }
  });
}

export class RagIndexer {
  private tenantId: string;
  private db: RagDatabase;
  private embedder: EmbeddingProvider;
  private normalizer?: Normalizer;
  private segmenter?: Segmenter;
  private logger: RagLogger;
  private attributeLimits?: Partial<AttributeLimits>;
  private chunker?: TextChunker;

  constructor(config: RagIndexerConfig) {
    this.attributeLimits = config.attributeLimits;
    this.chunker = config.chunker;
    this.tenantId = config.tenantId;
    this.db = config.db;
    this.embedder = config.embedder;
    this.normalizer = config.normalizer;
    this.segmenter = config.segmenter;
    this.logger = config.logger ?? noopLogger;
  }

  /**
   * Index chunks into rag_documents.
   * Atomically replaces existing chunks for the same source (DELETE + INSERT in one transaction)
   * so a failed insert can't leave the source with its old chunks deleted and nothing in place.
   * An empty `chunks` array means the source now has no content: its existing chunks are deleted
   * and 0 is returned.
   */
  async index(
    sourceType: string,
    sourceId: string,
    chunks: Chunk[],
    language = "en",
    options: { attributes?: AttributeInput[]; embeddings?: number[][] } = {},
  ): Promise<number> {
    // Caller-supplied vectors are validated before any db or embedder work.
    if (options.embeddings) assertValidEmbeddings(options.embeddings, chunks.length);

    if (chunks.length === 0) {
      // Replacing with nothing: drop the old chunks so stale content stops matching searches.
      await this.db.deleteBySource(this.tenantId, sourceType, sourceId);
      this.logger.info(
        { tenantId: this.tenantId, sourceType, sourceId, chunks: 0 },
        "Documents indexed",
      );
      return 0;
    }

    // Validate/normalize once, before embedding, so bad attributes fail before any embedding cost.
    // The same serialized string is stamped on every chunk row of the article.
    const attributes = serializeAttributes(
      normalizeAttributes(options.attributes ?? [], this.attributeLimits),
    );

    // Embed all chunks, unless the caller supplied precomputed vectors (embedder is not called).
    const embeddings =
      options.embeddings ?? (await this.embedder.embedDocuments(chunks.map((c) => c.content)));

    // Guard against an embedder that drops or duplicates inputs: a count mismatch
    // would otherwise yield undefined embeddings or silently misaligned vectors.
    if (embeddings.length !== chunks.length) {
      throw new Error(
        `Embedder returned ${embeddings.length} embeddings for ${chunks.length} chunks`,
      );
    }

    // Build the chunk rows. content stays raw (display + dense embedding); content_normalized
    // feeds the lexical legs. Identity when no normalizer is injected (non-Arabic unaffected).
    // Prefer each chunk's own language (the Chunker sizes chunks from it) so the
    // tsvector trigger stems correctly and the `languages` filter stays accurate.
    const values = await Promise.all(
      chunks.map(async (chunk, i) => {
        const lang = chunk.metadata.language ?? language;
        const content = chunk.content;
        let contentNormalized = this.normalizer
          ? await this.normalizer.normalize(content, lang)
          : content;
        if (this.segmenter) {
          contentNormalized = await this.segmenter.segment(contentNormalized, lang);
        }
        return {
          sourceType,
          sourceId,
          chunkIndex: String(chunk.index),
          content,
          contentNormalized,
          language: lang,
          embedding: embeddings[i],
          metadata: JSON.stringify(chunk.metadata),
          attributes,
        };
      }),
    );

    // Replace the source's chunks atomically: the DELETE of the old chunks and the INSERT of the
    // new ones happen in one transaction, so a failed INSERT rolls the DELETE back rather than
    // leaving the source empty (silent data loss on a routine re-index).
    await this.db.replaceSource(this.tenantId, sourceType, sourceId, values);

    this.logger.info(
      { tenantId: this.tenantId, sourceType, sourceId, chunks: chunks.length },
      "Documents indexed",
    );

    return chunks.length;
  }

  /**
   * Chunk `text` with the configured chunker and index it, replacing the source's chunks.
   * Returns the number of chunks; text that yields none deletes the source.
   */
  async indexText(
    sourceType: string,
    sourceId: string,
    text: string,
    options: IndexTextOptions,
  ): Promise<number> {
    const { language, metadata, attributes } = options;
    if (!this.chunker) {
      throw new Error("RagIndexer.indexText requires `chunker` on the RagIndexer config");
    }
    if (!language?.trim()) {
      throw new Error("RagIndexer.indexText requires a non-blank `language`");
    }
    // The language goes into the metadata so the chunker sizes, and the trigger stems, by it.
    const chunks = await this.chunker.chunk(text, { ...metadata, language });
    return this.index(sourceType, sourceId, chunks, language, { attributes });
  }

  /**
   * Delete this tenant's chunks of the given source types created before `olderThan`, in batches
   * (default 5000 rows, valid 1-50000). Returns the total number of rows deleted.
   */
  async deleteOlderThan(
    sourceTypes: string[],
    olderThan: Date,
    options: { batchSize?: number } = {},
  ): Promise<number> {
    const deleteOlderThan = this.db.deleteOlderThan?.bind(this.db);
    if (!deleteOlderThan) throw new CapabilityUnsupportedError("deleteOlderThan");
    if (!Array.isArray(sourceTypes) || sourceTypes.length === 0) {
      throw new Error("sourceTypes must be a non-empty array");
    }
    if (!(olderThan instanceof Date) || Number.isNaN(olderThan.getTime())) {
      throw new Error("olderThan must be a valid Date");
    }
    const batchSize = options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE;
    if (!(Number.isInteger(batchSize) && batchSize >= 1 && batchSize <= MAX_RETENTION_BATCH_SIZE)) {
      throw new Error(
        `batchSize must be an integer between 1 and ${MAX_RETENTION_BATCH_SIZE} (got ${batchSize})`,
      );
    }
    const deleted = await deleteOlderThan({
      tenantId: this.tenantId,
      sourceTypes,
      olderThan,
      batchSize,
    });
    this.logger.info(
      { tenantId: this.tenantId, sourceTypes, olderThan: olderThan.toISOString(), deleted },
      "Old documents deleted",
    );
    return deleted;
  }

  /**
   * Delete all indexed documents for a source.
   */
  async deleteSource(sourceType: string, sourceId: string): Promise<void> {
    await this.db.deleteBySource(this.tenantId, sourceType, sourceId);
  }
}
