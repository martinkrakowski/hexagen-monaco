// packages/ontology/__tests__/SupabaseSourceReader.test.ts
//
// Unit + golden tests for the pure, environment-agnostic Supabase source
// reader: valid catalog mapping, deterministic byte-stable output, hostile
// input refusals, and the no-echo guarantee for policy expression text.

import { describe, expect, it } from "vitest";
import * as types from "node:util/types";
import { OntologyCodecError } from "../src/core/OntologyAst.js";
import { serializeBriefJson } from "../src/core/WorkOrderTarget.js";
import {
  DISCOVERY_DATA_ONLY_NOTICE,
  LINK_PROPOSAL_REVIEW_TARGET,
  MAX_COLUMNS_PER_TABLE,
} from "../src/core/LinkProposals.js";
import { DEFAULT_TENANT_CLAIM } from "../src/core/PostgresRlsPolicies.js";
import {
  MAX_READ_DEPTH,
  MAX_SUPABASE_AUTH_TABLES,
  MAX_SUPABASE_BUCKETS,
  MAX_SUPABASE_POLICIES,
  readSupabaseSource,
  serializeSupabaseSourceReview,
} from "../src/core/SupabaseSourceReader.js";

const OPTIONS = { isProxy: types.isProxy };

const SECRET_MARKER = "SUPER_SECRET_POLICY_TOKEN";

function validColumn(
  table: string,
  column: string,
  type = "uuid",
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    table_schema: "auth",
    table_name: table,
    column_name: column,
    data_type: type,
    ...extra,
  };
}

function validCatalog(): Record<string, unknown> {
  return {
    source: "supabase-catalog",
    auth_columns: [
      validColumn("users", "id", "uuid", { is_primary_key: true }),
      validColumn("users", "email", "text"),
      validColumn("orders", "user_id", "uuid", {
        referenced_table: "users",
        referenced_column: "id",
      }),
    ],
    policies: [
      {
        schemaname: "auth",
        tablename: "orders",
        policyname: "orders_tenant_isolation",
        cmd: "SELECT",
        qual: `auth.uid() = user_id AND tenant_id = current_setting('app.tenant_id') ${SECRET_MARKER}`,
      },
      {
        schemaname: "auth",
        tablename: "orders",
        policyname: "orders_owner_access",
        cmd: "SELECT",
        qual: "auth.uid() = user_id",
      },
    ],
    buckets: [{ id: "docs_bucket", name: "docs_bucket", public: false }],
  };
}

function refused(result: ReturnType<typeof readSupabaseSource>) {
  expect(result.success).toBe(false);
  if (result.success) throw new Error("expected a refusal");
  expect(result.error).toBeInstanceOf(OntologyCodecError);
  return result.error;
}

describe("readSupabaseSource", () => {
  it("maps a valid catalog into a sorted snapshot and pending review proposals", () => {
    const result = readSupabaseSource(validCatalog(), OPTIONS);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const { snapshot, review } = result.value;
    expect(snapshot.source).toBe("supabase-catalog");
    expect(snapshot.tables.map((t) => t.name)).toEqual([
      "auth.orders",
      "auth.users",
      "storage.buckets",
    ]);
    expect(snapshot.tables[0].foreign_keys).toEqual([
      { from_column: "user_id", to_column: "id", to_table: "auth.users" },
    ]);
    expect(snapshot.tables[1].primary_key).toEqual(["id"]);
    expect(review.target).toBe(LINK_PROPOSAL_REVIEW_TARGET);
    expect(review.data_only_notice).toBe(DISCOVERY_DATA_ONLY_NOTICE);
    expect(
      review.proposals.map((p) => [p.kind, p.target_table, p.evidence_kind]),
    ).toEqual([
      ["access", "auth.orders", "auth_uid_in_policy"],
      ["tenancy", "auth.orders", "tenant_claim_in_policy"],
      ["tenancy", "auth.users", "auth_users_table"],
      ["access", "storage.buckets", "bucket_metadata"],
    ]);
    for (const proposal of review.proposals) {
      expect(proposal.status).toBe("pending");
    }
    const tenancy = review.proposals[1];
    expect(tenancy.claim).toBe(DEFAULT_TENANT_CLAIM);
  });

  it("produces byte-stable output regardless of input row order", () => {
    const catalog = validCatalog();
    const reversed = validCatalog();
    const columns = reversed.auth_columns as unknown[];
    reversed.auth_columns = [...columns].reverse();
    const policies = reversed.policies as unknown[];
    reversed.policies = [...policies].reverse();
    const buckets = reversed.buckets as unknown[];
    reversed.buckets = [...buckets].reverse();
    const a = readSupabaseSource(catalog, OPTIONS);
    const b = readSupabaseSource(reversed, OPTIONS);
    expect(a.success && b.success).toBe(true);
    if (!a.success || !b.success) return;
    expect(serializeBriefJson(a.value.snapshot)).toBe(
      serializeBriefJson(b.value.snapshot),
    );
    expect(serializeSupabaseSourceReview(a.value.review)).toBe(
      serializeSupabaseSourceReview(b.value.review),
    );
  });

  it("uses order-independent provenance for policy proposals", () => {
    const mkCatalog = (names: [string, string]): Record<string, unknown> => {
      const catalog = validCatalog();
      catalog.policies = names.map((policyname) => ({
        schemaname: "auth",
        tablename: "orders",
        policyname,
        cmd: "SELECT",
        qual: "auth.uid() = user_id",
      }));
      return catalog;
    };
    const a = readSupabaseSource(
      mkCatalog(["zzz_policy", "aaa_policy"]),
      OPTIONS,
    );
    const b = readSupabaseSource(
      mkCatalog(["aaa_policy", "zzz_policy"]),
      OPTIONS,
    );
    expect(a.success && b.success).toBe(true);
    if (!a.success || !b.success) return;
    // Duplicate proposals (same evidence for the same table) must resolve to
    // the same provenance regardless of the policy row order.
    const serializedA = serializeSupabaseSourceReview(a.value.review);
    const serializedB = serializeSupabaseSourceReview(b.value.review);
    expect(serializedA).toBe(serializedB);
    const access = a.value.review.proposals.find(
      (p) => p.evidence_kind === "auth_uid_in_policy",
    );
    expect(access?.provenance.path).toBe("supabaseSource.policies.aaa_policy");
  });

  it("accepts NULL policy expressions as absent", () => {
    const nullWithCheck = validCatalog();
    (nullWithCheck.policies as Record<string, unknown>[])[0].with_check = null;
    const withCheckResult = readSupabaseSource(nullWithCheck, OPTIONS);
    expect(withCheckResult.success).toBe(true);
    if (!withCheckResult.success) return;
    expect(
      withCheckResult.value.review.proposals.some(
        (p) => p.evidence_kind === "tenant_claim_in_policy",
      ),
    ).toBe(true);

    const allNull = validCatalog();
    const policy = (allNull.policies as Record<string, unknown>[])[0];
    policy.qual = null;
    policy.with_check = null;
    allNull.policies = [policy];
    const allNullResult = readSupabaseSource(allNull, OPTIONS);
    expect(allNullResult.success).toBe(true);
    if (!allNullResult.success) return;
    expect(
      allNullResult.value.review.proposals.filter(
        (p) => p.target_table === "auth.orders",
      ),
    ).toEqual([]);
  });

  it("refuses oversized preflight traversal beyond the shared node budget", () => {
    const catalog = validCatalog();
    const rows: Record<string, unknown>[] = [];
    for (let r = 0; r < 16; r++) {
      const row = validColumn(`t${r}`, "id");
      const filler: unknown[] = [];
      for (let i = 0; i < 4000; i++) filler.push({ k: 1 });
      row.extra_key = filler;
      rows.push(row);
    }
    catalog.auth_columns = rows;
    // Each array and each row is within its per-collection bound, but the
    // aggregate traversal work exceeds the shared node budget.
    const error = refused(readSupabaseSource(catalog, OPTIONS));
    expect(error.code).toBe("BOUNDS_EXCEEDED");
    expect(error.message).toContain("MAX_PREFLIGHT_NODES");
  });

  it("matches the golden snapshot exactly", () => {
    const result = readSupabaseSource(validCatalog(), OPTIONS);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(serializeBriefJson(result.value.snapshot)).toBe(
      [
        "{",
        '  "source": "supabase-catalog",',
        '  "tables": [',
        "    {",
        '      "columns": [',
        "        {",
        '          "name": "user_id",',
        '          "type": "uuid"',
        "        }",
        "      ],",
        '      "foreign_keys": [',
        "        {",
        '          "from_column": "user_id",',
        '          "to_column": "id",',
        '          "to_table": "auth.users"',
        "        }",
        "      ],",
        '      "name": "auth.orders"',
        "    },",
        "    {",
        '      "columns": [',
        "        {",
        '          "name": "email",',
        '          "type": "text"',
        "        },",
        "        {",
        '          "name": "id",',
        '          "type": "uuid"',
        "        }",
        "      ],",
        '      "name": "auth.users",',
        '      "primary_key": [',
        '        "id"',
        "      ]",
        "    },",
        "    {",
        '      "columns": [',
        "        {",
        '          "name": "id",',
        '          "type": "text"',
        "        },",
        "        {",
        '          "name": "name",',
        '          "type": "text"',
        "        },",
        "        {",
        '          "name": "public",',
        '          "type": "boolean"',
        "        }",
        "      ],",
        '      "name": "storage.buckets"',
        "    }",
        "  ]",
        "}",
      ].join("\n"),
    );
  });

  it("never echoes policy expression text in output or error messages", () => {
    const result = readSupabaseSource(validCatalog(), OPTIONS);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const snapshotJson = serializeBriefJson(result.value.snapshot);
    const reviewJson = serializeSupabaseSourceReview(result.value.review);
    expect(snapshotJson).not.toContain(SECRET_MARKER);
    expect(reviewJson).not.toContain(SECRET_MARKER);
    // A hostile variant that refuses AFTER the expressions were matched must
    // not leak them through the error message either.
    const hostile = validCatalog();
    hostile.auth_columns = [
      validColumn("users", "id", "uuid", { service_role: "x" }),
    ];
    const refusedResult = readSupabaseSource(hostile, OPTIONS);
    expect(refusedResult.success).toBe(false);
    if (refusedResult.success) return;
    expect(refusedResult.error.message).not.toContain(SECRET_MARKER);
  });

  it("refuses missing options or missing isProxy detector", () => {
    const missing = refused(
      readSupabaseSource(
        validCatalog(),
        undefined as unknown as typeof OPTIONS,
      ),
    );
    expect(missing.code).toBe("HOSTILE_INPUT");
    expect(missing.path).toBe("options");
    const noDetector = refused(readSupabaseSource(validCatalog(), {} as never));
    expect(noDetector.code).toBe("HOSTILE_INPUT");
    expect(noDetector.path).toBe("options");
    const nonFunction = refused(
      readSupabaseSource(validCatalog(), { isProxy: "nope" } as never),
    );
    expect(nonFunction.code).toBe("HOSTILE_INPUT");
    expect(nonFunction.path).toBe("options");
  });

  it("refuses Proxy anywhere in input or options", () => {
    const rootProxy = new Proxy(validCatalog(), {});
    const rootError = refused(readSupabaseSource(rootProxy, OPTIONS));
    expect(rootError.code).toBe("HOSTILE_INPUT");
    expect(rootError.path).toBe("supabaseSource");

    const catalog = validCatalog();
    catalog.auth_columns = [new Proxy(validColumn("users", "id"), {})];
    const rowError = refused(readSupabaseSource(catalog, OPTIONS));
    expect(rowError.code).toBe("HOSTILE_INPUT");
    expect(rowError.path).toBe("supabaseSource.auth_columns[0]");

    catalog.auth_columns = [new Proxy([validColumn("users", "id")], {})];
    const arrayError = refused(readSupabaseSource(catalog, OPTIONS));
    expect(arrayError.code).toBe("HOSTILE_INPUT");

    const optionsProxy = new Proxy({ isProxy: types.isProxy }, {});
    const optionsError = refused(
      readSupabaseSource(validCatalog(), optionsProxy as never),
    );
    expect(optionsError.code).toBe("HOSTILE_INPUT");
    expect(optionsError.path).toBe("options");
  });

  it("refuses accessor descriptors without invoking getter", () => {
    let invoked = false;
    const catalog = validCatalog();
    Object.defineProperty(catalog, "source", {
      get() {
        invoked = true;
        throw new Error("getter must never be invoked");
      },
      enumerable: true,
      configurable: true,
    });
    const error = refused(readSupabaseSource(catalog, OPTIONS));
    expect(error.code).toBe("HOSTILE_INPUT");
    expect(error.path).toBe("supabaseSource.source");
    expect(invoked).toBe(false);

    const row = validColumn("users", "id");
    Object.defineProperty(row, "column_name", {
      get() {
        invoked = true;
        throw new Error("getter must never be invoked");
      },
      enumerable: true,
      configurable: true,
    });
    const rowCatalog = validCatalog();
    rowCatalog.auth_columns = [row];
    const rowError = refused(readSupabaseSource(rowCatalog, OPTIONS));
    expect(rowError.code).toBe("HOSTILE_INPUT");
    expect(rowError.path).toBe("supabaseSource.auth_columns[0].column_name");
    expect(invoked).toBe(false);

    const optionsAccessor = {
      get isProxy(): unknown {
        invoked = true;
        throw new Error("getter must never be invoked");
      },
    };
    const optionsError = refused(
      readSupabaseSource(validCatalog(), optionsAccessor as never),
    );
    expect(optionsError.code).toBe("HOSTILE_INPUT");
    expect(optionsError.path).toBe("options");
    expect(invoked).toBe(false);
  });

  it("catches reflection throws and returns HOSTILE_INPUT", () => {
    const throwable = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error("trap");
        },
        ownKeys() {
          throw new Error("trap");
        },
      },
    );
    const catalog = validCatalog();
    catalog.auth_columns = [throwable];
    // A deliberately lying detector: the refusal must come from the caught
    // reflection throw, never from an escaping exception.
    const result = readSupabaseSource(catalog, { isProxy: () => false });
    const error = refused(result);
    expect(error.code).toBe("HOSTILE_INPUT");
    expect(error.path).toBe("supabaseSource.auth_columns[0]");
  });

  it("refuses prototype-polluting own keys", () => {
    const withConstructor = validColumn("users", "id");
    Object.defineProperty(withConstructor, "constructor", {
      value: 1,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const catalog = validCatalog();
    catalog.auth_columns = [withConstructor];
    const constructorError = refused(readSupabaseSource(catalog, OPTIONS));
    expect(constructorError.code).toBe("PROTOTYPE_POLLUTION");
    expect(constructorError.path).toBe("supabaseSource.auth_columns[0]");

    const withProto: Record<string, unknown> = validColumn("users", "id");
    Object.defineProperty(withProto, "__proto__", {
      value: {},
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const protoCatalog = validCatalog();
    protoCatalog.auth_columns = [withProto];
    const protoError = refused(readSupabaseSource(protoCatalog, OPTIONS));
    expect(protoError.code).toBe("PROTOTYPE_POLLUTION");

    const withPrototype = validCatalog();
    withPrototype.prototype = 1;
    const prototypeError = refused(readSupabaseSource(withPrototype, OPTIONS));
    expect(prototypeError.code).toBe("PROTOTYPE_POLLUTION");
  });

  it("refuses sparse arrays and non-plain objects", () => {
    const sparse = [validColumn("users", "id")] as unknown[];
    sparse.length = 3;
    const catalog = validCatalog();
    catalog.auth_columns = sparse;
    const sparseError = refused(readSupabaseSource(catalog, OPTIONS));
    expect(sparseError.code).toBe("HOSTILE_INPUT");
    expect(sparseError.path).toBe("supabaseSource.auth_columns");

    const exotic = validCatalog();
    exotic.auth_columns = [new Date() as unknown as Record<string, unknown>];
    const exoticError = refused(readSupabaseSource(exotic, OPTIONS));
    expect(exoticError.code).toBe("HOSTILE_INPUT");
    expect(exoticError.path).toBe("supabaseSource.auth_columns[0]");

    const primitive = validCatalog();
    primitive.auth_columns = ["nope" as unknown as Record<string, unknown>];
    const primitiveError = refused(readSupabaseSource(primitive, OPTIONS));
    expect(primitiveError.code).toBe("HOSTILE_INPUT");
  });

  it("refuses records with credential-shaped fields without reading values", () => {
    for (const key of [
      "service_role",
      "jwt_secret",
      "encrypted_password",
      "api_key",
      "token",
      "SUPABASE_ANON_KEY",
      "connection_string",
    ]) {
      const row = validColumn("users", "id");
      row[key] = {
        get boom(): number {
          throw new Error("value must never be read");
        },
      };
      const catalog = validCatalog();
      catalog.auth_columns = [row];
      const error = refused(readSupabaseSource(catalog, OPTIONS));
      expect(error.code).toBe("HOSTILE_INPUT");
      expect(error.path).toBe("supabaseSource.auth_columns[0]");
      expect(error.message).not.toContain("boom");
      expect(error.message).not.toContain(key);
    }
    // Credential-shaped keys on bucket rows are refused too.
    const bucketRow = {
      id: "docs_bucket",
      name: "docs_bucket",
      public: false,
      private_key: {
        get boom(): number {
          throw new Error("value must never be read");
        },
      },
    };
    const catalog = validCatalog();
    catalog.buckets = [bucketRow];
    const error = refused(readSupabaseSource(catalog, OPTIONS));
    expect(error.code).toBe("HOSTILE_INPUT");
    expect(error.path).toBe("supabaseSource.buckets[0]");
  });

  it("refuses invalid identifiers", () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["table_name", validColumn("9bad", "id")],
      ["column_name", validColumn("users", "bad-name")],
    ];
    for (const [field, row] of cases) {
      const catalog = validCatalog();
      catalog.auth_columns = [row];
      const error = refused(readSupabaseSource(catalog, OPTIONS));
      expect(error.code).toBe("INVALID_IDENTIFIER");
      expect(error.path).toBe(`supabaseSource.auth_columns[0].${field}`);
    }
    const catalog = validCatalog();
    catalog.policies = [
      {
        schemaname: "auth",
        tablename: "orders",
        policyname: "bad name",
        cmd: "SELECT",
      },
    ];
    const policyError = refused(readSupabaseSource(catalog, OPTIONS));
    expect(policyError.code).toBe("INVALID_IDENTIFIER");
    expect(policyError.path).toBe("supabaseSource.policies[0].policyname");

    const bucketCatalog = validCatalog();
    bucketCatalog.buckets = [{ id: "9bucket", name: "n", public: false }];
    const bucketError = refused(readSupabaseSource(bucketCatalog, OPTIONS));
    expect(bucketError.code).toBe("INVALID_IDENTIFIER");
    expect(bucketError.path).toBe("supabaseSource.buckets[0].id");
  });

  it("refuses inputs exceeding table, policy, bucket, string, or depth bounds", () => {
    // Tables bound.
    const manyTables = validCatalog();
    manyTables.auth_columns = Array.from(
      { length: MAX_SUPABASE_AUTH_TABLES + 1 },
      (_, i) => validColumn(`t${i + 1}`, "id"),
    );
    const tableError = refused(readSupabaseSource(manyTables, OPTIONS));
    expect(tableError.code).toBe("BOUNDS_EXCEEDED");
    expect(tableError.path).toBe("supabaseSource.auth_columns");

    // Columns-per-table bound.
    const manyColumns = validCatalog();
    manyColumns.auth_columns = Array.from(
      { length: MAX_COLUMNS_PER_TABLE + 1 },
      (_, i) => validColumn("users", `c${i + 1}`, "text"),
    );
    const columnError = refused(readSupabaseSource(manyColumns, OPTIONS));
    expect(columnError.code).toBe("BOUNDS_EXCEEDED");

    // Policies bound.
    const manyPolicies = validCatalog();
    manyPolicies.policies = Array.from(
      { length: MAX_SUPABASE_POLICIES + 1 },
      (_, i) => ({
        schemaname: "auth",
        tablename: "orders",
        policyname: `p${i + 1}`,
        cmd: "SELECT",
      }),
    );
    const policyError = refused(readSupabaseSource(manyPolicies, OPTIONS));
    expect(policyError.code).toBe("BOUNDS_EXCEEDED");
    expect(policyError.path).toBe("supabaseSource.policies");

    // Buckets bound.
    const manyBuckets = validCatalog();
    manyBuckets.buckets = Array.from(
      { length: MAX_SUPABASE_BUCKETS + 1 },
      (_, i) => ({ id: `b${i + 1}`, name: "n", public: false }),
    );
    const bucketError = refused(readSupabaseSource(manyBuckets, OPTIONS));
    expect(bucketError.code).toBe("BOUNDS_EXCEEDED");
    expect(bucketError.path).toBe("supabaseSource.buckets");

    // String bound.
    const longSource = validCatalog();
    longSource.source = "s".repeat(257);
    const stringError = refused(readSupabaseSource(longSource, OPTIONS));
    expect(stringError.code).toBe("BOUNDS_EXCEEDED");
    expect(stringError.path).toBe("supabaseSource.source");

    // Depth bound.
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < MAX_READ_DEPTH; i++) {
      deep = { nested: deep };
    }
    const deepRow = validColumn("users", "id");
    deepRow.extra_key = deep;
    const deepCatalog = validCatalog();
    deepCatalog.auth_columns = [deepRow];
    const depthError = refused(readSupabaseSource(deepCatalog, OPTIONS));
    expect(depthError.code).toBe("BOUNDS_EXCEEDED");
    expect(depthError.path).toContain("extra_key");
  });

  it("refuses when parse budget is exceeded", () => {
    let calls = 0;
    const now = (): number => (calls++ === 0 ? 0 : 10_000);
    const error = refused(
      readSupabaseSource(validCatalog(), { isProxy: types.isProxy, now }),
    );
    expect(error.code).toBe("BOUNDS_EXCEEDED");
    expect(error.path).toBe("supabaseSource");
  });

  it("refuses wrong field types", () => {
    const badBucket = validCatalog();
    badBucket.buckets = [
      { id: "docs_bucket", name: "docs_bucket", public: "yes" },
    ];
    const publicError = refused(readSupabaseSource(badBucket, OPTIONS));
    expect(publicError.code).toBe("UNSUPPORTED_TYPE");
    expect(publicError.path).toBe("supabaseSource.buckets[0].public");

    const badType = validCatalog();
    badType.auth_columns = [
      validColumn("users", "id", 42 as unknown as string),
    ];
    const typeError = refused(readSupabaseSource(badType, OPTIONS));
    expect(typeError.code).toBe("UNSUPPORTED_TYPE");
    expect(typeError.path).toBe("supabaseSource.auth_columns[0].data_type");

    const badPk = validCatalog();
    badPk.auth_columns = [
      validColumn("users", "id", "uuid", { is_primary_key: "yes" }),
    ];
    const pkError = refused(readSupabaseSource(badPk, OPTIONS));
    expect(pkError.code).toBe("UNSUPPORTED_TYPE");
    expect(pkError.path).toBe("supabaseSource.auth_columns[0].is_primary_key");
  });

  it("refuses non-auth schema rows and missing required fields", () => {
    const publicRow: Record<string, unknown> = {
      table_schema: "public",
      table_name: "customers",
      column_name: "id",
      data_type: "uuid",
    };
    const catalog = validCatalog();
    catalog.auth_columns = [publicRow];
    const error = refused(readSupabaseSource(catalog, OPTIONS));
    expect(error.code).toBe("MALFORMED_ONTOLOGY");
    expect(error.path).toBe("supabaseSource.auth_columns[0].table_schema");

    const missing = validCatalog();
    missing.auth_columns = [
      { table_schema: "auth", table_name: "users", column_name: "id" },
    ];
    const missingError = refused(readSupabaseSource(missing, OPTIONS));
    expect(missingError.code).toBe("MALFORMED_ONTOLOGY");
    expect(missingError.path).toBe("supabaseSource.auth_columns[0].data_type");
  });
});
