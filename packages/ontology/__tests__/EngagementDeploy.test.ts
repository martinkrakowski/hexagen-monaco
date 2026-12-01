// packages/ontology/__tests__/EngagementDeploy.test.ts
//
// HXO32: static verification of the per-client engagement environment under
// deploy/engagement/. terraform is not installed on the lane host, so every
// assertion here is STATIC: the validator inspects the text of the
// Terraform definitions, tfvars example, bootstrap script and runbook, and
// every hostile-input refusal path is pinned to its SPECIFIC error code.
// The tests read the deployment files with node:fs and never execute
// terraform or bash.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { types } from "node:util";
import {
  CREDENTIAL_PATTERNS,
  MAX_ENGAGEMENT_FILE_BYTES,
  MAX_ENGAGEMENT_FILES,
  OntologyCodecError,
  serializeEngagementValidationReport,
  validateEngagementEnv,
  type EngagementEnvValidationReport,
} from "../src/index.js";

const ENGAGEMENT_DIR = new URL("../../../deploy/engagement/", import.meta.url);

const REQUIRED_FILES = [
  "README.md",
  "bootstrap.sh",
  "main.tf",
  "network.tf",
  "outputs.tf",
  "terraform.tfvars.example",
  "variables.tf",
  "versions.tf",
] as const;

function readEngagementFiles(): Record<string, string> {
  const files: Record<string, string> = {};
  for (const name of REQUIRED_FILES) {
    files[name] = readFileSync(new URL(name, ENGAGEMENT_DIR), "utf8");
  }
  return files;
}

function engagementInput(
  overrides: (files: Record<string, string>) => Record<string, string> = (f) =>
    f,
): unknown {
  return {
    files: overrides(readEngagementFiles()),
    options: { isProxy: types.isProxy },
  };
}

function expectErr(
  result: { success: boolean; error?: unknown },
  code: string,
): OntologyCodecError {
  expect(result.success).toBe(false);
  const error = result.error as OntologyCodecError;
  expect(error).toBeInstanceOf(OntologyCodecError);
  expect(error.code).toBe(code);
  return error;
}

function expectOk<T>(result: {
  success: boolean;
  value?: unknown;
  error?: unknown;
}): T {
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error(`unexpected refusal: ${String(result.error)}`);
  }
  return result.value as T;
}

describe("EngagementEnvValidator — deployed engagement files", () => {
  it("validates_the_deployed_engagement_files_and_reports_every_check", () => {
    const report = expectOk<EngagementEnvValidationReport>(
      validateEngagementEnv(engagementInput()),
    );
    expect(report.filesValidated).toEqual([...REQUIRED_FILES].sort());
    expect(report.checksPassed).toEqual(
      [
        "bootstrap-idempotent-guarded-steps",
        "bootstrap-static-syntax",
        "credential-shaped-literals-absent",
        "default-deny-egress-with-allowlist",
        "default-deny-ingress-with-allowlist",
        "mcp-read-only-default",
        "postgres-loopback-binding",
        "required-files-present",
        "required-resources-present",
        "secret-variables-sensitive-without-default",
      ].sort(),
    );
  });

  it("serialized_report_is_byte_stable_across_input_ordering", () => {
    const first = expectOk<EngagementEnvValidationReport>(
      validateEngagementEnv(engagementInput()),
    );
    const reversed = engagementInput((files) =>
      Object.fromEntries(Object.entries(files).reverse()),
    );
    const second = expectOk<EngagementEnvValidationReport>(
      validateEngagementEnv(reversed),
    );
    const a = expectOk<string>(serializeEngagementValidationReport(first));
    const b = expectOk<string>(serializeEngagementValidationReport(second));
    expect(a).toBe(b);
    expect(a.endsWith("\n")).toBe(true);
    expect(JSON.parse(a).checksPassed).toEqual(
      [...JSON.parse(a).checksPassed].sort(),
    );
  });

  it("declared_secret_variables_have_no_default_and_carry_sensitive_true", () => {
    const variables = readEngagementFiles()["variables.tf"];
    for (const secret of [
      "backup_encryption_key",
      "mcp_auth_token",
      "postgres_backup_password",
      "postgres_password",
      "ssh_public_key",
    ]) {
      const block = variables.indexOf(`variable "${secret}"`);
      expect(block).toBeGreaterThanOrEqual(0);
      const body = variables.slice(block, variables.indexOf("}", block));
      expect(body).toMatch(/sensitive\s*=\s*true/);
      expect(body).not.toMatch(/default\s*=/);
    }
  });

  it("bootstrap_declares_the_read_only_mcp_profile_and_restore_target", () => {
    const bootstrap = readEngagementFiles()["bootstrap.sh"];
    expect(bootstrap.startsWith("#!/usr/bin/env bash\n")).toBe(true);
    expect(bootstrap).toContain("set -euo pipefail");
    expect(bootstrap).toContain("MCP_PROFILE=read-only");
    expect(bootstrap).toContain("MCP_KINETIC_TOOLS=disabled");
    expect(bootstrap).toContain("pg_dump --format=custom");
    expect(bootstrap).toContain("restore-target");
  });
});

describe("EngagementEnvValidator — hostile input refusals", () => {
  it("refuses_missing_or_proxy_input_with_HOSTILE_INPUT", () => {
    expectErr(
      validateEngagementEnv({
        files: readEngagementFiles(),
        options: {},
      }),
      "HOSTILE_INPUT",
    );
    expectErr(
      validateEngagementEnv({
        files: readEngagementFiles(),
        options: { isProxy: "not-a-function" },
      }),
      "HOSTILE_INPUT",
    );
    expectErr(
      validateEngagementEnv({
        files: readEngagementFiles(),
        options: {
          isProxy: () => {
            throw new Error("detector exploded");
          },
        },
      }),
      "HOSTILE_INPUT",
    );
    expectErr(
      validateEngagementEnv(new Proxy(engagementInput() as object, {})),
      "HOSTILE_INPUT",
    );
    expectErr(
      validateEngagementEnv({
        files: readEngagementFiles(),
        options: new Proxy({ isProxy: types.isProxy }, {}),
      }),
      "HOSTILE_INPUT",
    );
  });

  it("refuses_accessor_property_with_HOSTILE_INPUT", () => {
    const files = readEngagementFiles();
    Object.defineProperty(files, "main.tf", {
      get() {
        return "stolen";
      },
      enumerable: true,
    });
    const error = expectErr(
      validateEngagementEnv({ files, options: { isProxy: types.isProxy } }),
      "HOSTILE_INPUT",
    );
    expect(error.message).toContain("accessor");
  });

  it("refuses_prototype_pollution_keys_with_PROTOTYPE_POLLUTION", () => {
    const files = readEngagementFiles();
    Object.defineProperty(files, "__proto__", {
      value: "polluted",
      enumerable: true,
    });
    expectErr(
      validateEngagementEnv({ files, options: { isProxy: types.isProxy } }),
      "PROTOTYPE_POLLUTION",
    );
  });

  it("refuses_sparse_or_null_nodes_with_HOSTILE_INPUT", () => {
    const sparse = new Array(3);
    sparse[0] = "a";
    expectErr(
      validateEngagementEnv({
        files: { ...readEngagementFiles(), extra: sparse },
        options: { isProxy: types.isProxy },
      }),
      "HOSTILE_INPUT",
    );
    const dense = ["a"];
    (dense as unknown as Record<string, unknown>).extra = "x";
    expectErr(
      validateEngagementEnv({
        files: { ...readEngagementFiles(), extra: dense },
        options: { isProxy: types.isProxy },
      }),
      "HOSTILE_INPUT",
    );
    expectErr(
      validateEngagementEnv({
        files: { ...readEngagementFiles(), "main.tf": null },
        options: { isProxy: types.isProxy },
      }),
      "HOSTILE_INPUT",
    );
  });

  it("refuses_oversized_or_deep_input_with_BOUNDS_EXCEEDED", () => {
    const tooManyFiles: Record<string, string> = {};
    for (let i = 0; i < MAX_ENGAGEMENT_FILES + 1; i++) {
      tooManyFiles[`extra-${String(i).padStart(2, "0")}.txt`] = "x";
    }
    expectErr(
      validateEngagementEnv({
        files: tooManyFiles,
        options: { isProxy: types.isProxy },
      }),
      "BOUNDS_EXCEEDED",
    );
    let deep: unknown = "leaf";
    for (let i = 0; i < 64; i++) {
      deep = { nested: deep };
    }
    expectErr(
      validateEngagementEnv({
        files: { ...readEngagementFiles(), deep: deep as unknown as string },
        options: { isProxy: types.isProxy },
      }),
      "BOUNDS_EXCEEDED",
    );
    expectErr(
      validateEngagementEnv({
        files: {
          ...readEngagementFiles(),
          huge: "x".repeat(MAX_ENGAGEMENT_FILE_BYTES + 1),
        },
        options: { isProxy: types.isProxy },
      }),
      "BOUNDS_EXCEEDED",
    );
  });
});

describe("EngagementEnvValidator — deployment contract refusals", () => {
  it("refuses_missing_required_engagement_resources_with_MALFORMED_ONTOLOGY", () => {
    expectErr(
      validateEngagementEnv(
        engagementInput((files) => {
          delete files["README.md"];
          return files;
        }),
      ),
      "MALFORMED_ONTOLOGY",
    );
    const withoutBackups = engagementInput((files) => ({
      ...files,
      "main.tf": files["main.tf"].replace(
        'resource "terraform_data" "scheduled_backups"',
        'resource "terraform_data" "renamed_backups"',
      ),
    }));
    const error = expectErr(
      validateEngagementEnv(withoutBackups),
      "MALFORMED_ONTOLOGY",
    );
    expect(error.message).toContain("backup");
    const withoutDeny = engagementInput((files) => ({
      ...files,
      "network.tf": files["network.tf"].replace(
        "ingress default-deny",
        "ingress rule",
      ),
    }));
    expectErr(validateEngagementEnv(withoutDeny), "MALFORMED_ONTOLOGY");
  });

  it("refuses_unmarked_or_defaulted_secret_variable_with_MALFORMED_ONTOLOGY", () => {
    const unmarked = engagementInput((files) => ({
      ...files,
      "variables.tf": files["variables.tf"].replace(
        'sensitive   = true\n}\n\nvariable "backup_encryption_key"',
        'sensitive   = false\n}\n\nvariable "backup_encryption_key"',
      ),
    }));
    const unmarkedError = expectErr(
      validateEngagementEnv(unmarked),
      "MALFORMED_ONTOLOGY",
    );
    expect(unmarkedError.message).toContain("postgres_password");
    const defaulted = engagementInput((files) => ({
      ...files,
      "variables.tf": files["variables.tf"].replace(
        'sensitive   = true\n}\n\nvariable "backup_encryption_key"',
        'sensitive   = true\n  default     = "operator-supplied"\n}\n\nvariable "backup_encryption_key"',
      ),
    }));
    expectErr(validateEngagementEnv(defaulted), "MALFORMED_ONTOLOGY");
  });

  it("refuses_credential_shaped_literal_without_echoing_value", () => {
    const token = "sk-realsecretvalue01";
    const poisoned = engagementInput((files) => ({
      ...files,
      "main.tf": `${files["main.tf"]}\n# local_test_token = "${token}"\n`,
    }));
    const error = expectErr(
      validateEngagementEnv(poisoned),
      "MALFORMED_ONTOLOGY",
    );
    expect(error.message).toContain("credential-shaped");
    expect(error.message).not.toContain(token);
    expect(CREDENTIAL_PATTERNS.length).toBeGreaterThan(0);
  });

  it("refuses_kinetic_tools_enabled_by_default_with_MALFORMED_ONTOLOGY", () => {
    const flipped = engagementInput((files) => ({
      ...files,
      "variables.tf": files["variables.tf"].replace(
        "default     = true",
        "default     = false",
      ),
    }));
    const error = expectErr(
      validateEngagementEnv(flipped),
      "MALFORMED_ONTOLOGY",
    );
    expect(error.message).toContain("mcp_read_only");
    const kinetic = engagementInput((files) => ({
      ...files,
      "bootstrap.sh": files["bootstrap.sh"].replace(
        "MCP_KINETIC_TOOLS=disabled",
        "MCP_KINETIC_TOOLS=enabled",
      ),
    }));
    expectErr(validateEngagementEnv(kinetic), "MALFORMED_ONTOLOGY");
  });

  it("refuses_invalid_or_non_idempotent_bootstrap_script_with_MALFORMED_ONTOLOGY", () => {
    const withoutFlags = engagementInput((files) => ({
      ...files,
      "bootstrap.sh": files["bootstrap.sh"].replace(
        "set -euo pipefail",
        "set -e",
      ),
    }));
    const flagsError = expectErr(
      validateEngagementEnv(withoutFlags),
      "MALFORMED_ONTOLOGY",
    );
    expect(flagsError.message).toContain("set -euo pipefail");
    const unbalanced = engagementInput((files) => ({
      ...files,
      "bootstrap.sh": `${files["bootstrap.sh"]}\nif true; then\n  echo dangling block\n`,
    }));
    expectErr(validateEngagementEnv(unbalanced), "MALFORMED_ONTOLOGY");
    const unquoted = engagementInput((files) => ({
      ...files,
      "bootstrap.sh": `${files["bootstrap.sh"]}\necho "unbalanced\n`,
    }));
    expectErr(validateEngagementEnv(unquoted), "MALFORMED_ONTOLOGY");
    const nonIdempotent = engagementInput((files) => ({
      ...files,
      "bootstrap.sh": files["bootstrap.sh"].split("mkdir -p").join("mkdir "),
    }));
    expectErr(validateEngagementEnv(nonIdempotent), "MALFORMED_ONTOLOGY");
  });
});

describe("EngagementEnvValidator — reviewer round 1 fixes", () => {
  it("refuses_required_declarations_present_only_in_comments_with_MALFORMED_ONTOLOGY", () => {
    // The monitoring resource exists only as a commented-out header.
    const commentedResource = engagementInput((files) => ({
      ...files,
      "main.tf": files["main.tf"].replace(
        'resource "terraform_data" "monitoring" {',
        '# resource "terraform_data" "monitoring" {',
      ),
    }));
    const resourceError = expectErr(
      validateEngagementEnv(commentedResource),
      "MALFORMED_ONTOLOGY",
    );
    expect(resourceError.message).toContain("monitoring");

    // The default-deny egress rule and the loopback binding survive only
    // inside comments in network.tf.
    const commentedNetwork = engagementInput((files) => ({
      ...files,
      "network.tf": files["network.tf"]
        .replace(
          '["egress default-deny drop all"],',
          "# egress default-deny drop all (documentation only)",
        )
        .replace('"127.0.0.1"', "# loopback address documented here only"),
    }));
    const networkError = expectErr(
      validateEngagementEnv(commentedNetwork),
      "MALFORMED_ONTOLOGY",
    );
    expect(networkError.message).toContain("default-deny");
  });

  it("applies_only_records_state_and_defers_provisioning_to_the_runbook", () => {
    const files = readEngagementFiles();
    expect(files["main.tf"]).not.toContain('provisioner "local-exec"');
    expect(files["main.tf"]).toContain("does NOT provision");
    expect(files["README.md"]).toContain("does NOT provision");
    expect(files["README.md"]).toContain("Running the bootstrap");
  });

  it("generates_valid_nftables_rules_inside_chains_and_loads_them", () => {
    const bootstrap = readEngagementFiles()["bootstrap.sh"];
    expect(bootstrap).toContain("ip saddr ${cidr} accept");
    expect(bootstrap).toContain("ip daddr ${cidr} accept");
    expect(bootstrap).toContain("nft -f");
    expect(bootstrap).not.toMatch(/echo\s+"ingress accept from/);
    expect(bootstrap).not.toMatch(/echo\s+"egress accept to/);
  });

  it("feeds_psql_statements_through_variable_interpolating_stdin", () => {
    const bootstrap = readEngagementFiles()["bootstrap.sh"];
    expect(bootstrap).toContain(
      'SELECT 1 FROM pg_database WHERE datname = :"pgdb";',
    );
    expect(bootstrap).toContain(
      "CREATE ROLE :\"pguser\" WITH LOGIN PASSWORD :'pgpass';",
    );
    // psql -c never interpolates :vars — such a command is a regression.
    expect(bootstrap).not.toMatch(/psql[^\n]*-c[^\n]*:'/);
  });

  it("validates_and_quotes_postgres_identifiers_before_sql_use", () => {
    const bootstrap = readEngagementFiles()["bootstrap.sh"];
    expect(bootstrap).toContain("^[a-z_][a-z0-9_]{0,62}$");
    expect(bootstrap).toContain('CREATE DATABASE :"pgdb";');
    expect(bootstrap).not.toMatch(/CREATE DATABASE \$\{POSTGRES_DB_NAME\}/);
    expect(bootstrap).not.toMatch(/CREATE ROLE \$\{POSTGRES_USER_NAME\}/);
  });

  it("gives_the_backup_job_readable_credentials_and_a_dedicated_dump_role", () => {
    const bootstrap = readEngagementFiles()["bootstrap.sh"];
    expect(bootstrap).toContain(
      'chown root:"${SERVICE_USER}" /etc/engagement/backup.env',
    );
    expect(bootstrap).toContain("chmod 0640 /etc/engagement/backup.env");
    expect(bootstrap).toContain("PGUSER=${BACKUP_ROLE_NAME}");
    expect(bootstrap).toContain(
      'pg_dump --format=custom --host="${PGHOST}" --username="${PGUSER}"',
    );
    expect(bootstrap).toContain('GRANT :"pgapp" TO :"pguser";');
    // the old 0600 root-only mode is a regression: the job could not read it
    expect(bootstrap).not.toContain("chmod 0600 /etc/engagement/backup.env");
  });
});
