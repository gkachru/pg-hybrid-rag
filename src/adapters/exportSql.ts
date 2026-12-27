import type { ExportVectorsParams } from "../types.js";
import { assertIdentifier, DEFAULT_TABLE } from "./tableName.js";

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

/**
 * Keyset-paginated export of embeddings ordered by (created_at, id).
 *
 * The page is chosen on narrow `(id, created_at)` rows first, then the wide columns (`embedding::text`,
 * `metadata`, `to_char`) are fetched for just those rows by primary key (late projection), so a page never
 * sorts or spills full embeddings. Each candidate scan is an ordered `LIMIT` over one btree:
 *  - one source type: `source_type = $n` on idx_rag_source_created (tenant, source_type, created_at, id);
 *  - several types: one such ordered `LIMIT` subquery per type, `UNION ALL`ed and merged (an
 *    `= ANY(array)` predicate cannot be served in `created_at` order and re-sorts the whole window);
 *  - no types (all of the tenant): idx_rag_tenant_created (tenant, created_at, id), migration 024.
 */
export function buildExportSql(
  p: ExportVectorsParams,
  table = DEFAULT_TABLE,
): { sql: string; params: unknown[] } {
  const source = assertIdentifier(table);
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
  if (p.after) {
    const a = add(p.after.createdAt);
    const b = add(p.after.id);
    // ::text first: drivers (postgres.js) serialize timestamptz-typed params via Date, truncating
    // the microsecond keyset key to milliseconds and re-returning rows tied on created_at.
    where.push(`(created_at, id) > (${a}::text::timestamptz, ${b}::uuid)`);
  }
  const types = [...new Set(p.sourceTypes ?? [])];
  for (const s of types) {
    if (s.includes(",")) throw new Error(`sourceTypes value must not contain a comma: "${s}"`);
  }
  const typeParams = types.map((s) => add(s));
  const limit = add(p.limit);

  const candidates = (extra?: string): string =>
    `SELECT id, created_at FROM ${source}
    WHERE ${[...where, ...(extra ? [extra] : [])].join("\n      AND ")}
    ORDER BY created_at, id
    LIMIT ${limit}`;

  const page =
    typeParams.length > 1
      ? `SELECT id, created_at FROM (
    ${typeParams.map((t) => `(${candidates(`source_type = ${t}`)})`).join("\n    UNION ALL\n    ")}
  ) u
  ORDER BY created_at, id
  LIMIT ${limit}`
      : candidates(typeParams.length === 1 ? `source_type = ${typeParams[0]}` : undefined);

  // The keyset key is emitted as UTC ISO-8601 with microseconds, independent of the session's
  // DateStyle/TimeZone, so a cursor parses to the same instant on any pooled connection.
  const sql = `SELECT d.id, d.source_type, d.source_id, d.chunk_index, d.embedding::text AS embedding_text, d.metadata, d.created_at, to_char(d.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_text
FROM (
  ${page}
) p
JOIN ${source} d ON d.id = p.id AND d.tenant_id = $1
ORDER BY p.created_at, p.id
LIMIT ${limit}`;
  return { sql, params };
}
