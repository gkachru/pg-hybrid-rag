import { CapabilityUnsupportedError } from "./errors.js";
import { decodeCursor, encodeCursor, windowKey } from "./exportCursor.js";
import type { RagDatabase } from "./interfaces.js";
import type { ExportPage, ExportVectorsOptions } from "./types.js";

const DEFAULT_PAGE_SIZE = 1000;
const MAX_PAGE_SIZE = 10000;

export interface RagExporterConfig {
  tenantId: string;
  db: RagDatabase;
}

/** Keyset-paginated export of stored embeddings for one tenant. */
export class RagExporter {
  private tenantId: string;
  private db: RagDatabase;

  constructor(config: RagExporterConfig) {
    this.tenantId = config.tenantId;
    this.db = config.db;
  }

  async exportVectors(options: ExportVectorsOptions): Promise<ExportPage> {
    const { createdBefore, createdAfter, sourceTypes, cursor } = options;
    if (!(createdBefore instanceof Date) || Number.isNaN(createdBefore.getTime())) {
      throw new Error("createdBefore is required and must be a valid Date");
    }
    if (createdAfter !== undefined) {
      if (!(createdAfter instanceof Date) || Number.isNaN(createdAfter.getTime())) {
        throw new Error("createdAfter must be a valid Date");
      }
      if (createdAfter.getTime() >= createdBefore.getTime()) {
        throw new Error("createdAfter must be earlier than createdBefore");
      }
    }
    const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
      throw new Error(`pageSize must be an integer between 1 and ${MAX_PAGE_SIZE}`);
    }
    if (!this.db.exportVectors) throw new CapabilityUnsupportedError("exportVectors");

    const window = windowKey({ sourceTypes, createdAfter, createdBefore });
    const after = cursor
      ? (() => {
          const c = decodeCursor(cursor, window);
          return { createdAt: c.createdAt, id: c.id };
        })()
      : undefined;

    const fetched = await this.db.exportVectors({
      tenantId: this.tenantId,
      sourceTypes,
      createdAfter,
      createdBefore,
      after,
      limit: pageSize + 1,
    });

    const hasMore = fetched.length > pageSize;
    const page = hasMore ? fetched.slice(0, pageSize) : fetched;
    const last = page[page.length - 1];
    const nextCursor =
      hasMore && last ? encodeCursor({ createdAt: last.createdAtText, id: last.id, window }) : null;
    const rows = page.map(({ createdAtText: _omit, ...rest }) => rest);
    return { rows, nextCursor };
  }
}
