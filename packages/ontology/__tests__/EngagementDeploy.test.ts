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

/**
 * Every call supplies the TRUSTED out-of-band Proxy detector: the validator
 * requires it before any reflection on the input.
 */
function validateWithTrustedDetector(
  input: unknown,
  trustedIsProxy: (value: unknown) => boolean = types.isProxy,
): ReturnType<typeof validateEngagementEnv> {
  return validateEngagementEnv(input, trustedIsProxy);
}

describe("EngagementEnvValidator — deployed engagement files", () => {
  it("validates_the_deployed_engagement_files_and_reports_every_check", () => {
    const report = expectOk<EngagementEnvValidationReport>(
      validateWithTrustedDetector(engagementInput()),
    );
    expect(report.filesValidated).toEqual([...REQUIRED_FILES].sort());
    expect(report.checksPassed).toEqual(
      [
        "bootstrap-idempotent-guarded-steps",
        "bootstrap-basic-structural-check",
        "credential-shaped-literals-absent",
        "default-deny-egress-with-allowlist",
        "default-deny-ingress-with-allowlist",
        "mcp-read-only-default",
        "postgres-loopback-binding",
        "required-files-present",
        "required-resources-present",
        "secret-variables-sensitive-without-default",
        "terraform-provisioning-path",
        "terraform-structural-balance",
      ].sort(),
    );
  });

  it("serialized_report_is_byte_stable_across_input_ordering", () => {
    const first = expectOk<EngagementEnvValidationReport>(
      validateWithTrustedDetector(engagementInput()),
    );
    const reversed = engagementInput((files) =>
      Object.fromEntries(Object.entries(files).reverse()),
    );
    const second = expectOk<EngagementEnvValidationReport>(
      validateWithTrustedDetector(reversed),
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
    expect(bootstrap).toContain('MCP_PROFILE="${MCP_PROFILE:-read-only}"');
    expect(bootstrap).toContain("MCP_KINETIC_TOOLS=disabled");
    expect(bootstrap).toContain("pg_dump --format=custom");
    expect(bootstrap).toContain("restore-target");
  });
});

describe("EngagementEnvValidator — hostile input refusals", () => {
  it("refuses_missing_or_proxy_input_with_HOSTILE_INPUT", () => {
    expectErr(
      validateWithTrustedDetector({
        files: readEngagementFiles(),
        options: {},
      }),
      "HOSTILE_INPUT",
    );
    expectErr(
      validateWithTrustedDetector({
        files: readEngagementFiles(),
        options: { isProxy: "not-a-function" },
      }),
      "HOSTILE_INPUT",
    );
    expectErr(
      validateWithTrustedDetector({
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
      validateWithTrustedDetector(new Proxy(engagementInput() as object, {})),
      "HOSTILE_INPUT",
    );
    expectErr(
      validateWithTrustedDetector({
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
      validateWithTrustedDetector({
        files,
        options: { isProxy: types.isProxy },
      }),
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
      validateWithTrustedDetector({
        files,
        options: { isProxy: types.isProxy },
      }),
      "PROTOTYPE_POLLUTION",
    );
  });

  it("refuses_sparse_or_null_nodes_with_HOSTILE_INPUT", () => {
    const sparse = new Array(3);
    sparse[0] = "a";
    expectErr(
      validateWithTrustedDetector({
        files: { ...readEngagementFiles(), extra: sparse },
        options: { isProxy: types.isProxy },
      }),
      "HOSTILE_INPUT",
    );
    const dense = ["a"];
    (dense as unknown as Record<string, unknown>).extra = "x";
    expectErr(
      validateWithTrustedDetector({
        files: { ...readEngagementFiles(), extra: dense },
        options: { isProxy: types.isProxy },
      }),
      "HOSTILE_INPUT",
    );
    expectErr(
      validateWithTrustedDetector({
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
      validateWithTrustedDetector({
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
      validateWithTrustedDetector({
        files: { ...readEngagementFiles(), deep: deep as unknown as string },
        options: { isProxy: types.isProxy },
      }),
      "BOUNDS_EXCEEDED",
    );
    expectErr(
      validateWithTrustedDetector({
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
      validateWithTrustedDetector(
        engagementInput((files) => {
          delete files["README.md"];
          return files;
        }),
      ),
      "MALFORMED_ONTOLOGY",
    );
    const withoutBackups = engagementInput((files) => ({
      ...files,
      "bootstrap.sh": files["bootstrap.sh"].replace(
        "pg_dump --format=custom",
        "pg_dump --format=plain",
      ),
    }));
    const error = expectErr(
      validateWithTrustedDetector(withoutBackups),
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
    expectErr(validateWithTrustedDetector(withoutDeny), "MALFORMED_ONTOLOGY");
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
      validateWithTrustedDetector(unmarked),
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
    expectErr(validateWithTrustedDetector(defaulted), "MALFORMED_ONTOLOGY");
  });

  it("refuses_credential_shaped_literal_without_echoing_value", () => {
    const token = "sk-realsecretvalue01";
    const poisoned = engagementInput((files) => ({
      ...files,
      "main.tf": `${files["main.tf"]}\n# local_test_token = "${token}"\n`,
    }));
    const error = expectErr(
      validateWithTrustedDetector(poisoned),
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
      validateWithTrustedDetector(flipped),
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
    expectErr(validateWithTrustedDetector(kinetic), "MALFORMED_ONTOLOGY");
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
      validateWithTrustedDetector(withoutFlags),
      "MALFORMED_ONTOLOGY",
    );
    expect(flagsError.message).toContain("set -euo pipefail");
    const unbalanced = engagementInput((files) => ({
      ...files,
      "bootstrap.sh": `${files["bootstrap.sh"]}\nif true; then\n  echo dangling block\n`,
    }));
    expectErr(validateWithTrustedDetector(unbalanced), "MALFORMED_ONTOLOGY");
    const unquoted = engagementInput((files) => ({
      ...files,
      "bootstrap.sh": `${files["bootstrap.sh"]}\necho "unbalanced\n`,
    }));
    expectErr(validateWithTrustedDetector(unquoted), "MALFORMED_ONTOLOGY");
    const nonIdempotent = engagementInput((files) => ({
      ...files,
      "bootstrap.sh": files["bootstrap.sh"].split("mkdir -p").join("mkdir "),
    }));
    expectErr(validateWithTrustedDetector(nonIdempotent), "MALFORMED_ONTOLOGY");
  });
});

describe("EngagementEnvValidator — reviewer round 2 fixes", () => {
  it("refuses_count_balanced_shell_syntax_errors_with_MALFORMED_ONTOLOGY", () => {
    // `if true; fi` keeps the naive if/fi counts balanced but is a real
    // syntax error — the structural parser must refuse it.
    const balancedButInvalid = engagementInput((files) => ({
      ...files,
      "bootstrap.sh": `${files["bootstrap.sh"]}\nif true; fi\n`,
    }));
    const error = expectErr(
      validateWithTrustedDetector(balancedButInvalid),
      "MALFORMED_ONTOLOGY",
    );
    expect(error.message).toContain("basic structural shell check");
    const unterminatedCase = engagementInput((files) => ({
      ...files,
      "bootstrap.sh": `${files["bootstrap.sh"]}\ncase value in pattern) echo item esac\n`,
    }));
    expectErr(
      validateWithTrustedDetector(unterminatedCase),
      "MALFORMED_ONTOLOGY",
    );
  });

  it("gates_every_object_behind_the_proxy_detector_before_reflection", () => {
    // A root Proxy whose getPrototypeOf trap records access: the detector
    // must refuse the input BEFORE any reflection (getPrototypeOf,
    // descriptor reads beyond the detector lookup) runs.
    let trapRan = false;
    const hostileRoot = new Proxy(
      { files: readEngagementFiles(), options: { isProxy: types.isProxy } },
      {
        getPrototypeOf(): object | null {
          trapRan = true;
          return Object.prototype;
        },
      },
    );
    const error = expectErr(
      validateWithTrustedDetector(hostileRoot),
      "HOSTILE_INPUT",
    );
    expect(error.message).toContain("Proxy");
    expect(trapRan).toBe(false);
  });
});

describe("EngagementEnvValidator — reviewer round 3 fixes", () => {
  it("rejects_variable_driven_module_sources_and_declares_no_module_block", () => {
    // Finding 1: `source = var.vps_module_source` is not valid Terraform —
    // module sources must be literal strings.
    const withModule = engagementInput((files) => ({
      ...files,
      "main.tf": `${files["main.tf"]}\nmodule "engagement_vps" {\n  source = var.vps_module_source\n}\n`,
    }));
    const moduleError = expectErr(
      validateWithTrustedDetector(withModule),
      "MALFORMED_ONTOLOGY",
    );
    expect(moduleError.message).toContain("module");
    const withVariableSource = engagementInput((files) => ({
      ...files,
      "main.tf": `${files["main.tf"]}\nsource = var.vps_module_source\n`,
    }));
    expectErr(
      validateWithTrustedDetector(withVariableSource),
      "MALFORMED_ONTOLOGY",
    );
    // The deployed stack itself is clean.
    const files = readEngagementFiles();
    expect(files["main.tf"]).not.toMatch(/module\s+"/);
    expect(files["main.tf"]).not.toMatch(/source\s*=\s*var\./);
  });

  it("takes_the_existing_vps_through_variables_without_a_module", () => {
    // Finding 2: the stack must not claim to create the VPS; it applies the
    // bootstrap and network configuration to the operator-provisioned host.
    const files = readEngagementFiles();
    expect(files["main.tf"]).toContain("host = var.vps_host");
    expect(files["main.tf"]).toContain("user = var.vps_ssh_user");
    expect(files["variables.tf"]).toContain('variable "vps_host"');
    expect(files["variables.tf"]).toContain('variable "vps_ssh_user"');
    expect(files["README.md"]).toContain("provisions the dedicated VPS");
    expect(files["README.md"]).toContain("operator-provisioned VPS");
  });

  it("transports_secrets_encoded_and_never_sources_the_env_file", () => {
    // Finding 3: raw interpolated values in a sourced KEY=value file can
    // execute shell syntax; the transport must be base64 + non-shell decode.
    const files = readEngagementFiles();
    expect(files["main.tf"]).toMatch(/POSTGRES_PASSWORD=\$\{base64encode\(/);
    expect(files["main.tf"]).not.toMatch(/\. \/root\/\.engagement\.env/);
    expect(files["main.tf"]).not.toContain("set -a");
    expect(files["bootstrap.sh"]).toMatch(/base64 -d/);
    expect(files["bootstrap.sh"]).toMatch(/printf -v/);
    expect(files["bootstrap.sh"]).not.toMatch(/\. \/root\/\.engagement\.env/);
    // A sourced value would be a refusal through the validator too.
    const sourcing = engagementInput((files) => ({
      ...files,
      "main.tf": `${files["main.tf"]}\nsudo bash -c 'set -a; . /root/.engagement.env'\n`,
    }));
    const sourcingError = expectErr(
      validateWithTrustedDetector(sourcing),
      "MALFORMED_ONTOLOGY",
    );
    expect(sourcingError.message).toContain("sourced");
  });

  it("exports_the_decoded_backup_credentials_before_the_backup_programs", () => {
    // Finding 4: printf -v does not export — pg_dump needs PGPASSWORD and
    // openssl needs BACKUP_KEY_MATERIAL in their environment.
    const bootstrap = readEngagementFiles()["bootstrap.sh"];
    const exportPasswordAt = bootstrap.indexOf("export RESTORE_TARGET_DIR");
    const exportKeyAt = bootstrap.indexOf("export BACKUP_KEY_MATERIAL");
    const pgDumpAt = bootstrap.indexOf("pg_dump --format=custom");
    const opensslAt = bootstrap.indexOf("openssl enc");
    expect(exportPasswordAt).toBeGreaterThanOrEqual(0);
    expect(exportKeyAt).toBeGreaterThan(exportPasswordAt);
    expect(exportPasswordAt).toBeLessThan(pgDumpAt);
    expect(exportKeyAt).toBeLessThan(opensslAt);
    expect(bootstrap).toMatch(
      /export RESTORE_TARGET_DIR POSTGRES_DB_NAME PGHOST PGUSER PGPASSWORD/,
    );
  });

  it("removes_the_plaintext_dump_before_disabling_the_exit_trap", () => {
    // Finding 5: after publishing the ciphertext, the plaintext must be
    // removed before the trap is disabled and the pruning runs.
    const bootstrap = readEngagementFiles()["bootstrap.sh"];
    const publishAt = bootstrap.indexOf(
      'mv "${BACKUP_PARTIAL}" "${BACKUP_CIPHER}"',
    );
    const rmPlainAt = bootstrap.indexOf('rm -f "${BACKUP_PLAIN}"', publishAt);
    const trapOffAt = bootstrap.indexOf("trap - EXIT");
    expect(publishAt).toBeGreaterThanOrEqual(0);
    expect(rmPlainAt).toBeGreaterThan(publishAt);
    expect(rmPlainAt).toBeLessThan(trapOffAt);
  });

  it("gates_the_root_with_the_out_of_band_detector_before_any_reflection", () => {
    // Finding 6: a Proxy root with a hostile getOwnPropertyDescriptor trap
    // must be refused by the out-of-band detector BEFORE the validator
    // reads any descriptor — the trap must never fire.
    let descriptorTrapRan = false;
    const hostileRoot = new Proxy(
      { files: readEngagementFiles(), options: { isProxy: types.isProxy } },
      {
        getOwnPropertyDescriptor(): PropertyDescriptor | undefined {
          descriptorTrapRan = true;
          return undefined;
        },
      },
    );
    const error = expectErr(
      validateWithTrustedDetector(hostileRoot, types.isProxy),
      "HOSTILE_INPUT",
    );
    expect(error.message).toContain("Proxy");
    expect(descriptorTrapRan).toBe(false);
  });
});

describe("EngagementEnvValidator — reviewer round 1 fixes", () => {
  it("refuses_required_declarations_present_only_in_comments_with_MALFORMED_ONTOLOGY", () => {
    // The remote-exec provisioner exists only as a commented-out header.
    const commentedResource = engagementInput((files) => ({
      ...files,
      "main.tf": files["main.tf"].replace(
        'provisioner "remote-exec" {',
        '# provisioner "remote-exec" {',
      ),
    }));
    const resourceError = expectErr(
      validateWithTrustedDetector(commentedResource),
      "MALFORMED_ONTOLOGY",
    );
    expect(resourceError.message).toContain("remote-exec");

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
      validateWithTrustedDetector(commentedNetwork),
      "MALFORMED_ONTOLOGY",
    );
    expect(networkError.message).toContain("default-deny");
  });

  it("applies_the_bootstrap_and_network_config_to_the_operator_provisioned_vps_over_ssh", () => {
    const files = readEngagementFiles();
    // Terraform module sources must be literal strings: no module block and
    // no variable-driven source may exist in this stack.
    expect(files["main.tf"]).not.toMatch(/module\s+"/);
    expect(files["main.tf"]).not.toMatch(/source\s*=\s*var\./);
    expect(files["variables.tf"]).not.toContain("vps_module_source");
    // The stack takes the existing VPS through variables and applies the
    // bootstrap and network configuration over ssh via terraform_data.
    expect(files["main.tf"]).toContain(
      'resource "terraform_data" "bootstrap_execution"',
    );
    expect(files["main.tf"]).toContain('provisioner "file"');
    expect(files["main.tf"]).toContain('provisioner "remote-exec"');
    expect(files["main.tf"]).toContain('type = "ssh"');
    expect(files["main.tf"]).toContain("host = var.vps_host");
    expect(files["main.tf"]).toContain("user = var.vps_ssh_user");
    // no echo-only provisioner anywhere
    expect(files["network.tf"]).not.toMatch(/provisioner\s+"/);
    expect(files["main.tf"]).not.toContain('provisioner "local-exec"');
    // secrets reach the remote session through a file, never argv
    expect(files["main.tf"]).toContain("bootstrap_env");
    // The README states the boundary plainly: the VPS is operator-provisioned.
    expect(files["README.md"]).toContain("provisions the dedicated VPS");
    expect(files["README.md"]).toContain("no Terraform module\nblock");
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
      'CREATE ROLE :"pguser" WITH LOGIN PASSWORD $(pg_quote_literal "${POSTGRES_PASSWORD}");',
    );
    // passwords never travel as psql -v process arguments
    expect(bootstrap).not.toContain("-v pgpass=");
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
    expect(bootstrap).toContain(
      'PGUSER=$(encode_env_value "${BACKUP_ROLE_NAME}")',
    );
    expect(bootstrap).toContain(
      'pg_dump --format=custom --host="${PGHOST}" --username="${PGUSER}"',
    );
    expect(bootstrap).toContain('GRANT :"pgapp" TO :"pguser";');
    // the old 0600 root-only mode is a regression: the job could not read it
    expect(bootstrap).not.toContain("chmod 0600 /etc/engagement/backup.env");
  });

  it("updates_the_backup_role_password_on_rerun", () => {
    const bootstrap = readEngagementFiles()["bootstrap.sh"];
    expect(bootstrap).toMatch(
      /BACKUP_ROLE_EXISTS[\s\S]{0,700}ALTER ROLE :"pguser" WITH LOGIN PASSWORD \$\(pg_quote_literal "\$\{POSTGRES_BACKUP_PASSWORD\}"\);/,
    );
  });

  it("keeps_secrets_out_of_process_arguments_and_readme_recommendations", () => {
    const files = readEngagementFiles();
    // no `-var` recommendation for secrets in the runbook or the example
    expect(files["README.md"]).not.toMatch(/variables\s+or\s+-var/);
    expect(files["terraform.tfvars.example"]).not.toMatch(
      /variables\s+or\s+-var/,
    );
    expect(files["README.md"]).toMatch(/TF_VAR_postgres_backup_password/);
    // psql receives password literals through stdin, not argv
    expect(files["bootstrap.sh"]).not.toContain("-v pgpass=");
  });

  it("stores_backup_secrets_encoded_and_never_shell_sources_them", () => {
    const bootstrap = readEngagementFiles()["bootstrap.sh"];
    expect(bootstrap).toContain(
      'encode_env_value "${POSTGRES_BACKUP_PASSWORD}"',
    );
    expect(bootstrap).toContain("base64 -d");
    // a shell-sourced env file would execute secret values as shell syntax
    expect(bootstrap).not.toContain(". /etc/engagement/backup.env");
    expect(bootstrap).not.toContain(
      "EnvironmentFile=/etc/engagement/backup.env",
    );
  });

  it("cleans_up_plaintext_intermediates_with_a_trap_and_publishes_ciphertext_last", () => {
    const bootstrap = readEngagementFiles()["bootstrap.sh"];
    expect(bootstrap).toContain("trap cleanup_intermediates EXIT");
    expect(bootstrap).toContain('mv "${BACKUP_PARTIAL}" "${BACKUP_CIPHER}"');
    // the plaintext dump is never left behind on an openssl failure
    expect(bootstrap).toContain('rm -f "${BACKUP_PLAIN}" "${BACKUP_PARTIAL}"');
  });

  it("validates_cidrs_strictly_and_replaces_the_policy_only_after_validation", () => {
    const bootstrap = readEngagementFiles()["bootstrap.sh"];
    expect(bootstrap).toContain("cidr_is_ipv4");
    expect(bootstrap).toContain("-le 255");
    // IPv6 is refused outright: the emitted selectors are IPv4-only
    expect(bootstrap).toContain("*:*)");
    expect(bootstrap).toContain("is not a valid IPv4 CIDR");
    // the ruleset is validated with nft -c BEFORE the active table is touched
    const checkIndex = bootstrap.indexOf("nft -c -f");
    const deleteIndex = bootstrap.indexOf("nft delete table");
    expect(checkIndex).toBeGreaterThanOrEqual(0);
    expect(deleteIndex).toBeGreaterThan(checkIndex);
  });
});

describe("EngagementEnvValidator — reviewer round 4 fixes", () => {
  it("replaces_the_bootstrap_on_every_effective_configuration_change", () => {
    // Finding 1: triggers_replace must track the effective non-secret
    // configuration, and secret rotation must go through an explicit
    // revision input instead of exposing raw values in the triggers.
    const main = readEngagementFiles()["main.tf"];
    const triggers = main.slice(
      main.indexOf("triggers_replace = {"),
      main.indexOf("connection {"),
    );
    for (const key of [
      "slug",
      "host",
      "ssh_user",
      "script_hash",
      "db_name",
      "db_user",
      "backup_schedule",
      "mcp_profile",
      "ingress_cidrs",
      "egress_cidrs",
      "db_egress_cidrs",
    ]) {
      expect(triggers).toContain(key);
    }
    expect(triggers).toContain("config_revision");
    // raw secret values never appear as trigger keys
    expect(triggers).not.toMatch(/postgres_password|auth_token|encryption_key/);
    expect(main).toMatch(
      /config_revision\s*=\s*var\.bootstrap_config_revision/,
    );
    const variables = readEngagementFiles()["variables.tf"];
    expect(variables).toContain('variable "bootstrap_config_revision"');
  });

  it("cleans_up_the_staged_secret_files_on_success_and_failure", () => {
    // Finding 2: the shred of the staged secret files must run from an EXIT
    // trap (success AND failure) and must never mask the bootstrap result.
    const main = readEngagementFiles()["main.tf"];
    const trapAt = main.indexOf("trap ");
    const shredAt = main.indexOf("shred -u /root/.engagement.env");
    const exitAt = main.indexOf("EXIT", trapAt);
    expect(trapAt).toBeGreaterThanOrEqual(0);
    expect(shredAt).toBeGreaterThan(trapAt);
    expect(exitAt).toBeGreaterThan(trapAt);
    expect(exitAt).toBeLessThan(shredAt);
    // a cleanup failure must not abort the trap or change the exit status
    expect(main).toMatch(/\|\| true\\?" EXIT/);
  });

  it("configures_the_active_postgres_path_and_verifies_loopback", () => {
    // Finding 3: the conf.d file must land in the directory the RUNNING
    // server includes, the server must be reloaded (restarted when a
    // reload cannot apply listen_addresses), and the effective value
    // checked before the run continues.
    const bootstrap = readEngagementFiles()["bootstrap.sh"];
    expect(bootstrap).toContain("SHOW config_file;");
    expect(bootstrap).toMatch(/POSTGRES_CONF_DIR=.*dirname/);
    expect(bootstrap).toContain("include_dir");
    expect(bootstrap).toContain("SELECT pg_reload_conf();");
    expect(bootstrap).toContain("SHOW listen_addresses;");
    expect(bootstrap).toContain("systemctl restart postgresql");
    expect(bootstrap).toContain(
      "postgres is not bound to the loopback interface",
    );
  });

  it("gives_the_mcp_service_the_provisioned_database_credentials", () => {
    // Finding 4: the MCP service environment must carry the database name,
    // host, user and password, and the bootstrap must verify connectivity.
    const bootstrap = readEngagementFiles()["bootstrap.sh"];
    const envStart = bootstrap.indexOf('service.env.tmp" <<ENV');
    const envEnd = bootstrap.indexOf("\nENV\n", envStart);
    const envBlock = bootstrap.slice(envStart, envEnd);
    expect(envBlock).toContain("POSTGRES_DB_NAME=");
    expect(envBlock).toContain("PGHOST=127.0.0.1");
    expect(envBlock).toContain("POSTGRES_USER=");
    expect(envBlock).toContain("POSTGRES_PASSWORD=");
    expect(bootstrap).toContain('PGPASSWORD="${POSTGRES_PASSWORD}"');
    expect(bootstrap).toContain("cannot reach the provisioned database");
  });

  it("wires_the_mcp_read_only_override_through_to_the_bootstrap", () => {
    // Finding 5: mcp_read_only = false must produce the full profile on
    // the VPS, not a hard-coded read-only bootstrap.
    const files = readEngagementFiles();
    expect(files["main.tf"]).toContain(
      'mcp_profile        = var.mcp_read_only ? "read-only" : "full"',
    );
    expect(files["main.tf"]).toContain(
      "MCP_PROFILE=${base64encode(local.mcp_profile)}",
    );
    expect(files["bootstrap.sh"]).toContain(
      'MCP_PROFILE="${MCP_PROFILE:-read-only}"',
    );
    expect(files["bootstrap.sh"]).toMatch(/full\) MCP_KINETIC_TOOLS=enabled/);
    // the read-only hard default remains the fallback
    expect(files["bootstrap.sh"]).toMatch(
      /read-only\) MCP_KINETIC_TOOLS=disabled/,
    );
  });

  it("refuses_forged_variable_declarations_inside_heredocs_with_MALFORMED_ONTOLOGY", () => {
    // Finding 6: a heredoc body is data, not Terraform syntax — a forged
    // `variable "postgres_password" { sensitive = true }` inside it must
    // not conceal a real non-sensitive declaration.
    const forgedHeredoc = [
      "",
      'variable "documentation_note" {',
      "  description = <<-DOC",
      '  variable "postgres_password" {',
      "    sensitive = true",
      "  }",
      "  DOC",
      "}",
      "",
    ].join("\n");
    const forged = engagementInput((files) => ({
      ...files,
      "variables.tf":
        files["variables.tf"].replace(
          '  type        = string\n  sensitive   = true\n}\n\nvariable "backup_encryption_key"',
          '  type        = string\n}\n\nvariable "backup_encryption_key"',
        ) + forgedHeredoc,
    }));
    const error = expectErr(
      validateWithTrustedDetector(forged),
      "MALFORMED_ONTOLOGY",
    );
    expect(error.message).toContain("postgres_password");
  });

  it("refuses_duplicate_variable_declarations_with_MALFORMED_ONTOLOGY", () => {
    // Finding 6: duplicate declarations make which body applies ambiguous.
    const duplicated = engagementInput((files) => ({
      ...files,
      "variables.tf": `${files["variables.tf"]}\nvariable "postgres_password" {\n  sensitive = true\n}\n`,
    }));
    const error = expectErr(
      validateWithTrustedDetector(duplicated),
      "MALFORMED_ONTOLOGY",
    );
    expect(error.message).toContain("duplicate variable declaration");
  });

  it("refuses_missing_redirection_targets_with_MALFORMED_ONTOLOGY", () => {
    // Finding 7: `echo >` (no target) is invalid shell syntax; the
    // structural check must refuse it instead of tokenizing it as words.
    const danglingRedirect = engagementInput((files) => ({
      ...files,
      "bootstrap.sh": `${files["bootstrap.sh"]}\necho >\n`,
    }));
    const error = expectErr(
      validateWithTrustedDetector(danglingRedirect),
      "MALFORMED_ONTOLOGY",
    );
    expect(error.message).toContain("basic structural shell check");
    // the check is honestly named — never claimed bash -n equivalent
    const bootstrap = readEngagementFiles()["bootstrap.sh"];
    expect(bootstrap).toContain("set -euo pipefail");
    const report = expectOk<EngagementEnvValidationReport>(
      validateWithTrustedDetector(engagementInput()),
    );
    expect(report.checksPassed).toContain("bootstrap-basic-structural-check");
  });
});

describe("EngagementEnvValidator — reviewer round 5 fixes", () => {
  it("refuses_unbalanced_terraform_block_structure_with_MALFORMED_ONTOLOGY", () => {
    // Finding 1: a `locals` block that closes early leaves the remaining
    // assignments as invalid top-level syntax — the static validator must
    // refuse that malformation instead of matching text patterns only.
    const brokenLocals = engagementInput((files) => ({
      ...files,
      "main.tf": files["main.tf"].replace(
        "  ENV\n}",
        '  ENV\n}\n\n  bootstrap_env = "orphaned"\n}',
      ),
    }));
    const error = expectErr(
      validateWithTrustedDetector(brokenLocals),
      "MALFORMED_ONTOLOGY",
    );
    expect(error.message).toContain("unbalanced Terraform block structure");
    // the deployed stack itself is structurally balanced
    const report = expectOk<EngagementEnvValidationReport>(
      validateWithTrustedDetector(engagementInput()),
    );
    expect(report.checksPassed).toContain("terraform-structural-balance");
  });

  it("permits_loopback_output_in_the_egress_chain", () => {
    // Finding 2: with a drop egress policy and empty default allowlists,
    // the 127.0.0.1 database connect check and the MCP service's Postgres
    // connection are dropped unless loopback output is accepted first.
    const bootstrap = readEngagementFiles()["bootstrap.sh"];
    const egressAt = bootstrap.indexOf("chain egress {");
    expect(egressAt).toBeGreaterThanOrEqual(0);
    const loopbackAt = bootstrap.indexOf("oif lo accept", egressAt);
    const allowlistAt = bootstrap.indexOf("ip daddr ${cidr} accept", egressAt);
    expect(loopbackAt).toBeGreaterThanOrEqual(0);
    expect(loopbackAt).toBeLessThan(allowlistAt);
    // the connections that depend on it remain in place
    expect(bootstrap).toContain("PGHOST=127.0.0.1");
  });

  it("grants_schema_privileges_in_the_engagement_database", () => {
    // Finding 3: the schema GRANT must run connected to POSTGRES_DB_NAME,
    // not to the default postgres database.
    const bootstrap = readEngagementFiles()["bootstrap.sh"];
    const grantAt = bootstrap.indexOf(
      'GRANT ALL ON SCHEMA public TO :"pguser";',
    );
    expect(grantAt).toBeGreaterThanOrEqual(0);
    const invocationStart = bootstrap.lastIndexOf(
      "sudo -u postgres psql",
      grantAt,
    );
    const invocation = bootstrap.slice(invocationStart, grantAt);
    expect(invocation).toContain('-d "${POSTGRES_DB_NAME}"');
  });

  it("requires_the_out_of_band_detector_before_any_reflection_on_the_default_call", () => {
    // Finding 4: the public call without a trusted detector must refuse
    // BEFORE any reflection — a hostile root Proxy must never fire its
    // getOwnPropertyDescriptor trap, not even to recover a detector.
    let descriptorTrapRan = false;
    const hostileRoot = new Proxy(
      { files: readEngagementFiles(), options: { isProxy: types.isProxy } },
      {
        getOwnPropertyDescriptor(): PropertyDescriptor | undefined {
          descriptorTrapRan = true;
          throw new Error("hostile descriptor trap");
        },
      },
    );
    const error = expectErr(
      validateEngagementEnv(hostileRoot),
      "HOSTILE_INPUT",
    );
    expect(error.message).toContain("out-of-band isProxy detector");
    expect(descriptorTrapRan).toBe(false);
  });
});
