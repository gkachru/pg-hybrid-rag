import type { ExportRow, ExportVectorsParams } from "../types.js";
import { buildExportSql, parseVector } from "./exportSql.js";
import type { PgContext } from "./pgContext.js";

function parseMetadata(raw: unknown): Record<string, string> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, string>;
  if (typeof raw !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

function parseEmbedding(row: Record<string, unknown>): number[] {
  const raw = row.embedding_text ?? row.embedding;
  if (Array.isArray(raw)) return raw.map(Number);
  return parseVector(String(raw));
}

/** One keyset page of stored vectors, mapped to ExportRow. The SQL limit is `p.limit`. */
export async function exportVectors(ctx: PgContext, p: ExportVectorsParams): Promise<ExportRow[]> {
  const { sql, params } = buildExportSql(p, ctx.table);
  const rows = await ctx.txProvider.withConnection((client) =>
    client.query<Record<string, unknown>>(sql, params),
  );
  return rows.map((row) => ({
    id: String(row.id),
    sourceType: String(row.source_type),
    sourceId: row.source_id == null ? null : String(row.source_id),
    chunkIndex: String(row.chunk_index),
    embedding: parseEmbedding(row),
    metadata: parseMetadata(row.metadata),
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(String(row.created_at)),
    createdAtText: String(row.created_at_text ?? ""),
  }));
}
