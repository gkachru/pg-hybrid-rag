import type { ExportVectorsParams } from "../types.js";

/** Parse pgvector text output (`[1,2.5,...]`) into numbers; throws on anything non-finite or malformed. */
export function parseVector(text: string): number[] {
  const t = text.trim();
  if (!t.startsWith("[") || !t.endsWith("]")) {
    throw new Error('Invalid vector text: expected "[...]"');
  }
  const inner = t.slice(1, -1).trim();
  if (inner === "") throw new Error("Invalid vector text: empty vector");
  return inner.split(",").map((part) => {
    const s = part.trim();
    const n = s === "" ? Number.NaN : Number(s);
    if (!Number.isFinite(n)) throw new Error(`Invalid vector component: "${s}"`);
    return n;
  });
}

/** Keyset-paginated export of embeddings ordered by (created_at, id). */
export function buildExportSql(p: ExportVectorsParams): { sql: string; params: unknown[] } {
  const params: unknown[] = [p.tenantId];
  const add = (v: unknown): string => {
    params.push(v);
    return `$${params.length}`;
  };
  const where = [
    "tenant_id = $1",
    `created_at < ${add(p.createdBefore.toISOString())}::timestamptz`,
  ];
  if (p.createdAfter) {
    where.push(`created_at >= ${add(p.createdAfter.toISOString())}::timestamptz`);
  }
  if (p.sourceTypes && p.sourceTypes.length > 0) {
    for (const s of p.sourceTypes) {
      if (s.includes(",")) throw new Error(`sourceTypes value must not contain a comma: "${s}"`);
    }
    where.push(`source_type = ANY(string_to_array(${add(p.sourceTypes.join(","))}::text, ','))`);
  }
  if (p.after) {
    const a = add(p.after.createdAt);
    const b = add(p.after.id);
    // ::text first: drivers (postgres.js) serialize timestamptz-typed params via Date, truncating
    // the microsecond keyset key to milliseconds and re-returning rows tied on created_at.
    where.push(`(created_at, id) > (${a}::text::timestamptz, ${b}::uuid)`);
  }
  const limit = add(p.limit);
  const sql = `SELECT id, source_type, source_id, chunk_index, embedding::text AS embedding_text, metadata, created_at, created_at::text AS created_at_text
FROM rag_documents
WHERE ${where.join("\n  AND ")}
ORDER BY created_at, id
LIMIT ${limit}`;
  return { sql, params };
}
