/** A load pending longer than this may be hung, so later callers start their own. */
export const PENDING_SHARE_MS = 10_000;

interface Entry<T> {
  promise: Promise<T>;
  tag: string;
  startedAt: number;
  loadedAt?: number;
}

/**
 * Promises by key, shared while pending (up to `pendingMs`) and then kept for `ttlMs`. A
 * rejection is never kept. A replaced or dropped load still resolves for its own callers only.
 */
export class PromiseCache<T> {
  private entries = new Map<string, Entry<T>>();

  constructor(
    private readonly ttlMs: number,
    private readonly pendingMs: number = PENDING_SHARE_MS,
  ) {}

  get(key: string, load: () => Promise<T>, tag = ""): Promise<T> {
    return this.peek(key, tag) ?? this.refresh(key, load, tag);
  }

  /** The usable promise for `key`, if it was stored with the same `tag`. */
  peek(key: string, tag = ""): Promise<T> | undefined {
    const entry = this.entries.get(key);
    if (entry?.tag !== tag) return undefined;
    const { loadedAt, startedAt } = entry;
    const usable =
      loadedAt === undefined
        ? Date.now() - startedAt <= this.pendingMs
        : Date.now() - loadedAt < this.ttlMs;
    return usable ? entry.promise : undefined;
  }

  /** Load again, replacing what is cached. */
  refresh(key: string, load: () => Promise<T>, tag = ""): Promise<T> {
    const entry: Entry<T> = { promise: load(), tag, startedAt: Date.now() };
    this.entries.set(key, entry);
    entry.promise.then(
      () => {
        entry.loadedAt = Date.now();
      },
      () => {
        if (this.entries.get(key) === entry) this.entries.delete(key);
      },
    );
    return entry.promise;
  }

  /** False once `promise` has been replaced or dropped. */
  holds(key: string, promise: Promise<T>): boolean {
    return this.entries.get(key)?.promise === promise;
  }

  delete(matches: (key: string) => boolean): void {
    for (const key of this.entries.keys()) {
      if (matches(key)) this.entries.delete(key);
    }
  }
}
