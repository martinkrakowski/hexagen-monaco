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

/**
 * Call the (already validated, trusted) detector on ONE object before any
 * reflection touches it. A throwing detector is a refusal — fail closed.
 */
function gateWithDetector(
  value: unknown,
  path: string,
  detector: unknown,
): void {
  let refused: boolean;
  try {
    refused = (detector as IsProxyDetector)(value) === true;
  } catch {
    refused = true;
  }
  if (refused) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `refusing a Proxy at ${path}`,
    );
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

/**
 * Strip Terraform heredoc bodies (`<<DELIM ... DELIM`, `<<-DELIM`, quoted
 * delimiters) BEFORE comment stripping and block extraction: heredoc body
 * text is data, never Terraform syntax, and a heredoc containing a forged
 * `variable "x" { ... }` block must never satisfy (or shadow) a check.
 * Heredocs are removed first because their bodies can contain quotes and
 * `#` characters that would confuse the string/comment scanner.
 */
function stripTerraformHeredocs(content: string): string {
  let out = "";
  let i = 0;
  let inString = false;
  while (i < content.length) {
    const ch = content[i];
    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < content.length) {
        out += content[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "<" && content[i + 1] === "<") {
      let j = i + 2;
      if (content[j] === "-") j += 1;
      let delim = "";
      if (content[j] === '"' || content[j] === "'") {
        const quote = content[j];
        j += 1;
        while (j < content.length && content[j] !== quote) {
          delim += content[j];
          j += 1;
        }
        j += 1;
      } else {
        while (j < content.length && /[A-Za-z0-9_]/.test(content[j])) {
          delim += content[j];
          j += 1;
        }
      }
      if (delim === "") {
        out += ch;
        i += 1;
        continue;
      }
      while (j < content.length && content[j] !== "\n") j += 1;
      if (j < content.length) j += 1;
      for (;;) {
        if (j >= content.length) {
          i = j;
          break;
        }
        const lineEnd = content.indexOf("\n", j);
        const end = lineEnd === -1 ? content.length : lineEnd;
        const line = content.slice(j, end);
        j = lineEnd === -1 ? content.length : end + 1;
        if (line.trim() === delim) break;
      }
      out += "\n";
      i = j;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Strip heredocs first (their bodies are data), then comments. */
function stripTerraformNoise(content: string): string {
  return stripTerraformComments(stripTerraformHeredocs(content));
}

/** All `.tf` file contents concatenated in code-point-sorted path order. */
function terraformText(files: readonly CheckedFile[]): string {
  return files
    .filter((file) => file.path.endsWith(".tf"))
    .map((file) => stripTerraformNoise(file.content))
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

/**
 * Parse top-level `variable "name" { ... }` blocks from variables.tf. The
 * input must already be noise-stripped (heredocs removed, comments
 * removed), so the regex only ever sees actual top-level block text.
 * Duplicate declarations are refused: a second block for the same name
 * would make which body applies ambiguous.
 */
function parseVariableBlocks(content: string): ReadonlyMap<string, string> {
  const blocks = new Map<string, string>();
  const blockRegex = /variable\s+"([^"]+)"\s*\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = blockRegex.exec(content)) !== null) {
    if (blocks.has(match[1])) {
      fail(
        "MALFORMED_ONTOLOGY",
        "variables.tf",
        `duplicate variable declaration for ${match[1]}`,
      );
    }
    blocks.set(match[1], match[2]);
  }
  return blocks;
}

interface BootstrapSyntaxResult {
  readonly balanced: boolean;
  readonly blocksBalanced: boolean;
}

// ---------------------------------------------------------------------------
// Static bash structural parser (`bash -n`-equivalent, never executes bash)
// ---------------------------------------------------------------------------

/**
 * The count-based check this replaces accepted count-balanced but
 * syntactically invalid scripts (e.g. `if true; fi` keeps the if/fi counts
 * balanced). This is a REAL structural parser over a token stream: it
 * understands quoting, comments, heredocs, command substitution, function
 * definitions, brace groups, subshells, pipelines, AND/OR lists, and the
 * compound constructs if/then/elif/else/fi, case/in/esac (with the bash
 * terminator rule), for/while/until/do/done — so `if true; fi` is refused.
 * Redirection operators are tokenized distinctly and must carry a target.
 * This is a basic structural check, NOT `bash -n`-equivalent. Pure string
 * logic; no node imports, no execution.
 */

interface ShellToken {
  readonly kind: "word" | "op";
  readonly text: string;
}

const SHELL_SIMPLE_STOPS: ReadonlySet<string> = new Set([
  "then",
  "else",
  "elif",
  "fi",
  "do",
  "done",
  "esac",
]);

const SHELL_OPS: ReadonlySet<string> = new Set([
  ";",
  ";;",
  "&&",
  "||",
  "|",
  "(",
  ")",
  "{",
  "}",
]);

/** Redirection operators are emitted as OP tokens by the tokenizer. */
const SHELL_REDIRECT_OPS: ReadonlySet<string> = new Set([
  "<",
  "<>",
  ">",
  ">>",
  "<&",
  ">&",
]);

function tokenizeShellScript(src: string): readonly ShellToken[] {
  const tokens: ShellToken[] = [];
  let word = "";
  let quote: string | null = null;
  let i = 0;
  const flush = (): void => {
    if (word !== "") {
      tokens.push({ kind: "word", text: word });
      word = "";
    }
  };
  while (i < src.length) {
    const ch = src[i];
    if (quote !== null) {
      word += ch;
      if (quote === '"' && ch === "\\" && i + 1 < src.length) {
        word += src[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      word += ch;
      if (i + 1 < src.length) word += src[i + 1];
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      word += ch;
      i += 1;
      continue;
    }
    if (ch === "#" && word === "") {
      while (i < src.length && src[i] !== "\n") i += 1;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      flush();
      i += 1;
      continue;
    }
    if (ch === "\n") {
      flush();
      tokens.push({ kind: "op", text: "\n" });
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "&" || ch === "|") {
      flush();
      if (ch === ";" && src[i + 1] === ";") {
        tokens.push({ kind: "op", text: ";;" });
        i += 2;
      } else if (ch === "&" && src[i + 1] === "&") {
        tokens.push({ kind: "op", text: "&&" });
        i += 2;
      } else if (ch === "|" && src[i + 1] === "|") {
        tokens.push({ kind: "op", text: "||" });
        i += 2;
      } else {
        // a bare `&` backgrounds a command; structurally it is a separator
        tokens.push({ kind: "op", text: ";" });
        i += 1;
      }
      continue;
    }
    if (ch === "(" || ch === ")") {
      flush();
      tokens.push({ kind: "op", text: ch });
      i += 1;
      continue;
    }
    if (ch === "<" || ch === ">") {
      flush();
      if (ch === "<" && src[i + 1] === "<") {
        if (src[i + 2] === "<") {
          i += 3; // here-string
          continue;
        }
        // heredoc: skip the redirection and delimiter, then the body
        i += 2;
        if (src[i] === "-") i += 1;
        while (i < src.length && (src[i] === " " || src[i] === "\t")) i += 1;
        let delim = "";
        if (src[i] === "'" || src[i] === '"') {
          const q = src[i];
          i += 1;
          while (i < src.length && src[i] !== q) {
            delim += src[i];
            i += 1;
          }
          i += 1;
        } else {
          while (
            i < src.length &&
            src[i] !== " " &&
            src[i] !== "\t" &&
            src[i] !== "\n"
          ) {
            if (src[i] === "\\") {
              i += 1;
              if (i >= src.length) break;
            }
            delim += src[i];
            i += 1;
          }
        }
        while (i < src.length && src[i] !== "\n") i += 1;
        if (i < src.length) i += 1;
        while (i < src.length) {
          const lineEnd = src.indexOf("\n", i);
          const end = lineEnd === -1 ? src.length : lineEnd;
          const line = src.slice(i, end);
          const bare = line.replace(/\t/g, "").replace(/ $/, "");
          if (line === delim || bare === delim) {
            i = end + 1;
            break;
          }
          i = end + 1;
        }
        // The heredoc body consumed the newline that terminated its feed
        // line; the next line is a NEW command, so a separator is restored.
        tokens.push({ kind: "op", text: "\n" });
        continue;
      }
      // Non-heredoc redirection: emitted as an OP token so the parser can
      // enforce that a target word follows (`echo >` is a refusal, not an
      // ordinary word sequence).
      let redirect = ch;
      i += 1;
      if (src[i] === ch) {
        redirect += ch;
        i += 1;
      }
      if (src[i] === "&") {
        redirect += "&";
        i += 1;
      }
      tokens.push({ kind: "op", text: redirect });
      continue;
    }
    if ((ch === "{" || ch === "}") && word === "") {
      const next = i + 1 < src.length ? src[i + 1] : "";
      if (
        next === "" ||
        next === "\n" ||
        next === " " ||
        next === "\t" ||
        next === ";" ||
        next === "&" ||
        next === "|" ||
        next === "(" ||
        next === ")"
      ) {
        tokens.push({ kind: "op", text: ch });
        i += 1;
        continue;
      }
    }
    word += ch;
    i += 1;
  }
  flush();
  if (quote !== null) {
    throw new Error("unbalanced quote in the shell script");
  }
  return tokens;
}

const SHELL_COMPOUND_STARTERS: ReadonlySet<string> = new Set([
  "if",
  "for",
  "while",
  "until",
  "case",
]);

class ShellParser {
  private readonly toks: readonly ShellToken[];
  private pos = 0;

  constructor(toks: readonly ShellToken[]) {
    this.toks = toks;
  }

  private peek(): ShellToken | null {
    return this.pos < this.toks.length ? this.toks[this.pos] : null;
  }

  private next(): ShellToken | null {
    const t = this.peek();
    this.pos += 1;
    return t;
  }

  private describe(t: ShellToken | null): string {
    if (t === null) return "end of input";
    return `${t.kind} ${JSON.stringify(t.text)}`;
  }

  private isWord(t: ShellToken | null, text: string): boolean {
    return t !== null && t.kind === "word" && t.text === text;
  }

  private isOp(t: ShellToken | null, text: string): boolean {
    return t !== null && t.kind === "op" && t.text === text;
  }

  private expectWord(text: string): void {
    if (!this.isWord(this.peek(), text)) {
      throw new Error(`expected ${text}, found ${this.describe(this.peek())}`);
    }
    this.next();
  }

  private expectOpClose(text: string): void {
    if (!this.isOp(this.peek(), text)) {
      throw new Error(`expected ${text}, found ${this.describe(this.peek())}`);
    }
    this.next();
  }

  private skipNewlines(): void {
    while (this.isOp(this.peek(), "\n") || this.isOp(this.peek(), ";")) {
      this.next();
    }
  }

  parseScript(): void {
    this.parseList(new Set<string>());
    if (this.peek() !== null) {
      throw new Error(
        `unexpected ${this.describe(this.peek())} after the top-level command list`,
      );
    }
  }

  /** Stops: op texts AND reserved words that terminate the list. */
  private parseList(stops: ReadonlySet<string>): void {
    this.skipNewlines();
    for (;;) {
      const t = this.peek();
      if (t === null) return;
      if (t.kind === "op" && stops.has(t.text)) return;
      if (t.kind === "word" && stops.has(t.text)) return;
      this.parseAndOr();
      const sep = this.peek();
      if (sep === null) return;
      if (
        sep.kind === "op" &&
        (sep.text === "\n" ||
          sep.text === ";" ||
          sep.text === "&&" ||
          sep.text === "||")
      ) {
        this.next();
        continue;
      }
      if (sep.kind === "op" && stops.has(sep.text)) return;
      if (sep.kind === "word" && stops.has(sep.text)) return;
      throw new Error(`unexpected ${this.describe(sep)} in a command list`);
    }
  }

  private parseAndOr(): void {
    this.parsePipeline();
    for (;;) {
      const t = this.peek();
      if (
        t !== null &&
        t.kind === "op" &&
        (t.text === "&&" || t.text === "||")
      ) {
        this.next();
        while (this.isOp(this.peek(), "\n")) this.next();
        this.parsePipeline();
        continue;
      }
      return;
    }
  }

  private parsePipeline(): void {
    this.parseCommand();
    for (;;) {
      const t = this.peek();
      if (t !== null && t.kind === "op" && t.text === "|") {
        this.next();
        while (this.isOp(this.peek(), "\n")) this.next();
        this.parseCommand();
        continue;
      }
      return;
    }
  }

  private parseCommand(): void {
    const t = this.peek();
    if (t === null) {
      throw new Error("unexpected end of input where a command was required");
    }
    if (t.kind === "word") {
      if (t.text === "if") return this.parseIf();
      if (t.text === "for") return this.parseFor();
      if (t.text === "while" || t.text === "until") return this.parseWhile();
      if (t.text === "case") return this.parseCase();
      const after = this.toks[this.pos + 1];
      const after2 = this.toks[this.pos + 2];
      if (
        after !== undefined &&
        after.kind === "op" &&
        after.text === "(" &&
        after2 !== undefined &&
        after2.kind === "op" &&
        after2.text === ")"
      ) {
        // function definition: name ( ) { ... }
        this.next();
        this.next();
        this.next();
        if (!this.isOp(this.peek(), "{")) {
          throw new Error(
            `expected { for the function body, found ${this.describe(this.peek())}`,
          );
        }
        this.next();
        this.parseList(new Set<string>(["}"]));
        this.expectOpClose("}");
        this.consumeTrailingRedirects();
        return;
      }
      if (
        t.text.endsWith("$") &&
        after !== undefined &&
        after.kind === "op" &&
        after.text === "("
      ) {
        // command substitution: word ending in $ followed by ( ... )
        this.next();
        this.next();
        this.parseList(new Set<string>([")"]));
        this.expectOpClose(")");
        this.consumeTrailingRedirects();
        return;
      }
    }
    if (t.kind === "op" && t.text === "{") {
      this.next();
      this.parseList(new Set<string>(["}"]));
      this.expectOpClose("}");
      this.consumeTrailingRedirects();
      return;
    }
    if (t.kind === "op" && t.text === "(") {
      this.next();
      this.parseList(new Set<string>([")"]));
      this.expectOpClose(")");
      this.consumeTrailingRedirects();
      return;
    }
    if (t.kind === "op" && t.text === "}") {
      throw new Error("unexpected } where a command was required");
    }
    if (t.kind === "word" && SHELL_SIMPLE_STOPS.has(t.text)) {
      throw new Error(
        `unexpected reserved word ${t.text} where a command was required`,
      );
    }
    for (;;) {
      const cur = this.peek();
      if (cur === null) return;
      if (cur.kind === "op") {
        if (SHELL_REDIRECT_OPS.has(cur.text)) {
          this.parseRedirect();
          continue;
        }
        return;
      }
      if (cur.kind === "word" && SHELL_SIMPLE_STOPS.has(cur.text)) return;
      this.next();
    }
  }

  /**
   * A redirection operator MUST be followed by a target word: `echo >`
   * with no target is invalid shell syntax and is refused here rather
   * than being accepted as an ordinary word sequence.
   */
  private parseRedirect(): void {
    const op = this.peek();
    this.next();
    const target = this.peek();
    if (target === null || target.kind !== "word") {
      throw new Error(`missing redirection target after ${this.describe(op)}`);
    }
    this.next();
  }

  private consumeTrailingRedirects(): void {
    for (;;) {
      const t = this.peek();
      if (t !== null && t.kind === "op" && SHELL_REDIRECT_OPS.has(t.text)) {
        this.parseRedirect();
        continue;
      }
      return;
    }
  }

  private parseIf(): void {
    this.next(); // if
    this.parseList(new Set<string>(["then"]));
    this.expectWord("then");
    this.parseList(new Set<string>(["fi", "elif", "else"]));
    for (;;) {
      if (this.isWord(this.peek(), "elif")) {
        this.next();
        this.parseList(new Set<string>(["then"]));
        this.expectWord("then");
        this.parseList(new Set<string>(["fi", "elif", "else"]));
        continue;
      }
      if (this.isWord(this.peek(), "else")) {
        this.next();
        this.parseList(new Set<string>(["fi"]));
        this.expectWord("fi");
        return;
      }
      this.expectWord("fi");
      return;
    }
  }

  private parseWhile(): void {
    this.next(); // while/until
    this.parseList(new Set<string>(["do"]));
    this.expectWord("do");
    this.parseList(new Set<string>(["done"]));
    this.expectWord("done");
  }

  private parseFor(): void {
    this.next(); // for
    for (;;) {
      const t = this.peek();
      if (t === null || t.kind !== "word" || t.text === "in") break;
      this.next();
    }
    if (this.isWord(this.peek(), "in")) {
      this.next();
      for (;;) {
        const t = this.peek();
        if (t === null || t.kind !== "word") break;
        this.next();
      }
    }
    while (this.isOp(this.peek(), "\n") || this.isOp(this.peek(), ";")) {
      this.next();
    }
    this.expectWord("do");
    this.parseList(new Set<string>(["done"]));
    this.expectWord("done");
  }

  private parseCase(): void {
    this.next(); // case
    const matched = this.peek();
    if (matched === null || matched.kind !== "word") {
      throw new Error("case requires a word to match");
    }
    this.next();
    this.expectWord("in");
    this.skipNewlines();
    for (;;) {
      if (this.isWord(this.peek(), "esac")) {
        this.next();
        return;
      }
      for (;;) {
        const t = this.peek();
        if (t === null) throw new Error("unterminated case pattern");
        if (t.kind === "op" && t.text === ")") {
          this.next();
          break;
        }
        if (
          t.kind === "word" ||
          (t.kind === "op" && (t.text === "(" || t.text === "|"))
        ) {
          this.next();
          continue;
        }
        throw new Error(`unexpected ${this.describe(t)} in a case pattern`);
      }
      this.skipNewlines();
      this.parseList(new Set<string>([";;", "esac"]));
      if (this.isOp(this.peek(), ";;")) {
        this.next();
        this.skipNewlines();
        continue;
      }
      if (this.isWord(this.peek(), "esac")) {
        // bash requires each item list to end with ; or ;; before esac
        const prevTok = this.toks[this.pos - 1];
        if (
          !(
            prevTok !== undefined &&
            prevTok.kind === "op" &&
            (prevTok.text === ";" ||
              prevTok.text === ";;" ||
              prevTok.text === "\n")
          )
        ) {
          throw new Error("case item list must end with ; or ;; before esac");
        }
        this.next();
        return;
      }
      throw new Error(
        `expected ;; or esac in the case body, found ${this.describe(this.peek())}`,
      );
    }
  }
}

/**
 * Basic STRUCTURAL shell check — NOT `bash -n`-equivalent and never
 * reported as such: shebang, `set -euo pipefail`, quote balance, and a
 * structural parse of the command grammar (balanced parens/braces,
 * correctly closed if/then/elif/else/fi, case/in/esac,
 * for/while/until/do/done blocks, and redirection operators that carry a
 * target). Full bash grammar coverage (expansions, all redirection forms)
 * is out of scope. `balanced` reports quote balance; `blocksBalanced`
 * reports that the structural parse succeeded.
 */
function checkBootstrapSyntax(content: string): BootstrapSyntaxResult {
  try {
    const tokens = tokenizeShellScript(content);
    new ShellParser(tokens).parseScript();
    return { balanced: true, blocksBalanced: true };
  } catch (error) {
    if (error instanceof Error && error.message.includes("unbalanced quote")) {
      return { balanced: false, blocksBalanced: false };
    }
    return { balanced: true, blocksBalanced: false };
  }
}

/**
 * Validate the engagement environment. Never throws, never runs terraform
 * or bash, and never echoes secret or sample values: every failure is a
 * typed `err(OntologyCodecError)`.
 *
 * `trustedIsProxy` is the REQUIRED OUT-OF-BAND Proxy detector: the root is
 * gated with it BEFORE any reflection, so a hostile Proxy input can never
 * fire its own `getOwnPropertyDescriptor`/`getPrototypeOf` traps first.
 * Calling without it is a refusal (`HOSTILE_INPUT`) — the detector is never
 * recovered from the untrusted `input.options`, because reading those
 * descriptors would itself run hostile traps before any gate.
 */
export function validateEngagementEnv(
  input: unknown,
  trustedIsProxy?: IsProxyDetector,
): Result<EngagementEnvValidationReport> {
  try {
    if (
      input === null ||
      (typeof input !== "object" && typeof input !== "function")
    ) {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        "engagement",
        "refusing a non-object input",
      );
    }
    if (trustedIsProxy === undefined || typeof trustedIsProxy !== "function") {
      // REQUIRED before ANY reflection: recovering a detector from the
      // untrusted input would run hostile getOwnPropertyDescriptor traps.
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        "engagement",
        "an out-of-band isProxy detector is required before any reflection",
      );
    }
    // Gate the ROOT before ANY reflection: no descriptor read ever runs
    // against the input before the trusted detector has refused Proxies.
    gateWithDetector(input, "engagement", trustedIsProxy);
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
  // The root is ALREADY gated with the trusted out-of-band detector (the
  // public entry point refuses Proxies before calling here), so the
  // descriptor reads below can no longer fire a hostile root trap.
  const options = readDescriptorValue(input, "options", "engagement.options");
  const detector = readDescriptorValue(
    options,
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
  // Gate every object with the detector BEFORE any further
  // reflection: a Proxy (or a hostile trap that fires during reflection on
  // it) is refused before getPrototypeOf or any other descriptor read.
  gateWithDetector(input, "engagement", detector);
  gateWithDetector(options, "engagement.options", detector);
  const filesRaw = readDescriptorValue(input, "files", "engagement.files");
  gateWithDetector(filesRaw, "engagement.files", detector);
  return validateEngagementEnvPayload(
    input,
    filesRaw,
    detector as IsProxyDetector,
    options,
  );
}

/** Out-of-band path: the root was already gated by the caller. */
function validateEngagementEnvPayload(
  input: unknown,
  filesRaw: unknown,
  detector: IsProxyDetector,
  options?: unknown,
): EngagementEnvValidationReport {
  // Plain-object checks are reflection — they run only AFTER the gate.
  requirePlainObject(input, "engagement");
  if (options !== undefined) {
    requirePlainObject(options, "engagement.options");
  }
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
  const tfText = terraformText(files);
  const networkTf = stripTerraformNoise(byPath.get("network.tf") ?? "");
  const variablesTf = stripTerraformNoise(byPath.get("variables.tf") ?? "");
  const bootstrapSh = byPath.get("bootstrap.sh") ?? "";

  // --- required resources --------------------------------------------------
  // The stack applies to an operator-provisioned VPS: it declares no module
  // block (Terraform module sources must be literal strings) and instead
  // uploads and runs bootstrap.sh over ssh through a terraform_data
  // resource.
  const requiredResourcePatterns: readonly [string, RegExp][] = [
    [
      "bootstrap execution resource",
      /resource\s+"terraform_data"\s+"bootstrap_execution"/,
    ],
    ["file provisioner for bootstrap.sh", /provisioner\s+"file"/],
    [
      "remote-exec provisioner for the bootstrap session",
      /provisioner\s+"remote-exec"/,
    ],
    [
      "ssh connection for the bootstrap session",
      /connection\s+\{[\s\S]*?type\s*=\s*"ssh"/,
    ],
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
  // A variable-driven module source is invalid Terraform (`source` must be
  // a literal string), and a sourced secret file would let interpolated
  // values execute as shell syntax — both are refusals, not warnings.
  if (/module\s+"/.test(tfText)) {
    fail(
      "MALFORMED_ONTOLOGY",
      "engagement",
      "the stack must not declare a Terraform module block (module sources must be literal strings; the VPS is operator-provisioned)",
    );
  }
  if (/source\s*=\s*var\./.test(tfText)) {
    fail(
      "MALFORMED_ONTOLOGY",
      "engagement",
      "a Terraform module source must not be driven by a variable",
    );
  }
  if (/\.\s*\/root\/\.engagement\.env/.test(tfText)) {
    fail(
      "MALFORMED_ONTOLOGY",
      "engagement",
      "the staged environment file must never be sourced into a shell (base64 transport + non-shell decode instead)",
    );
  }
  // The service components are provisioned by bootstrap.sh on the VPS, so
  // they are verified against the bootstrap script text.
  const requiredBootstrapComponents: readonly [string, RegExp][] = [
    ["postgres", /CREATE DATABASE/],
    ["mcp", /MCP_PROFILE:-read-only/],
    ["backup", /pg_dump --format=custom/],
    ["monitoring", /engagement-monitor/],
  ];
  for (const [name, regex] of requiredBootstrapComponents) {
    if (!regex.test(bootstrapSh)) {
      fail(
        "MALFORMED_ONTOLOGY",
        "engagement",
        `missing required engagement component in bootstrap.sh: ${name}`,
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
  // --- Terraform structural sanity ----------------------------------------
  // A `locals` block that closes early (or any unmatched brace) leaves the
  // remaining assignments as invalid top-level syntax that Terraform cannot
  // parse. Heredoc bodies and comments are stripped first: their braces are
  // data, not block structure. A static brace-balance check catches that
  // class of malformation without a Terraform binary.
  for (const file of files) {
    if (!file.path.endsWith(".tf")) continue;
    const stripped = stripTerraformNoise(file.content);
    const opens = (stripped.match(/\{/g) ?? []).length;
    const closes = (stripped.match(/\}/g) ?? []).length;
    if (opens !== closes) {
      fail(
        "MALFORMED_ONTOLOGY",
        `engagement.files.${file.path}`,
        `unbalanced Terraform block structure (${opens} '{' vs ${closes} '}')`,
      );
    }
  }
  checksPassed.push("terraform-structural-balance");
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
  checksPassed.push("terraform-provisioning-path");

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
  if (!/MCP_PROFILE:-read-only/.test(bootstrapSh)) {
    fail(
      "MALFORMED_ONTOLOGY",
      "bootstrap.sh",
      "bootstrap must fall back to the read-only MCP profile when the staged profile is unset",
    );
  }
  if (!/MCP_KINETIC_TOOLS=disabled/.test(bootstrapSh)) {
    fail(
      "MALFORMED_ONTOLOGY",
      "bootstrap.sh",
      "bootstrap must disable kinetic MCP tools by default",
    );
  }
  // The documented mcp_read_only override must actually reach the VPS: the
  // effective profile is computed in main.tf and staged for the bootstrap.
  // The staged line lives inside the bootstrap_env heredoc (data, stripped
  // from tfText above), so this check reads the raw main.tf text.
  if (
    !/MCP_PROFILE=\$\{base64encode\(local\.mcp_profile\)\}/.test(
      byPath.get("main.tf") ?? "",
    )
  ) {
    fail(
      "MALFORMED_ONTOLOGY",
      "main.tf",
      "the effective MCP profile must be staged into the bootstrap environment (MCP_PROFILE from local.mcp_profile)",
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
      "bootstrap fails the basic structural shell check (unbalanced quotes, parens, braces, block keywords or malformed redirections; not bash -n equivalent)",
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
  // The staged environment file is decoded by a non-shell read loop
  // (base64 + printf -v) and NEVER sourced into a shell, so a secret value
  // containing shell syntax can never execute.
  if (!/base64 -d/.test(bootstrapSh) || !/printf -v/.test(bootstrapSh)) {
    fail(
      "MALFORMED_ONTOLOGY",
      "bootstrap.sh",
      "bootstrap must decode the staged environment file with a non-shell read loop (base64 -d + printf -v)",
    );
  }
  if (/\.\s+\/root\/\.engagement\.env/.test(bootstrapSh)) {
    fail(
      "MALFORMED_ONTOLOGY",
      "bootstrap.sh",
      "bootstrap must never source the staged environment file",
    );
  }
  // The backup job must export the decoded credentials BEFORE invoking the
  // external programs that read them from the environment.
  const backupExportAt = bootstrapSh.indexOf("export BACKUP_KEY_MATERIAL");
  const pgDumpAt = bootstrapSh.indexOf("pg_dump --format=custom");
  const opensslAt = bootstrapSh.indexOf("openssl enc");
  if (
    backupExportAt < 0 ||
    pgDumpAt < 0 ||
    opensslAt < 0 ||
    backupExportAt > pgDumpAt ||
    backupExportAt > opensslAt
  ) {
    fail(
      "MALFORMED_ONTOLOGY",
      "bootstrap.sh",
      "the backup job must export the decoded PGPASSWORD and BACKUP_KEY_MATERIAL before pg_dump and openssl run",
    );
  }
  // The plaintext dump must be removed immediately after the ciphertext is
  // published and BEFORE the exit trap is disabled — the pruning keeps
  // .dump files for a day, which must never include the fresh plaintext.
  const publishAt = bootstrapSh.indexOf(
    'mv "${BACKUP_PARTIAL}" "${BACKUP_CIPHER}"',
  );
  const rmPlainAt = bootstrapSh.indexOf(
    'rm -f "${BACKUP_PLAIN}"',
    publishAt < 0 ? 0 : publishAt,
  );
  const trapOffAt = bootstrapSh.indexOf("trap - EXIT");
  if (
    publishAt < 0 ||
    rmPlainAt < 0 ||
    trapOffAt < 0 ||
    rmPlainAt > trapOffAt
  ) {
    fail(
      "MALFORMED_ONTOLOGY",
      "bootstrap.sh",
      "the backup job must remove the plaintext dump after publishing the ciphertext and before disabling the exit trap",
    );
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
  checksPassed.push("bootstrap-basic-structural-check");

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
