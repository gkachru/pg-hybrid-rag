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

export function decodeCursor(token: string, window: string): ExportCursor {
  if (!token) throw new InvalidCursorError("empty cursor");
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
  return { createdAt: o.c, id: o.i, window: o.w };
}
