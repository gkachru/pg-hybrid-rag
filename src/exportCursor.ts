import { InvalidCursorError } from "./errors.js";

export interface ExportCursor {
  createdAt: string;
  id: string;
  window: string;
}

/** Stable identity of an export window; a cursor is only valid for the window that issued it. */
export function windowKey(w: {
  sourceTypes?: string[];
  createdAfter?: Date;
  createdBefore: Date;
}): string {
  const types = [...(w.sourceTypes ?? [])].sort().join(",");
  return `${w.createdAfter?.toISOString() ?? ""}|${w.createdBefore.toISOString()}|${types}`;
}

export function encodeCursor(c: ExportCursor): string {
  return Buffer.from(JSON.stringify({ v: 1, c: c.createdAt, i: c.id, w: c.window })).toString(
    "base64url",
  );
}

/** A real cursor is ~200 chars; anything far longer is not one of ours. */
const MAX_CURSOR_LENGTH = 2048;
/** The keyset timestamp as exportSql emits it: UTC ISO-8601 with microseconds. */
const CURSOR_TS_RE = /^\d{4,}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function decodeCursor(token: string, window: string): ExportCursor {
  if (!token) throw new InvalidCursorError("empty cursor");
  if (typeof token !== "string" || token.length > MAX_CURSOR_LENGTH) {
    throw new InvalidCursorError("malformed cursor");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  } catch {
    throw new InvalidCursorError("malformed cursor");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new InvalidCursorError("malformed cursor");
  }
  const o = raw as Record<string, unknown>;
  if (o.v !== 1) throw new InvalidCursorError("unsupported cursor version");
  if (typeof o.c !== "string" || typeof o.i !== "string" || typeof o.w !== "string") {
    throw new InvalidCursorError("malformed cursor");
  }
  if (o.w !== window) throw new InvalidCursorError("cursor does not match the export window");
  // Checked here so a tampered key fails as InvalidCursorError, not as a Postgres cast error.
  if (!CURSOR_TS_RE.test(o.c) || !UUID_RE.test(o.i)) {
    throw new InvalidCursorError("malformed cursor");
  }
  return { createdAt: o.c, id: o.i, window: o.w };
}
