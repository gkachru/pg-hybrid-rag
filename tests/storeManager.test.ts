import { afterAll, describe, expect, it, mock } from "bun:test";
import type { ProviderRegistry } from "../src/config/registry.js";
import type { StoreFeatures, StoreProviders } from "../src/config/types.js";
import { StoreError, UnknownProviderError } from "../src/errors.js";
import type { SqlClient, TransactionProvider } from "../src/interfaces.js";

const REAL = process.env.SUPERLITE_REAL === "1";
const DDL_PATH = "../src/stores/storeDdl.js";

// Fake store DDL (plan examples) unless SUPERLITE_REAL=1; restored after this file.
const realDdl = { ...(await import("../src/stores/storeDdl.js")) };
if (!REAL) {
  mock.module(DDL_PATH, () => ({
    storeTable: (name: string) =>
      name === "default"
        ? { table: "rag_documents", indexPrefix: "idx_rag_" }
        : { table: `rag_documents_${name}`, indexPrefix: `rs_${name}_` },
    buildCreateDdl: (name: string, dimensions: number) => [
      `CREATE TABLE rag_documents_${name} (embedding vector(${dimensions}))`,
    ],
    buildVectorIndexDdl: (t: { table: string }, f: StoreFeatures, lists: number) => [
      f.vectorchord
        ? `CREATE INDEX v ON ${t.table} USING vchordrq (embedding)`
        : `CREATE INDEX v ON ${t.table} USING ivfflat (embedding) WITH (lists = ${lists})`,
    ],
    listsForRows: (rows: number) =>
      rows <= 1_000_000 ? Math.max(100, Math.ceil(rows / 1000)) : Math.ceil(Math.sqrt(rows)),
  }));
}
afterAll(() => {
  if (!REAL) mock.module(DDL_PATH, () => realDdl);
});

const { StoreManager } = await import("../src/stores/StoreManager.js");
const { readFeatures, readStore } = await import("../src/stores/storeRows.js");

const fakeRegistry = {
  get(kind: string, type: string) {
    if (type !== "openai-compatible" && type !== "language") {
      throw new UnknownProviderError(kind, type, ["openai-compatible"]);
    }
    return {
      requiresConnection: type === "openai-compatible",
      parse(options: Record<string, unknown>) {
        if ("bogus" in options) throw new Error('unknown option "bogus"');
        return options;
      },
    };
  },
  dataOptionsChanged(
    _kind: string,
    a: { options?: Record<string, unknown> },
    b: { options?: Record<string, unknown> },
  ) {
    return ["model", "queryPrefix", "documentPrefix"].filter(
      (k) => a.options?.[k] !== b.options?.[k],
    );
  },
} as unknown as ProviderRegistry;

const registry: ProviderRegistry = REAL
  ? // biome-ignore lint/suspicious/noExplicitAny: the real factory may not exist yet
    ((await import("../src/config/registry.js")) as any).createDefaultRegistry()
  : fakeRegistry;

const embedder = {
  type: "openai-compatible",
  connection: "gpu-1",
  options: { model: "a", queryPrefix: "", documentPrefix: "" },
};
const def = { name: "e5", dimensions: 384, embedder };

interface Row {
  name: string;
  table_name: string;
  dimensions: number;
  config: unknown;
  status: string;
  schema_version: number;
}

function reverseKeys(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .reverse()
      .map(([k, v]) => [k, reverseKeys(v)]),
  );
}

function setup(
  opts: {
    tables?: string[];
    failOn?: string;
    reltuples?: number;
    features?: Partial<Record<"rls" | "force_rls" | "cjk" | "bm25" | "vectorchord", boolean>>;
    manageTransaction?: boolean;
    grantTo?: string[];
  } = {},
) {
  const rows = new Map<string, Row>();
  const log: string[] = [];
  const features = {
    rls: false,
    force_rls: false,
    cjk: false,
    bm25: false,
    vectorchord: false,
    ...opts.features,
  };
  const state = { reltuples: opts.reltuples ?? 5000 };
  const client: SqlClient = {
    query: async <T>(sql: string, params: unknown[]): Promise<T[]> => {
      log.push(sql);
      if (opts.failOn && sql.includes(opts.failOn)) throw new Error("ddl failed");
      const out = (r: unknown[]) => r as T[];
      if (sql.includes("FROM rag_stores")) {
        const row = rows.get(params[0] as string);
        // JSONB does not keep key order
        return out(row ? [{ ...row, config: reverseKeys(row.config) }] : []);
      }
      if (sql.includes("relrowsecurity")) return out([features]);
      if (sql.includes("AS table_exists")) {
        return out([{ table_exists: opts.tables?.includes(params[0] as string) ?? false }]);
      }
      if (sql.includes("atttypmod")) return out([{ atttypmod: 384 }]);
      if (sql.includes("reltuples")) return out([{ reltuples: state.reltuples }]);
      if (sql.startsWith("INSERT INTO rag_stores")) {
        const [name, table_name, dimensions, config, status, schema_version] = params as [
          string,
          string,
          number,
          string,
          string,
          number,
        ];
        rows.set(name, {
          name,
          table_name,
          dimensions,
          config: JSON.parse(config),
          status,
          schema_version,
        });
      }
      if (sql.startsWith("UPDATE rag_stores")) {
        const row = rows.get(params[0] as string) as Row;
        if (sql.includes("status")) row.status = "ready";
        else row.config = JSON.parse(params[1] as string);
      }
      return [];
    },
  };
  const txProvider: TransactionProvider = { withConnection: (fn) => fn(client) };
  const manager = new StoreManager({
    txProvider,
    registry,
    grantTo: opts.grantTo,
    manageTransaction: opts.manageTransaction,
  });
  return { manager, client, log, rows, state };
}

const at = (log: string[], part: string) => log.findIndex((s) => s.includes(part));

describe("storeRows", () => {
  it("readStore returns null for a missing store", async () => {
    expect(await readStore(setup().client, "missing")).toBeNull();
  });

  it("readStore maps a row, with config as a JSON string or an object", async () => {
    const providers = { embedder: { type: "openai-compatible" } };
    for (const config of [providers, JSON.stringify(providers)]) {
      const client: SqlClient = {
        query: async <T>(): Promise<T[]> =>
          [
            {
              name: "e5",
              table_name: "rag_documents_e5",
              dimensions: 384,
              config,
              status: "ready",
              schema_version: 1,
            },
          ] as T[],
      };
      expect(await readStore(client, "e5")).toEqual({
        name: "e5",
        tableName: "rag_documents_e5",
        dimensions: 384,
        providers,
        status: "ready",
        schemaVersion: 1,
      });
    }
  });

  it("readFeatures reads the catalog, not _rag_migrations", async () => {
    const s = setup({ features: { rls: true, force_rls: true } });
    expect(await readFeatures(s.client)).toEqual({
      rls: true,
      forceRls: true,
      cjk: false,
      bm25: false,
      vectorchord: false,
    });
    expect(s.log.join()).not.toContain("_rag_migrations");
    for (const index of ["idx_rag_content_bigm", "idx_rag_bm25_en", "idx_rag_embedding_vchordrq"]) {
      expect(s.log[0]).toContain(`to_regclass('${index}')`);
    }
  });
});

describe("StoreManager.create", () => {
  it("create() shares the store-set lock before it reads the features", async () => {
    const s = setup();
    await s.manager.create(def);
    const lock = s.log.findIndex((q) => q.includes("pg_advisory_xact_lock_shared"));
    expect(lock).toBeGreaterThan(0);
    expect(lock).toBeLessThan(s.log.findIndex((q) => q.includes("CREATE TABLE")));
  });

  it("test_lock_before_read", async () => {
    const s = setup();
    const record = await s.manager.create(def);
    expect(record).toEqual({
      name: "e5",
      tableName: "rag_documents_e5",
      dimensions: 384,
      providers: { embedder },
      status: "loading",
      schemaVersion: 1,
    });
    expect(s.log[0]).toBe("BEGIN");
    expect(s.log[1]).toContain("pg_advisory_xact_lock(hashtext($1))");
    expect(at(s.log, "FROM rag_stores")).toBe(2);
    expect(at(s.log, "CREATE TABLE rag_documents_e5")).toBeGreaterThan(2);
    expect(at(s.log, "INSERT INTO rag_stores")).toBeGreaterThan(at(s.log, "CREATE TABLE"));
    expect(s.log.at(-1)).toBe("COMMIT");
  });

  it("test_repeat_same_returns", async () => {
    const s = setup();
    const first = await s.manager.create(def);
    s.log.length = 0;
    expect(await s.manager.create(def)).toEqual(first);
    expect(at(s.log, "CREATE TABLE")).toBe(-1);
  });

  it("test_repeat_different_throws", async () => {
    const s = setup();
    await s.manager.create(def);
    await expect(s.manager.create({ ...def, dimensions: 768 })).rejects.toThrow(StoreError);
    await expect(
      s.manager.create({ ...def, embedder: { ...embedder, connection: "gpu-2" } }),
    ).rejects.toThrow(StoreError);
  });

  it("refuses a table that exists without a row", async () => {
    const s = setup({ tables: ["rag_documents_e5"] });
    await expect(s.manager.create(def)).rejects.toThrow("already exists");
    expect(at(s.log, "CREATE TABLE")).toBe(-1);
  });

  it("test_rollback_on_ddl_error", async () => {
    const s = setup({ failOn: "CREATE TABLE" });
    await expect(s.manager.create(def)).rejects.toThrow("ddl failed");
    expect(s.log.at(-1)).toBe("ROLLBACK");
    expect(s.rows.size).toBe(0);
  });

  it("test_no_begin_when_unmanaged", async () => {
    const s = setup({ manageTransaction: false });
    await s.manager.create(def);
    expect(s.log.some((q) => q === "BEGIN" || q === "COMMIT")).toBe(false);
    expect(s.log[0]).toContain("pg_advisory_xact_lock");
  });

  it("test_grant_quotes_role", async () => {
    const s = setup({ grantTo: ["app_role"] });
    await s.manager.create(def);
    expect(s.log).toContain(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON rag_documents_e5 TO "app_role"',
    );
    expect(s.log).toContain('GRANT SELECT ON rag_stores TO "app_role"');
    expect(() => setup({ grantTo: ['a"; DROP TABLE x; --'] })).toThrow("Invalid SQL identifier");
  });

  it("parses provider refs and checks the definition before any SQL", async () => {
    const s = setup();
    await expect(s.manager.create({ ...def, embedder: { type: "nope" } })).rejects.toThrow(
      UnknownProviderError,
    );
    await expect(
      s.manager.create({
        ...def,
        embedder: { ...embedder, options: { ...embedder.options, bogus: 1 } },
      }),
    ).rejects.toThrow("bogus");
    for (const name of ["default", "E5", "a-b", "a".repeat(31)]) {
      await expect(s.manager.create({ ...def, name })).rejects.toThrow(StoreError);
    }
    for (const dimensions of [0, 2001, 1.5]) {
      await expect(s.manager.create({ ...def, dimensions })).rejects.toThrow(StoreError);
    }
    expect(s.log).toEqual([]);
  });
});

describe("StoreManager connections", () => {
  it("test_connection_required", async () => {
    const s = setup();
    const bare = { type: embedder.type, options: embedder.options };
    for (const call of [
      () => s.manager.create({ ...def, embedder: bare }),
      () => s.manager.adopt({ dimensions: 384, embedder: bare }),
      () => s.manager.update("e5", { embedder: bare }),
    ]) {
      await expect(call()).rejects.toThrow(StoreError);
      await expect(call()).rejects.toThrow("embedder");
    }
    expect(s.log).toEqual([]);
  });
});

describe("StoreManager refuses keys and values that could store a secret", () => {
  const SECRET = "sk-do-not-store";
  type Manager = ReturnType<typeof setup>["manager"];

  async function refused(call: (m: Manager) => Promise<unknown>, names: string[]) {
    const s = setup();
    const err = await call(s.manager).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(StoreError);
    for (const name of names) expect(err?.message).toContain(name);
    expect(err?.message).not.toContain(SECRET);
    expect(s.log).toEqual([]);
  }

  // create, adopt and update with the same bad embedder or normalizer ref
  async function refusedRef(ref: unknown, names: string[]) {
    for (const kind of ["embedder", "normalizer"]) {
      const bad = { [kind]: ref } as unknown as StoreProviders;
      await refused((m) => m.create({ ...def, ...bad }), [kind, ...names]);
      await refused((m) => m.adopt({ dimensions: 384, embedder, ...bad }), [kind, ...names]);
      await refused((m) => m.update("e5", bad), [kind, ...names]);
    }
  }

  it("test_connection_object_refused", async () => {
    const connection = { baseUrl: "http://gpu-1", apiKey: SECRET };
    await refusedRef({ ...embedder, connection }, ["connection"]);
    await refusedRef({ ...embedder, connection: "" }, ["connection"]);
  });

  it("test_unknown_ref_key_refused", async () => {
    await refusedRef({ ...embedder, apiKey: SECRET }, ["apiKey"]);
    await refusedRef({ ...embedder, type: { apiKey: SECRET } }, ["type"]);
    await refusedRef({ ...embedder, options: [SECRET] }, ["options"]);
    await refusedRef([SECRET], ["must be an object"]);
  });

  it("test_unknown_definition_key_refused", async () => {
    const extra = { apiKey: SECRET };
    await refused((m) => m.create({ ...def, ...extra }), ["apiKey"]);
    await refused((m) => m.adopt({ dimensions: 384, embedder, ...extra }), ["apiKey"]);
    await refused((m) => m.update("e5", extra as Partial<StoreProviders>), ["apiKey"]);
  });

  it("allows provider keys that are present and undefined", async () => {
    const s = setup();
    await s.manager.create({ ...def, normalizer: undefined, segmenter: undefined });
    expect(s.rows.size).toBe(1);
  });
});

describe("StoreManager.finalize", () => {
  it("analyzes, builds the index from reltuples and sets ready once", async () => {
    const s = setup();
    await s.manager.create(def);
    s.log.length = 0;
    expect((await s.manager.finalize("e5")).status).toBe("ready");
    expect(s.log[1]).toContain("pg_advisory_xact_lock");
    expect(at(s.log, "ANALYZE rag_documents_e5")).toBeLessThan(at(s.log, "reltuples"));
    expect(s.log.join("\n")).toMatch(/lists\s*=\s*100\b/);
    expect(s.log.join("\n").toLowerCase()).not.toContain("count(");
    s.log.length = 0;
    expect((await s.manager.finalize("e5")).status).toBe("ready");
    expect(at(s.log, "CREATE INDEX")).toBe(-1);
  });

  it("test_finalize_empty_refused", async () => {
    const s = setup({ reltuples: 0 });
    await s.manager.create(def);
    await expect(s.manager.finalize("e5")).rejects.toThrow(StoreError);
    expect(s.rows.get("e5")?.status).toBe("loading");
    expect((await s.manager.finalize("e5", { allowEmpty: true })).status).toBe("ready");
  });

  it("takes a lists override, validated before SQL", async () => {
    const s = setup();
    await s.manager.create(def);
    await s.manager.finalize("e5", { lists: 7 });
    expect(s.log.join("\n")).toMatch(/lists\s*=\s*7\b/);
    s.log.length = 0;
    await expect(s.manager.finalize("e5", { lists: 1.5 })).rejects.toThrow(StoreError);
    expect(s.log).toEqual([]);
  });

  it("throws for an unknown store", async () => {
    await expect(setup().manager.finalize("nope")).rejects.toThrow("does not exist");
  });
});

describe("StoreManager.adopt", () => {
  it("inserts default as ready, and a repeat returns it", async () => {
    const s = setup({ grantTo: ["app_role"] });
    const record = await s.manager.adopt({ dimensions: 384, embedder });
    expect(record).toMatchObject({ name: "default", tableName: "rag_documents", status: "ready" });
    expect(s.log[1]).toContain("pg_advisory_xact_lock");
    expect(s.log).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON rag_documents TO "app_role"');
    expect(await s.manager.adopt({ dimensions: 384, embedder })).toEqual(record);
    expect(at(s.log, "CREATE TABLE")).toBe(-1);
  });

  it("refuses dimensions that differ from the column", async () => {
    const s = setup();
    await expect(s.manager.adopt({ dimensions: 1024, embedder })).rejects.toThrow("384");
    expect(s.rows.size).toBe(0);
  });
});

describe("StoreManager.update and get", () => {
  const normalizer = { type: "language" };

  it("accepts a connection change and keeps omitted providers", async () => {
    const s = setup();
    await s.manager.create({ ...def, normalizer });
    const next = { ...embedder, connection: "gpu-2" };
    const record = await s.manager.update("e5", { embedder: next });
    expect(record.providers).toEqual({ embedder: next, normalizer });
    expect(await s.manager.get("e5")).toEqual(record);
    expect(await s.manager.get("missing")).toBeNull();
  });

  it("test_update_model_refused, and added or removed providers", async () => {
    const s = setup();
    await s.manager.create(def);
    const changes: Array<Partial<StoreProviders>> = [
      { embedder: { ...embedder, options: { ...embedder.options, model: "b" } } },
      { normalizer },
    ];
    for (const change of changes) {
      await expect(s.manager.update("e5", change)).rejects.toThrow(StoreError);
    }
    await s.manager.create({ ...def, name: "n", normalizer });
    await expect(s.manager.update("n", { normalizer: undefined })).rejects.toThrow(StoreError);
    await expect(s.manager.update("nope", {})).rejects.toThrow("does not exist");
    expect(at(s.log, "UPDATE rag_stores")).toBe(-1);
  });
});
