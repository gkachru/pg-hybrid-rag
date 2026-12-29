import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { CachingStopWordsLoader } from "../src/adapters/CachingStopWordsLoader.js";
import { CachingSynonymLoader } from "../src/adapters/CachingSynonymLoader.js";
import type { SqlClient, TransactionProvider } from "../src/interfaces.js";

const T0 = 1_000_000_000;
const direct: TransactionProvider = { withConnection: async (fn) => fn({} as SqlClient) };

type Load = () => Promise<never[]>;
const loaders = {
  CachingStopWordsLoader: (loadFn: Load, txProvider = direct) =>
    new CachingStopWordsLoader({ txProvider, loadFn }),
  CachingSynonymLoader: (loadFn: Load, txProvider = direct) =>
    new CachingSynonymLoader({ txProvider, loadFn }),
};

for (const [name, make] of Object.entries(loaders)) {
  describe(`${name} caching`, () => {
    afterEach(() => {
      setSystemTime();
    });

    it("shares one query between concurrent loads and keeps tenants apart", async () => {
      let calls = 0;
      const loader = make(async () => {
        calls++;
        return [];
      });
      const [a, b] = await Promise.all([loader.load("t1"), loader.load("t1")]);
      expect(a).toBe(b);
      expect(calls).toBe(1);
      expect(await loader.load("t2")).not.toBe(a);
      loader.invalidate("t2");
      expect(await loader.load("t1")).toBe(a);
      expect(calls).toBe(2);
    });

    it("queries again after 30 seconds", async () => {
      let calls = 0;
      const loader = make(async () => {
        calls++;
        return [];
      });
      setSystemTime(new Date(T0));
      await loader.load("t1");
      setSystemTime(new Date(T0 + 29_999));
      await loader.load("t1");
      expect(calls).toBe(1);
      setSystemTime(new Date(T0 + 30_000));
      await loader.load("t1");
      expect(calls).toBe(2);
    });

    it("does not cache a failed load", async () => {
      let calls = 0;
      const loader = make(async () => {
        if (++calls === 1) throw new Error("down");
        return [];
      });
      await expect(loader.load("t1")).rejects.toThrow("down");
      expect((await loader.load("t1")).size).toBe(0);
    });

    it("does not cache rows when withConnection fails after reading them", async () => {
      let calls = 0;
      const loader = make(
        async () => {
          calls++;
          return [];
        },
        {
          withConnection: async (fn) => {
            const result = await fn({} as SqlClient);
            if (calls === 1) throw new Error("commit failed");
            return result;
          },
        },
      );
      await expect(loader.load("t1")).rejects.toThrow("commit failed");
      await loader.load("t1");
      expect(calls).toBe(2);
    });

    it("rejects when withConnection throws synchronously", async () => {
      const loader = make(async () => [], {
        withConnection: () => {
          throw new Error("no pool");
        },
      });
      let result: Promise<unknown> | undefined;
      expect(() => {
        result = loader.load("t1");
      }).not.toThrow();
      await expect(result).rejects.toThrow("no pool");
    });

    it("runs its own query when another has been pending for over 10 seconds", async () => {
      let calls = 0;
      const loader = make(() => {
        calls++;
        return calls === 1 ? new Promise<never[]>(() => {}) : Promise.resolve([]);
      });
      setSystemTime(new Date(T0));
      void loader.load("t1");
      setSystemTime(new Date(T0 + 10_001));
      expect((await loader.load("t1")).size).toBe(0);
      expect(calls).toBe(2);
    }, 1_000);
  });
}

it("loadMerged returns the same set until the words are loaded again", async () => {
  const loader = new CachingStopWordsLoader({
    txProvider: direct,
    loadFn: async () => [{ language: "en", word: "the" }],
  });
  const merged = await loader.loadMerged("t1");
  expect(await loader.loadMerged("t1")).toBe(merged);
  loader.invalidate("t1");
  expect(await loader.loadMerged("t1")).not.toBe(merged);
});
