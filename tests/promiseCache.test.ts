import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { PENDING_SHARE_MS, PromiseCache } from "../src/promiseCache.js";

const T0 = 1_000_000_000;
const TTL = 30_000;
const at = (ms: number) => setSystemTime(new Date(T0 + ms));

/** Loads that settle on demand, in the order they were started. */
function manualLoads() {
  const started: Array<{ resolve: (value: string) => void; reject: (err: Error) => void }> = [];
  const load = () =>
    new Promise<string>((resolve, reject) => {
      started.push({ resolve, reject });
    });
  return { started, load };
}

describe("PromiseCache", () => {
  beforeEach(() => at(0));
  afterEach(() => {
    setSystemTime();
  });

  it("shares a pending load and keeps its result until the TTL", async () => {
    const cache = new PromiseCache<string>(TTL);
    const { started, load } = manualLoads();
    const first = cache.get("k", load);
    expect(cache.get("k", load)).toBe(first);
    started[0].resolve("a");
    expect(await first).toBe("a");

    at(TTL - 1);
    expect(cache.get("k", load)).toBe(first);
    at(TTL);
    expect(cache.get("k", load)).not.toBe(first);
    expect(started.length).toBe(2);
  });

  it("counts the TTL from the end of the load", async () => {
    const cache = new PromiseCache<string>(TTL);
    const { started, load } = manualLoads();
    const first = cache.get("k", load);
    at(5_000);
    started[0].resolve("a");
    await first;
    at(TTL + 4_999);
    expect(cache.peek("k")).toBe(first);
    at(TTL + 5_000);
    expect(cache.peek("k")).toBeUndefined();
  });

  it("keeps keys apart", async () => {
    const cache = new PromiseCache<string>(TTL);
    expect(await cache.get("a", async () => "1")).toBe("1");
    expect(await cache.get("b", async () => "2")).toBe("2");
    expect(await cache.get("a", async () => "3")).toBe("1");
  });

  it("does not share an entry stored with another tag", async () => {
    const cache = new PromiseCache<string>(TTL);
    await cache.get("k", async () => "a", "v1");
    expect(cache.peek("k", "v2")).toBeUndefined();
    expect(await cache.get("k", async () => "b", "v2")).toBe("b");
    expect(cache.peek("k", "v1")).toBeUndefined();
  });

  it("does not keep a rejection", async () => {
    const cache = new PromiseCache<string>(TTL);
    const { started, load } = manualLoads();
    const first = cache.get("k", load);
    const second = cache.get("k", load);
    started[0].reject(new Error("down"));
    await expect(first).rejects.toThrow("down");
    await expect(second).rejects.toThrow("down");
    expect(await cache.get("k", async () => "a")).toBe("a");
  });

  it("stores nothing when the load throws synchronously", () => {
    const cache = new PromiseCache<string>(TTL);
    const fail = () => {
      throw new Error("sync");
    };
    expect(() => cache.get("k", fail)).toThrow("sync");
    expect(cache.peek("k")).toBeUndefined();
  });

  it("stops sharing a load that has been pending for too long", async () => {
    const cache = new PromiseCache<string>(TTL);
    const { started, load } = manualLoads();
    const hung = cache.get("k", load);
    at(PENDING_SHARE_MS);
    expect(cache.get("k", load)).toBe(hung);
    at(PENDING_SHARE_MS + 1);
    const second = cache.get("k", load);
    expect(second).not.toBe(hung);

    started[1].resolve("new");
    await second;
    started[0].resolve("old");
    expect(await hung).toBe("old"); // its own caller still gets it
    expect(cache.peek("k")).toBe(second);
  });

  it("does not let a replaced load that fails drop the newer one", async () => {
    const cache = new PromiseCache<string>(TTL);
    const { started, load } = manualLoads();
    const first = cache.get("k", load);
    const second = cache.refresh("k", load);
    expect(cache.holds("k", first)).toBe(false);
    expect(cache.holds("k", second)).toBe(true);
    started[0].reject(new Error("old"));
    await expect(first).rejects.toThrow("old");
    expect(cache.peek("k")).toBe(second);
  });

  it("does not cache a load that delete() dropped while it was pending", async () => {
    const cache = new PromiseCache<string>(TTL);
    const { started, load } = manualLoads();
    const dropped = cache.get("a", load);
    const kept = cache.get("b", load);
    cache.delete((key) => key === "a");
    expect(cache.holds("a", dropped)).toBe(false);
    expect(cache.peek("b")).toBe(kept);
    started[0].resolve("old");
    expect(await dropped).toBe("old");
    expect(cache.peek("a")).toBeUndefined();
  });
});
