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
    ...realDdl,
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
    owned?: boolean;
    /** maintenance_work_mem in kB. */
    workMemKb?: number;
    /** Runs before each statement, to change `features` mid-way. */
    onQuery?: (sql: string, features: Record<string, boolean>) => void;
    /** UPDATE rag_stores matches no row, as under RLS for a role that does not own it. */
    updatesNothing?: boolean;
  } = {},
) {
  const rows = new Map<string, Row>();
  const log: string[] = [];
  const calls: Array<{ sql: string; params: unknown[] }> = [];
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
      calls.push({ sql, params });
      opts.onQuery?.(sql, features);
      if (opts.failOn && sql.includes(opts.failOn)) throw new Error("ddl failed");
      const out = (r: unknown[]) => r as T[];
      if (sql.includes("FROM rag_stores")) {
        const row = rows.get(params[0] as string);
        // JSONB does not keep key order
        return out(row ? [{ ...row, config: reverseKeys(row.config) }] : []);
      }
      if (sql.includes("relrowsecurity")) return out([{ ...features }]);
      if (sql.includes("pg_has_role")) return out([{ owned: opts.owned ?? true }]);
      if (sql.includes("pg_settings")) return out([{ setting: String(opts.workMemKb ?? 65536) }]);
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
        if (opts.updatesNothing) return [];
        const row = rows.get(params[0] as string) as Row;
        if (sql.includes("status")) row.status = "ready";
        else row.config = JSON.parse(params[1] as string);
        return out([{ name: row.name }]);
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
  /** The values passed to set_config, by setting. */
  const settings = () =>
    Object.fromEntries(
      calls
        .filter((c) => c.sql === "SELECT set_config($1, $2, true)")
        .map((c) => c.params as [string, string]),
    );
  return { manager, client, log, calls, rows, state, settings };
}

const errorOf = (promise: Promise<unknown>): Promise<Error> =>
  promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (err: Error) => err,
  );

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
    // The isolation level must be set before anything takes a snapshot
    expect(s.log.slice(0, 2)).toEqual(["BEGIN", "SET TRANSACTION ISOLATION LEVEL READ COMMITTED"]);
    expect(s.log[2]).toContain("pg_advisory_xact_lock(hashtext($1))");
    expect(at(s.log, "FROM rag_stores")).toBe(3);
    expect(at(s.log, "CREATE TABLE rag_documents_e5")).toBeGreaterThan(3);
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

  it("names the fields that differ, never their values", async () => {
    const s = setup();
    await s.manager.create({ ...def, normalizer: { type: "language" } });
    const options = { ...embedder.options, model: "FAKEKEY-model" };
    const { message } = await errorOf(
      s.manager.create({ ...def, dimensions: 768, embedder: { ...embedder, options } }),
    );
    for (const field of ["dimensions", "embedder.options.model", "normalizer"]) {
      expect(message).toContain(field);
    }
    expect(message).not.toContain("queryPrefix");
    expect(message).not.toContain("FAKEKEY-model");
    expect(message).not.toContain("update()");
  });

  it("suggests update() when it can make the change", async () => {
    const s = setup();
    await s.manager.create(def);
    const next = { ...embedder, connection: "FAKEKEY-gpu" };
    const { message } = await errorOf(s.manager.create({ ...def, embedder: next }));
    expect(message).toContain("embedder.connection");
    expect(message).toContain("update()");
    expect(message).not.toContain("FAKEKEY-gpu");
    expect((await s.manager.update("e5", { embedder: next })).providers.embedder).toEqual(next);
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
    expect(s.log.some((q) => /^(BEGIN|COMMIT|SET TRANSACTION)/.test(q))).toBe(false);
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

  it("test_connection_name_rule", async () => {
    for (const connection of [`../${SECRET}`, `http://u:${SECRET}@gpu`, `${SECRET} x`]) {
      await refusedRef({ ...embedder, connection }, ["connection"]);
    }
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
    expect(s.log[2]).toContain("pg_advisory_xact_lock");
    expect(at(s.log, "ANALYZE rag_documents_e5")).toBeLessThan(at(s.log, "reltuples"));
    expect(s.log.join("\n")).toMatch(/lists\s*=\s*100\b/);
    expect(s.log.join("\n").toLowerCase()).not.toContain("count(");
    s.log.length = 0;
    expect((await s.manager.finalize("e5")).status).toBe("ready");
    expect(at(s.log, "CREATE INDEX")).toBe(-1);
  });

  it("flushes the GIN pending lists between the vector index and ready", async () => {
    const s = setup({
      onQuery: (sql, features) => {
        if (sql.includes("USING ivfflat")) features.vectorchord = true;
      },
    });
    await s.manager.create(def);
    await s.manager.finalize("e5");
    const flush = at(s.log, "gin_clean_pending_list");
    expect(flush).toBeGreaterThan(at(s.log, "USING vchordrq"));
    expect(flush).toBeLessThan(at(s.log, "status = 'ready'"));
    expect(s.calls[flush]?.params).toEqual(["rag_documents_e5"]);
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

  it("raises maintenance_work_mem and lifts statement_timeout for the transaction", async () => {
    const s = setup({ reltuples: 10_500 });
    await s.manager.create({ ...def, dimensions: 1536 });
    await s.manager.finalize("e5");
    // pgvector asks for 65 MB here
    expect(s.settings()).toEqual({ statement_timeout: "0", maintenance_work_mem: "65MB" });
    expect(at(s.log, "ANALYZE")).toBeGreaterThan(at(s.log, "set_config"));
    expect(s.log.findLastIndex((q) => q.includes("set_config"))).toBeLessThan(
      at(s.log, "USING ivfflat"),
    );
  });

  it("never lowers maintenance_work_mem", async () => {
    for (const options of [{}, { maintenanceWorkMemMb: 128 }]) {
      const s = setup({ reltuples: 10_500, workMemKb: 262_144 });
      await s.manager.create({ ...def, dimensions: 1536 });
      await s.manager.finalize("e5", options);
      expect(s.settings()).not.toHaveProperty("maintenance_work_mem");
    }
  });

  it("asks before a build that needs more than 1024 MB", async () => {
    const big = { reltuples: 5_000_000 };
    const s = setup(big);
    await s.manager.create(def);
    const err = await errorOf(s.manager.finalize("e5"));
    expect(err).toBeInstanceOf(StoreError);
    expect(err.message).toContain("maintenanceWorkMemMb");
    const needed = Number(err.message.match(/(\d+) MB/)?.[1]);
    expect(needed).toBeGreaterThan(1024);
    // The vector index, not the ordinary ones create() builds
    expect(at(s.log, "USING ivfflat")).toBe(-1);

    await s.manager.finalize("e5", { maintenanceWorkMemMb: needed });
    expect(s.settings().maintenance_work_mem).toBe(`${needed}MB`);

    // No question to ask when the server already allows it, or when VectorChord builds the index
    for (const opts of [{ workMemKb: needed * 1024 }, { features: { vectorchord: true } }]) {
      const other = setup({ ...big, ...opts });
      await other.manager.create(def);
      expect((await other.manager.finalize("e5")).status).toBe("ready");
    }
  });

  it("validates maintenanceWorkMemMb before SQL", async () => {
    const s = setup();
    for (const maintenanceWorkMemMb of [0, -1, 1.5, Number.NaN]) {
      await expect(s.manager.finalize("e5", { maintenanceWorkMemMb })).rejects.toThrow(StoreError);
    }
    expect(s.log).toEqual([]);
  });

  it("checks that the role owns the table before it counts rows", async () => {
    const s = setup({ owned: false, reltuples: 0 });
    await s.manager.create(def);
    await expect(s.manager.finalize("e5")).rejects.toThrow("does not own");
    expect(at(s.log, "ANALYZE")).toBe(-1);
  });

  it("builds vchordrq too when VectorChord was enabled during the build", async () => {
    const s = setup({
      onQuery: (sql, features) => {
        if (sql.includes("USING ivfflat")) features.vectorchord = true;
      },
    });
    await s.manager.create(def);
    await s.manager.finalize("e5");
    const vchordrq = at(s.log, "USING vchordrq");
    expect(vchordrq).toBeGreaterThan(at(s.log, "USING ivfflat"));
    expect(at(s.log, "DROP INDEX IF EXISTS rs_e5_embedding_ivfflat")).toBeGreaterThan(vchordrq);
    // Under the lock the store sync takes, so either it or finalize() sees the new feature
    expect(s.log.findLastIndex((q) => q.includes("pg_advisory_xact_lock_shared"))).toBeLessThan(
      vchordrq,
    );
  });

  it("fails when its row cannot be written", async () => {
    const s = setup({ updatesNothing: true });
    await s.manager.create(def);
    await expect(s.manager.finalize("e5")).rejects.toThrow("cannot write rag_stores");
    await expect(s.manager.update("e5", { embedder })).rejects.toThrow("cannot write rag_stores");
    expect(s.log.at(-1)).toBe("ROLLBACK");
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
    expect(s.log[2]).toContain("pg_advisory_xact_lock");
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
