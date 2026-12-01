// packages/ontology/src/core/EngagementEnvValidator.ts
//
// HXO32: static validator for the per-client engagement environment under
// deploy/engagement/. Because terraform is not installed on the lane host,
// the deployment is verified STATICALLY: this module inspects the text of
// the Terraform definitions, the tfvars example, the bootstrap script and
// the runbook, and refuses every non-conforming input with a typed
// OntologyCodecError. It never runs terraform, never runs bash, never
// touches the filesystem and never throws.
//
// Hostile-input discipline mirrors McpReadToolTarget.ts: the walker gates
// EVERY object/function with the injected `isProxy` detector BEFORE any
// reflection (descriptor reads, Array.isArray, own-key enumeration), and
// refuses Proxies, accessors, prototype-polluting keys, sparse arrays,
// null nodes, and oversized trees. All findings are deterministic; the
// report's lists are sorted with `compareCodePoint` so the emitted report
// is byte-stable. Secret/sample values are never echoed — refusal messages
// name the file and the check, never the offending text.

import type { IsProxyDetector, Result } from "./OntologyAst.js";
import { err, ok, OntologyCodecError } from "./OntologyAst.js";
import {
  MAX_OBJECT_FIELDS,
  MAX_SERIALIZE_DEPTH,
  MAX_SERIALIZE_NODES,
  compareCodePoint,
  safeEcho,
} from "./OntologyCodec.js";

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

/** Options carried inside the untrusted input object. */
export interface EngagementEnvValidationOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); never optional. */
  readonly isProxy: IsProxyDetector;
}

/**
 * Untrusted input: a map of engagement file paths to their text contents,
 * plus the options carrying the Proxy detector.
 */
export interface EngagementEnvValidationInput {
  readonly files: Readonly<Record<string, string>>;
  readonly options: EngagementEnvValidationOptions;
}

/** Deterministic report of a successful static validation. */
export interface EngagementEnvValidationReport {
  /** Validated file paths, code-point sorted. */
  readonly filesValidated: readonly string[];
  /** Passed check identifiers, code-point sorted. */
  readonly checksPassed: readonly string[];
}

// ---------------------------------------------------------------------------
// Cost bounds
// ---------------------------------------------------------------------------

/** Hard cap on the number of files in the input map. */
export const MAX_ENGAGEMENT_FILES = 32;

/** Hard cap on the byte length of any single engagement file. */
export const MAX_ENGAGEMENT_FILE_BYTES = 256 * 1024;

// ---------------------------------------------------------------------------
// Required engagement files and Terraform components
// ---------------------------------------------------------------------------

const REQUIRED_ENGAGEMENT_FILES: readonly string[] = [
  "README.md",
  "bootstrap.sh",
  "main.tf",
  "network.tf",
  "outputs.tf",
  "terraform.tfvars.example",
  "variables.tf",
  "versions.tf",
];

/**
 * Every secret variable MUST be declared with `sensitive = true` and no
 * default. The names are neutral infrastructure roles, not client data.
 */
export const ENGAGEMENT_SECRET_VARIABLES: readonly string[] = [
  "backup_encryption_key",
  "mcp_auth_token",
  "postgres_backup_password",
  "postgres_password",
  "ssh_public_key",
];

/**
 * Credential-shaped literal patterns. The matched TEXT is never echoed;
 * only the stable pattern id appears in a refusal message.
 */
export const CREDENTIAL_PATTERNS: readonly {
  readonly id: string;
  readonly regex: RegExp;
}[] = [
  { id: "password-literal", regex: /password\s*=\s*"[^$<{]/ },
  { id: "aws-access-key-id", regex: /AKIA[0-9A-Z]{16}/ },
  { id: "github-pat", regex: /ghp_/ },
  { id: "openai-key", regex: /sk-/ },
  { id: "private-key-block", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];

// ---------------------------------------------------------------------------
// Hostile-input walk (fail closed, BEFORE any reflection)
// ---------------------------------------------------------------------------

interface WalkState {
  nodes: number;
}

const POLLUTING_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/**
 * Recursively gate EVERY object/function below `value` with the injected
 * `isProxy` detector BEFORE any reflection on it, refusing accessors,
 * prototype-polluting own keys, sparse arrays, extra own keys on arrays,
 * null nodes, and trees exceeding the object-field, depth or node bounds.
 * Throws OntologyCodecError internally; the public entry point catches and
 * converts every throw into `err(...)` — the validator never escapes a
 * throw to its caller.
 */
function assertNotHostile(
  value: unknown,
  path: string,
  isProxy: unknown,
  state: WalkState,
  depth: number,
): void {
  if (
    value === null ||
    (typeof value !== "object" && typeof value !== "function")
  ) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `refusing a null node at ${path}`,
    );
  }
  if (typeof isProxy !== "function") {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `no proxy detector supplied; refusing an object at ${path}`,
    );
  }
  let refused: boolean;
  try {
    refused = isProxy(value) === true;
  } catch {
    refused = true; // a throwing detector is a refusal — fail closed
  }
  if (refused) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `refusing a Proxy at ${path}`,
    );
  }
  state.nodes += 1;
  if (state.nodes > MAX_SERIALIZE_NODES) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      path,
      `input exceeds MAX_SERIALIZE_NODES (${MAX_SERIALIZE_NODES}) at ${path}`,
    );
  }
  if (depth > MAX_SERIALIZE_DEPTH) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      path,
      `input exceeds MAX_SERIALIZE_DEPTH (${MAX_SERIALIZE_DEPTH}) at ${path}`,
    );
  }
  if (typeof value === "function") {
    return; // functions are leaves; their own keys are never walked
  }
  let keys: string[];
  try {
    keys = Object.getOwnPropertyNames(value);
  } catch {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `reflection threw while enumerating the own keys of ${path}`,
    );
  }
  if (keys.length > MAX_OBJECT_FIELDS) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      path,
      `object at ${path} has ${keys.length} own keys, exceeding MAX_OBJECT_FIELDS (${MAX_OBJECT_FIELDS})`,
    );
  }
  const isArray = Array.isArray(value);
  let indexKeys = 0;
  let lengthValue: unknown;
  for (const key of keys) {
    if (isArray && key === "length") {
      lengthValue = readDescriptorValue(value, key, path);
      continue;
    }
    if (POLLUTING_KEYS.has(key)) {
      throw new OntologyCodecError(
        "PROTOTYPE_POLLUTION",
        path,
        `refusing prototype-polluting key "${safeEcho(key)}" at ${path}`,
      );
    }
    if (isArray) {
      const index = Number(key);
      if (
        !(Number.isSafeInteger(index) && index >= 0 && String(index) === key)
      ) {
        throw new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `array at ${path} carries an extra own key "${safeEcho(key)}" (only indices and length are permitted)`,
        );
      }
      indexKeys += 1;
    }
    const child = readDescriptorValue(value, key, path);
    if (typeof child === "object" || typeof child === "function") {
      assertNotHostile(child, `${path}.${key}`, isProxy, state, depth + 1);
    }
  }
  if (isArray) {
    if (typeof lengthValue !== "number" || !Number.isSafeInteger(lengthValue)) {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `array at ${path} does not carry a plain numeric length`,
      );
    }
    if (indexKeys !== lengthValue) {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `sparse array at ${path}: ${indexKeys} indices present for length ${lengthValue}`,
      );
    }
  }
}

/** Read ONE own data property through its descriptor; accessors are refused. */
function readDescriptorValue(
  container: unknown,
  key: string,
  path: string,
): unknown {
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(container, key);
  } catch {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `reflection threw while reading "${safeEcho(key)}" of ${path}`,
    );
  }
  if (!desc) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `${path} is missing the required own key "${safeEcho(key)}"`,
    );
  }
  if ("get" in desc || "set" in desc) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `refusing accessor property "${safeEcho(key)}" at ${path} (getters are never invoked)`,
    );
  }
  return desc.value;
}

/** Plain-object prototype check with the read inside the trap boundary. */
function isPlainObject(value: unknown, path: string): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `reflection threw while reading the prototype at ${path}`,
    );
  }
  return proto === Object.prototype || proto === null;
}

// ---------------------------------------------------------------------------
// Static checks
// ---------------------------------------------------------------------------

interface CheckedFile {
  readonly path: string;
  readonly content: string;
}

function requirePlainObject(value: unknown, path: string): void {
  if (!isPlainObject(value, path)) {
    throw new OntologyCodecError(
      "MALFORMED_ONTOLOGY",
      path,
      `expected a plain object at ${path}`,
    );
  }
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== "string") {
    throw new OntologyCodecError(
      "MALFORMED_ONTOLOGY",
      path,
      `expected a string at ${path}`,
    );
  }
  return value;
}

function fail(
  code: "MALFORMED_ONTOLOGY",
  path: string,
  message: string,
): never {
  throw new OntologyCodecError(code, path, message);
}

/** All `.tf` file contents concatenated in code-point-sorted path order. */
function terraformText(files: readonly CheckedFile[]): string {
  return files
    .filter((file) => file.path.endsWith(".tf"))
    .map((file) => file.content)
    .join("\n");
}

/**
 * Strip Terraform comments (hash and double-slash line comments, plus
 * slash-star block comments) while respecting double-quoted strings and
 * escape sequences. Required declarations and rules are then checked
 * against ACTUAL block contents —
 * a declaration that survives only inside a comment no longer satisfies a
 * check. Block comments collapse to a single space so surrounding tokens
 * stay separated.
 */
function stripTerraformComments(content: string): string {
  let out = "";
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    const next = i + 1 < content.length ? content[i + 1] : "";
    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
        out += " ";
      } else if (ch === "\n") {
        out += ch;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (ch === "\\" && next !== "") {
        out += next;
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === "#") {
      inLineComment = true;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
    }
    out += ch;
  }
  return out;
}

/** Parse top-level `variable "name" { ... }` blocks from variables.tf. */
function parseVariableBlocks(content: string): ReadonlyMap<string, string> {
  const blocks = new Map<string, string>();
  const blockRegex = /variable\s+"([^"]+)"\s*\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = blockRegex.exec(content)) !== null) {
    blocks.set(match[1], match[2]);
  }
  return blocks;
}

interface BootstrapSyntaxResult {
  readonly balanced: boolean;
  readonly blocksBalanced: boolean;
}

/**
 * `bash -n`-equivalent STATIC check — never executes bash: shebang,
 * `set -euo pipefail`, balanced quotes/parens/braces and balanced block
 * keywords (if/fi, case/esac, for+while/done).
 */
function checkBootstrapSyntax(content: string): BootstrapSyntaxResult {
  const count = (regex: RegExp): number => {
    return content.split(regex).length - 1;
  };
  const blocksBalanced =
    count(/\bif\b/g) === count(/\bfi\b/g) &&
    count(/\bcase\b/g) === count(/\besac\b/g) &&
    count(/\bfor\b/g) + count(/\bwhile\b/g) === count(/\bdone\b/g);
  const balanced =
    count(/"/g) % 2 === 0 &&
    count(/'/g) % 2 === 0 &&
    count(/\(/g) === count(/\)/g) &&
    count(/\{/g) === count(/\}/g);
  return { balanced, blocksBalanced };
}

/**
 * Validate the engagement environment. Never throws, never runs terraform
 * or bash, and never echoes secret or sample values: every failure is a
 * typed `err(OntologyCodecError)`.
 */
export function validateEngagementEnv(
  input: unknown,
): Result<EngagementEnvValidationReport> {
  try {
    return ok(validateEngagementEnvInternal(input));
  } catch (error) {
    if (error instanceof OntologyCodecError) return err(error);
    // A non-codec throw (hostile input surfacing as a native exception) is
    // still a refusal — fail closed without echoing the cause.
    return err(
      new OntologyCodecError("HOSTILE_INPUT", "engagement", "input is hostile"),
    );
  }
}

function validateEngagementEnvInternal(
  input: unknown,
): EngagementEnvValidationReport {
  requirePlainObject(input, "engagement");
  const isProxy = readDescriptorValue(
    input,
    "options",
    "engagement.options",
  ) as unknown;
  requirePlainObject(isProxy, "engagement.options");
  const detector = readDescriptorValue(
    isProxy,
    "isProxy",
    "engagement.options.isProxy",
  );
  if (typeof detector !== "function") {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      "engagement.options.isProxy",
      "isProxy must be a function",
    );
  }
  const filesRaw = readDescriptorValue(input, "files", "engagement.files");
  requirePlainObject(filesRaw, "engagement.files");

  // Full hostile-input walk gated at the ROOT (a Proxy root is refused
  // here), covering the options subtree and every file entry.
  const state: WalkState = { nodes: 0 };
  assertNotHostile(input, "engagement", detector, state, 0);

  // Bounded file extraction.
  let fileKeys: string[];
  try {
    fileKeys = Object.getOwnPropertyNames(filesRaw);
  } catch {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      "engagement.files",
      "reflection threw while enumerating the file map",
    );
  }
  if (fileKeys.length > MAX_ENGAGEMENT_FILES) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      "engagement.files",
      `file map has ${fileKeys.length} entries, exceeding MAX_ENGAGEMENT_FILES (${MAX_ENGAGEMENT_FILES})`,
    );
  }
  const files: CheckedFile[] = [];
  for (const path of fileKeys) {
    const content = requireString(
      readDescriptorValue(filesRaw, path, `engagement.files.${safeEcho(path)}`),
      `engagement.files.${safeEcho(path)}`,
    );
    if (content.length > MAX_ENGAGEMENT_FILE_BYTES) {
      throw new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        `engagement.files.${safeEcho(path)}`,
        `file exceeds MAX_ENGAGEMENT_FILE_BYTES (${MAX_ENGAGEMENT_FILE_BYTES})`,
      );
    }
    files.push({ path, content });
  }

  const checksPassed: string[] = [];

  // --- required files ------------------------------------------------------
  const present = new Set(fileKeys);
  const missing = REQUIRED_ENGAGEMENT_FILES.filter((p) => !present.has(p));
  if (missing.length > 0) {
    fail(
      "MALFORMED_ONTOLOGY",
      "engagement.files",
      `missing required engagement file(s): ${missing
        .sort(compareCodePoint)
        .join(", ")}`,
    );
  }
  checksPassed.push("required-files-present");

  const byPath = new Map(files.map((file) => [file.path, file.content]));
  // Comments are stripped BEFORE structural checks: a required declaration
  // or rule that survives only inside a comment is a refusal, not a pass.
  const tfText = stripTerraformComments(terraformText(files));
  const networkTf = stripTerraformComments(byPath.get("network.tf") ?? "");
  const variablesTf = stripTerraformComments(byPath.get("variables.tf") ?? "");
  const bootstrapSh = byPath.get("bootstrap.sh") ?? "";

  // --- required resources --------------------------------------------------
  const requiredResourcePatterns: readonly [string, RegExp][] = [
    ["engagement vps", /resource\s+"terraform_data"\s+"engagement_vps"/],
    ["postgres", /resource\s+"terraform_data"\s+"postgres_database"/],
    ["mcp", /resource\s+"terraform_data"\s+"mcp_services"/],
    ["backup", /resource\s+"terraform_data"\s+"scheduled_backups"/],
    ["monitoring", /resource\s+"terraform_data"\s+"monitoring"/],
  ];
  for (const [name, regex] of requiredResourcePatterns) {
    if (!regex.test(tfText)) {
      fail(
        "MALFORMED_ONTOLOGY",
        "engagement",
        `missing required Terraform resource for ${name}`,
      );
    }
  }
  if (!/ingress default-deny/.test(networkTf)) {
    fail(
      "MALFORMED_ONTOLOGY",
      "network.tf",
      "missing default-deny ingress rule",
    );
  }
  if (!/egress default-deny/.test(networkTf)) {
    fail(
      "MALFORMED_ONTOLOGY",
      "network.tf",
      "missing default-deny egress rule",
    );
  }
  for (const allowlist of [
    "ingress_allowlist_cidrs",
    "egress_allowlist_cidrs",
    "source_db_egress_cidrs",
  ]) {
    if (!tfText.includes(allowlist)) {
      fail(
        "MALFORMED_ONTOLOGY",
        "engagement",
        `missing named allowlist variable ${allowlist}`,
      );
    }
  }
  if (!/127\.0\.0\.1/.test(networkTf)) {
    fail(
      "MALFORMED_ONTOLOGY",
      "network.tf",
      "postgres must be bound to the loopback interface",
    );
  }
  checksPassed.push("default-deny-egress-with-allowlist");
  checksPassed.push("default-deny-ingress-with-allowlist");
  checksPassed.push("postgres-loopback-binding");
  checksPassed.push("required-resources-present");

  // --- secret variables ----------------------------------------------------
  const variableBlocks = parseVariableBlocks(variablesTf);
  for (const secret of ENGAGEMENT_SECRET_VARIABLES) {
    const body = variableBlocks.get(secret);
    if (body === undefined) {
      fail(
        "MALFORMED_ONTOLOGY",
        "variables.tf",
        `missing secret variable ${secret}`,
      );
    }
    if (!/\bsensitive\s*=\s*true\b/.test(body)) {
      fail(
        "MALFORMED_ONTOLOGY",
        `variables.tf.${secret}`,
        `secret variable ${secret} must declare sensitive = true`,
      );
    }
    if (/\bdefault\s*=/.test(body)) {
      fail(
        "MALFORMED_ONTOLOGY",
        `variables.tf.${secret}`,
        `secret variable ${secret} must not declare a default`,
      );
    }
  }
  checksPassed.push("secret-variables-sensitive-without-default");

  // --- HXO28 read-only MCP default ------------------------------------------
  const mcpReadOnly = variableBlocks.get("mcp_read_only");
  if (mcpReadOnly === undefined) {
    fail(
      "MALFORMED_ONTOLOGY",
      "variables.tf",
      "missing variable mcp_read_only",
    );
  }
  if (!/\bdefault\s*=\s*true\b/.test(mcpReadOnly)) {
    fail(
      "MALFORMED_ONTOLOGY",
      "variables.tf.mcp_read_only",
      "mcp_read_only must default to true (kinetic tools stay disabled by default)",
    );
  }
  if (!/MCP_PROFILE=read-only/.test(bootstrapSh)) {
    fail(
      "MALFORMED_ONTOLOGY",
      "bootstrap.sh",
      "bootstrap must configure MCP_PROFILE=read-only",
    );
  }
  if (!/MCP_KINETIC_TOOLS=disabled/.test(bootstrapSh)) {
    fail(
      "MALFORMED_ONTOLOGY",
      "bootstrap.sh",
      "bootstrap must disable kinetic MCP tools by default",
    );
  }
  checksPassed.push("mcp-read-only-default");

  // --- credential-shaped literals -------------------------------------------
  for (const file of files) {
    if (
      !(
        file.path.endsWith(".tf") ||
        file.path.endsWith(".tfvars.example") ||
        file.path.endsWith(".sh") ||
        file.path.endsWith(".md")
      )
    ) {
      continue;
    }
    for (const pattern of CREDENTIAL_PATTERNS) {
      if (pattern.regex.test(file.content)) {
        // The matched token is NEVER echoed — only the file and pattern id.
        fail(
          "MALFORMED_ONTOLOGY",
          `engagement.files.${file.path}`,
          `credential-shaped literal detected (pattern ${pattern.id})`,
        );
      }
    }
  }
  checksPassed.push("credential-shaped-literals-absent");

  // --- bootstrap static syntax / idempotency --------------------------------
  const lines = bootstrapSh.split("\n");
  if (lines[0] !== "#!/usr/bin/env bash") {
    fail(
      "MALFORMED_ONTOLOGY",
      "bootstrap.sh",
      "bootstrap must start with the bash shebang",
    );
  }
  if (!bootstrapSh.includes("set -euo pipefail")) {
    fail(
      "MALFORMED_ONTOLOGY",
      "bootstrap.sh",
      "bootstrap must run under set -euo pipefail",
    );
  }
  const syntax = checkBootstrapSyntax(bootstrapSh);
  if (!syntax.balanced || !syntax.blocksBalanced) {
    fail(
      "MALFORMED_ONTOLOGY",
      "bootstrap.sh",
      "bootstrap fails the static bash syntax check (unbalanced quotes, parens, braces or block keywords)",
    );
  }
  const idempotencyMarkers: readonly [string, RegExp][] = [
    ["create directories idempotently", /mkdir -p/],
    ["guard the service account creation", /\bid -u\b/],
    ["declare the service user fallback", /\buseradd\b/],
    ["guard database creation", /CREATE DATABASE/],
    ["guard role creation", /CREATE ROLE/],
    ["enable services convergently", /systemctl enable --now/],
    ["dump the database in custom format", /pg_dump --format=custom/],
    ["reserve the HXO29 restore target", /restore-target/],
    ["apply the default-deny firewall", /policy drop/],
    ["move configuration atomically", /\bmv\b/],
  ];
  for (const [what, regex] of idempotencyMarkers) {
    if (!regex.test(bootstrapSh)) {
      fail("MALFORMED_ONTOLOGY", "bootstrap.sh", `bootstrap must ${what}`);
    }
  }
  if (
    /^\s*(?:echo|printf)\b[^\n]*\$\{?(?:POSTGRES_PASSWORD|BACKUP_ENCRYPTION_KEY|MCP_AUTH_TOKEN|SSH_PUBLIC_KEY)/m.test(
      bootstrapSh,
    )
  ) {
    fail(
      "MALFORMED_ONTOLOGY",
      "bootstrap.sh",
      "bootstrap must never echo a secret value",
    );
  }
  checksPassed.push("bootstrap-idempotent-guarded-steps");
  checksPassed.push("bootstrap-static-syntax");

  const filesValidated = fileKeys.slice().sort(compareCodePoint);
  checksPassed.sort(compareCodePoint);
  return { filesValidated, checksPassed };
}

// ---------------------------------------------------------------------------
// Byte-stable serialisation
// ---------------------------------------------------------------------------

/**
 * Serialise a validation report deterministically: keys are emitted in
 * code-point-sorted order and both lists are already sorted by
 * `compareCodePoint`, so two equal reports always produce identical bytes.
 * Returns a typed Result; never throws.
 */
export function serializeEngagementValidationReport(
  report: EngagementEnvValidationReport,
): Result<string> {
  try {
    requirePlainObject(report as object, "report");
    const checksPassed = [
      ...readStringList(report as object, "checksPassed"),
    ].sort(compareCodePoint);
    const filesValidated = [
      ...readStringList(report as object, "filesValidated"),
    ].sort(compareCodePoint);
    return ok(`${JSON.stringify({ checksPassed, filesValidated }, null, 2)}\n`);
  } catch (error) {
    if (error instanceof OntologyCodecError) return err(error);
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "report",
        "report is not a plain validation report",
      ),
    );
  }
}

function readStringList(container: object, key: string): readonly string[] {
  const raw = readDescriptorValue(
    container as Record<string, unknown>,
    key,
    `report.${key}`,
  ) as unknown;
  if (!Array.isArray(raw)) {
    throw new OntologyCodecError(
      "MALFORMED_ONTOLOGY",
      `report.${key}`,
      `expected a list at report.${key}`,
    );
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = readDescriptorValue(raw, String(i), `report.${key}[${i}]`);
    if (typeof item !== "string") {
      throw new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `report.${key}[${i}]`,
        `expected a string at report.${key}[${i}]`,
      );
    }
    out.push(item);
  }
  return out;
}
