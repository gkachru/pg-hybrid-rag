/**
 * Thrown when an attribute filter is requested but the configured database / FTS strategy cannot
 * apply it inside every search leg. Failing closed (instead of silently ignoring the filter)
 * prevents a search from returning rows the caller explicitly excluded.
 */
export class AttributeFiltersUnsupportedError extends Error {
  constructor(
    message = "Attribute filters are not supported by the configured database/FTS strategy",
  ) {
    super(message);
    this.name = "AttributeFiltersUnsupportedError";
  }
}

/** Thrown when the configured RagDatabase does not implement an optional capability. */
export class CapabilityUnsupportedError extends Error {
  constructor(capability: string) {
    super(`RagDatabase does not support ${capability}`);
    this.name = "CapabilityUnsupportedError";
  }
}

/** Thrown when a reference source/chunk does not exist for the tenant. */
export class ReferenceNotFoundError extends Error {
  constructor(sourceType: string, sourceId: string, chunkIndex?: string) {
    super(
      `Reference not found: ${sourceType}/${sourceId}${chunkIndex !== undefined ? `#${chunkIndex}` : ""}`,
    );
    this.name = "ReferenceNotFoundError";
  }
}

/**
 * Thrown when a batched `deleteOlderThan` fails after earlier batches already committed.
 * `deleted` is the number of rows those batches removed; `cause` is the original error.
 */
export class RetentionIncompleteError extends Error {
  readonly deleted: number;
  constructor(deleted: number, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(`deleteOlderThan failed after deleting ${deleted} rows: ${reason}`, { cause });
    this.name = "RetentionIncompleteError";
    this.deleted = deleted;
  }
}

/** Thrown when an export cursor is malformed or belongs to a different export window. */
export class InvalidCursorError extends Error {
  constructor(reason: string) {
    super(`Invalid export cursor: ${reason}`);
    this.name = "InvalidCursorError";
  }
}
