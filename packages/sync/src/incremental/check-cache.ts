// check-cache.ts – fail-closed input-hash cache for `sync --check` (#907)
//
// Persisted shape (workspace-relative paths, POSIX separators):
//
//   node_modules/.cache/hexagen/sync-check-cache.json
//
//   {
//     schemaVersion: 1,          // exact-match gate
//     toolchainVersion: "x.y.z", // exact-match gate (generator logic changes)
//     manifestHash: "<sha256>",  // hash of the merged manifest object
//     globalInputs: { "package.json": "<sha256>"|"absent", ... },
//     modules: {
//       "<module>": {
//         outputs: { "<rel>": "<sha256>" },   // generated targets: must exist
//                                             // and match byte-for-byte
//         inputs:   { "<rel>": { kind, hash } }, // everything else in the
//                                                // module dir (files AND dirs)
//         generators: {
//           "<generator row>": { unchanged: string[], skipped: string[] }
//         }
//       }
//     }
//   }
//
// Semantics (dispatch HXI907 §2.B): an entry may only be REPLAYED (its
// generators skipped, its cached unchanged/skipped counts emitted) when the
// header gates match AND every recorded input and output hash matches the
// current tree. Only zero-drift converged units are ever recorded, so a
// replayed unit is always a converged one. ANY anomaly — corrupt/truncated
// JSON, oversized file, symlinked cache path, prototype-polluting keys, path
// traversal, version mismatch, missing target file — fails CLOSED: the entry
// (or the whole cache) is discarded in memory and the generators re-run.
// The cache can only ever SKIP verified-converged work; it can never turn
// drift into "converged".

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { LoggerPort } from "@hexagen/shared";
import type { GeneratorResult } from "../results.js";

/** Bump on a breaking change to the persisted shape. */
export const CHECK_CACHE_SCHEMA_VERSION = 1;

/** Hard upper bound on the cache file before JSON.parse (untrusted input). */
export const CHECK_CACHE_MAX_BYTES = 4 * 1024 * 1024; // 4 MiB

/** Keys never accepted anywhere in the parsed cache (prototype pollution). */
const POLLUTING_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/** Root config files hashed as global inputs for every entry. */
const GLOBAL_INPUT_FILES: readonly string[] = [
  "package.json",
  "tsconfig.base.json",
  "turbo.json",
  ".prettierrc.json",
];

/** The only generator rows a persisted entry may carry buckets for. */
export const CHECK_CACHE_GENERATOR_KEYS: readonly string[] = [
  "Barrels",
  "package.json",
  "tsconfig.json",
  "ESLint",
  "Stubs",
  "Codecs",
  "CodecTests",
];

const GENERATOR_KEYS: ReadonlySet<string> = new Set(CHECK_CACHE_GENERATOR_KEYS);

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** Per-module walk budget (files + dirs) before an entry is refused. */
export const MAX_MODULE_FILES = 20_000;

/**
 * Sentinel stored for a global input that EXISTS but could not be read.
 * It is neither `null` (absent) nor a sha256, so it can never equal a
 * persisted header value — any unreadable global input fails the header
 * gate and forces a full check (FIX 2).
 */
export const GLOBAL_INPUT_UNREADABLE = "unreadable";
/** Per-bucket path budget before an entry is refused. */
const MAX_BUCKET_PATHS = 20_000;
/** Per-module name bound. */
const MAX_MODULE_NAME_LENGTH = 128;

export interface CacheFileRecord {
  /** `"dir"` records have a `null` hash — existence is the fact. */
  kind: "file" | "dir" | "symlink";
  hash: string | null;
}

export interface CacheGeneratorBuckets {
  unchanged: string[];
  skipped: string[];
}

export interface CacheModuleEntry {
  outputs: Record<string, string>;
  inputs: Record<string, CacheFileRecord>;
  generators: Record<string, CacheGeneratorBuckets>;
}

export interface CheckCacheData {
  schemaVersion: number;
  toolchainVersion: string;
  manifestHash: string;
  globalInputs: Record<string, string | null>;
  modules: Record<string, CacheModuleEntry>;
}

export function cacheFilePath(workspaceRoot: string): string {
  return path.join(
    workspaceRoot,
    "node_modules",
    ".cache",
    "hexagen",
    "sync-check-cache.json",
  );
}

function sha256Hex(content: string | Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

/** Hash of the MERGED manifest object — deterministic per parse (js-yaml
 * preserves mapping order, so equal files hash equally; cosmetic comment
 * edits that don't change the object legitimately keep the cache valid). */
export function computeManifestHash(manifest: unknown): string {
  return sha256Hex(JSON.stringify(manifest));
}

/**
 * Hash the root config files that influence generated output. A `null` value
 * means "absent on disk" and must compare equal to a later absent file. Any
 * READ ERROR on an existing file (permissions, EISDIR, transient I/O) is NOT
 * absence: it stores the {@link GLOBAL_INPUT_UNREADABLE} sentinel, which can
 * never match a persisted `null` or hash — a previously-absent-then-unreadable
 * global input therefore always discards the cache and forces a full check.
 */
export async function computeGlobalInputs(
  workspaceRoot: string,
): Promise<Record<string, string | null>> {
  const result: Record<string, string | null> = {};
  for (const rel of GLOBAL_INPUT_FILES) {
    try {
      result[rel] = sha256Hex(await fs.readFile(path.join(workspaceRoot, rel)));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      result[rel] = code === "ENOENT" ? null : GLOBAL_INPUT_UNREADABLE;
    }
  }
  return result;
}

/** The result of a module-directory scan, with an explicit completeness flag. */
export interface ModuleScan {
  records: Record<string, CacheFileRecord>;
  /**
   * `false` when the walk could NOT see the whole tree: a `readdir` failure
   * anywhere, or the {@link MAX_MODULE_FILES} budget being exhausted. An
   * incomplete scan is UNCACHEABLE — `record` refuses it and validation
   * fails closed — because a file beyond the cutoff could change without
   * ever appearing in a saved or validation scan (FIX 1).
   */
  complete: boolean;
}

/**
 * Walk `packages/<moduleName>` recording EVERY directory and file with its
 * WORKSPACE-RELATIVE, POSIX key and SHA-256 — the same path space the
 * generator buckets use, so record/validate compare like with like. Build
 * artifacts that no generator reads are excluded so their churn cannot
 * needlessly invalidate entries.
 */
export async function scanModuleDir(
  workspaceRoot: string,
  moduleName: string,
): Promise<ModuleScan> {
  const moduleRoot = path.join(workspaceRoot, "packages", moduleName);
  const modulePrefix = `packages/${moduleName}/`;
  const records: Record<string, CacheFileRecord> = {};
  const EXCLUDED = new Set(["node_modules", ".turbo", "dist", "coverage"]);
  let count = 0;
  let complete = true;

  const walk = async (dir: string, rel: string): Promise<void> => {
    if (!complete) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      // unreadable/missing dir — a partial view can never be cached
      complete = false;
      return;
    }
    for (const entry of entries) {
      if (count >= MAX_MODULE_FILES) {
        complete = false; // truncated walk — an uncacheable partial scan
        return;
      }
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (EXCLUDED.has(entry.name)) continue;
        count += 1;
        records[modulePrefix + childRel] = { kind: "dir", hash: null };
        await walk(path.join(dir, entry.name), childRel);
      } else if (entry.isFile()) {
        if (entry.name.endsWith(".tsbuildinfo")) continue;
        count += 1;
        try {
          records[modulePrefix + childRel] = {
            kind: "file",
            hash: sha256Hex(await fs.readFile(path.join(dir, entry.name))),
          };
        } catch {
          count -= 1;
          delete records[modulePrefix + childRel]; // unreadable — treat as absent
        }
      } else if (entry.isSymbolicLink()) {
        // Recorded but never followed; any change to the link target shows
        // up as a different readdir layout or a hash change behind it.
        count += 1;
        records[modulePrefix + childRel] = { kind: "symlink", hash: null };
      }
    }
  };

  await walk(moduleRoot, "");
  return { records, complete };
}

/**
 * Workspace-relative path containment (dispatch §3.3): no absolute paths, no
 * `..`, no empty/`.` segments, no NUL or control characters, POSIX slashes,
 * and no prototype-polluting segment.
 */
export function isSafeRelPath(rel: unknown): rel is string {
  if (typeof rel !== "string" || rel.length === 0 || rel.length > 1024) {
    return false;
  }
  for (const ch of rel) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return false;
  }
  if (rel.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rel)) return false;
  return rel
    .split("/")
    .every((p) => p !== "" && p !== "." && p !== ".." && !POLLUTING_KEYS.has(p));
}

/** Module-name shape guard for persisted keys (mirror of the engine's own). */
function isSafeModuleName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= MAX_MODULE_NAME_LENGTH &&
    !name.includes("..") &&
    !name.includes("/") &&
    !name.startsWith(".") &&
    !POLLUTING_KEYS.has(name)
  );
}

/** SHA-256 hex string guard. */
function isSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_PATTERN.test(value);
}

/** Reject non-plain prototypes and accessor traps on a parsed JSON object. */
function assertPlainObject(value: unknown, label: string): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} is not a plain object`);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error(`${label} has a non-plain prototype`);
  }
}

function assertSafeKeys(record: unknown, label: string): void {
  assertPlainObject(record, label);
  for (const key of Object.keys(record as Record<string, unknown>)) {
    if (POLLUTING_KEYS.has(key)) {
      throw new Error(`${label} carries a prototype-polluting key`);
    }
  }
}

function validateBuckets(
  value: unknown,
  label: string,
): Record<string, CacheGeneratorBuckets> {
  assertSafeKeys(value, label);
  const out: Record<string, CacheGeneratorBuckets> = {};
  for (const [gen, buckets] of Object.entries(value as Record<string, unknown>)) {
    if (!GENERATOR_KEYS.has(gen)) {
      throw new Error(`${label} carries an unknown generator key "${gen}"`);
    }
    assertPlainObject(buckets, `${label}.${gen}`);
    const b = buckets as Record<string, unknown>;
    const list = (name: string): string[] => {
      const raw = b[name];
      if (!Array.isArray(raw)) {
        throw new Error(`${label}.${gen}.${name} is not an array`);
      }
      if (raw.length > MAX_BUCKET_PATHS) {
        throw new Error(`${label}.${gen}.${name} exceeds the path budget`);
      }
      const seen = new Set<string>();
      for (const p of raw) {
        if (!isSafeRelPath(p)) {
          throw new Error(
            `${label}.${gen}.${name} carries an unsafe path ${JSON.stringify(
              typeof p === "string" ? p.slice(0, 64) : p,
            )}`,
          );
        }
        seen.add(p);
      }
      return [...seen];
    };
    out[gen] = { unchanged: list("unchanged"), skipped: list("skipped") };
  }
  return out;
}

function validateModuleEntry(
  value: unknown,
  label: string,
): CacheModuleEntry {
  assertSafeKeys(value, label);
  const entry = value as Record<string, unknown>;

  // outputs: rel -> sha256
  assertSafeKeys(entry.outputs, `${label}.outputs`);
  const outputs: Record<string, string> = {};
  for (const [rel, hash] of Object.entries(
    entry.outputs as Record<string, unknown>,
  )) {
    if (!isSafeRelPath(rel) || !isSha256(hash)) {
      throw new Error(`${label}.outputs carries an invalid record`);
    }
    outputs[rel] = hash;
  }

  // inputs: rel -> {kind, hash|null}
  assertSafeKeys(entry.inputs, `${label}.inputs`);
  const inputs: Record<string, CacheFileRecord> = {};
  for (const [rel, rec] of Object.entries(
    entry.inputs as Record<string, unknown>,
  )) {
    if (!isSafeRelPath(rel)) {
      throw new Error(`${label}.inputs carries an unsafe path`);
    }
    assertPlainObject(rec, `${label}.inputs["${rel.slice(0, 64)}"]`);
    const r = rec as Record<string, unknown>;
    if (
      (r.kind !== "file" && r.kind !== "dir" && r.kind !== "symlink") ||
      (r.hash !== null && !isSha256(r.hash))
    ) {
      throw new Error(`${label}.inputs carries an invalid record`);
    }
    inputs[rel] = { kind: r.kind, hash: r.hash };
  }
  for (const rel of Object.keys(outputs)) {
    if (rel in inputs) {
      throw new Error(`${label} records ${rel} as both input and output`);
    }
  }

  const generators = validateBuckets(entry.generators, `${label}.generators`);
  // A bucket path must exist in the recorded tree (unchanged ⇒ output,
  // skipped ⇒ input); anything else means the entry was tampered with.
  for (const [gen, buckets] of Object.entries(generators)) {
    for (const rel of buckets.unchanged) {
      if (!(rel in outputs)) {
        throw new Error(`${label}.generators.${gen} names an unknown output`);
      }
    }
    for (const rel of buckets.skipped) {
      if (!(rel in inputs)) {
        throw new Error(`${label}.generators.${gen} names an unknown input`);
      }
    }
  }
  return { outputs, inputs, generators };
}

export interface LoadCheckCacheOptions {
  workspaceRoot: string;
  logger: LoggerPort;
  toolchainVersion: string;
  manifestHash: string;
  globalInputs: Record<string, string | null>;
}

export class CheckCacheStore {
  readonly data: CheckCacheData;
  private workspaceRoot: string;
  /** Modules whose entries failed validation this run (pruned at save). */
  private readonly invalidModules = new Set<string>();
  private readonly validated = new Map<string, CacheModuleEntry | null>();

  constructor(data: CheckCacheData, workspaceRoot: string) {
    this.data = data;
    this.workspaceRoot = workspaceRoot;
  }

  /**
   * Validate (and memoize) a module's entry against the CURRENT tree:
   * global inputs already matched at load; here every recorded output must
   * exist with the recorded hash, every recorded input must still match, and
   * no unrecorded file or directory may have appeared. Any mismatch deletes
   * the entry (fail closed) and returns `null`.
   */
  async lookup(moduleName: string): Promise<CacheModuleEntry | null> {
    if (this.validated.has(moduleName)) return this.validated.get(moduleName) ?? null;
    const entry = this.data.modules[moduleName];
    let result: CacheModuleEntry | null = null;
    if (entry) {
      result = await this.validateEntry(moduleName, entry);
      if (result === null) {
        // Fail closed AND prune: an entry that no longer matches the tree
        // must not survive into the next save.
        delete this.data.modules[moduleName];
        this.invalidModules.add(moduleName);
      }
    }
    this.validated.set(moduleName, result);
    return result;
  }

  private async validateEntry(
    moduleName: string,
    entry: CacheModuleEntry,
  ): Promise<CacheModuleEntry | null> {
    try {
      const scan = await scanModuleDir(this.workspaceRoot, moduleName);
      if (!scan.complete) return null; // partial view — fail closed (FIX 1)
      const current = scan.records;
      for (const [rel, hash] of Object.entries(entry.outputs)) {
        const rec = current[rel];
        if (!rec || rec.kind !== "file" || rec.hash !== hash) {
          return null; // missing or changed generated target — drift domain
        }
      }
      for (const [rel, rec] of Object.entries(entry.inputs)) {
        const cur = current[rel];
        if (
          !cur ||
          cur.kind !== rec.kind ||
          (rec.kind === "file" && cur.hash !== rec.hash)
        ) {
          return null;
        }
      }
      for (const rel of Object.keys(current)) {
        if (!(rel in entry.inputs) && !(rel in entry.outputs)) {
          return null; // an unrecorded file/dir appeared
        }
      }
      return entry;
    } catch {
      return null;
    }
  }

  /**
   * Record a module entry built from this run's per-generator results. Only
   * an ALL-CLEAN module (every bucket zero-drift, no error, every bucket
   * present) may be recorded — dispatch §2.B. Returns the entry, or `null`
   * when the module is not recordable (dirty bucket, unsafe path, walk
   * budget exceeded).
   */
  async record(
    workspaceRoot: string,
    moduleName: string,
    generators: Record<string, GeneratorResult>,
  ): Promise<CacheModuleEntry | null> {
    this.workspaceRoot = workspaceRoot;
    if (!isSafeModuleName(moduleName)) return null;
    for (const [gen, result] of Object.entries(generators)) {
      if (!GENERATOR_KEYS.has(gen)) return null;
      if (
        !result ||
        result.error !== undefined ||
        result.created.length > 0 ||
        result.updated.length > 0 ||
        result.deleted.length > 0
      ) {
        return null; // only zero-drift converged units may be cached
      }
      if (
        result.unchanged.length > MAX_BUCKET_PATHS ||
        result.skipped.length > MAX_BUCKET_PATHS
      ) {
        return null;
      }
    }

    try {
      const scan = await scanModuleDir(workspaceRoot, moduleName);
      if (!scan.complete) return null; // partial view — uncacheable (FIX 1)
      const scanned = scan.records;
      // FIX 3: per-generator recording calls (core buckets first, then the
      // CodecTests pass) must MERGE into the module entry, not overwrite it —
      // an overwrite would drop the core buckets and force them to re-run on
      // every warm cache, forever defeating the acceleration.
      const existing = this.data.modules[moduleName];
      const outputs: Record<string, string> = {};
      const inputs: Record<string, CacheFileRecord> = {};
      const outputSet = new Set<string>();
      const inputSet = new Set<string>();

      const toRel = (absPath: string): string | null => {
        const rel = path.relative(workspaceRoot, absPath).replaceAll("\\", "/");
        return isSafeRelPath(rel) ? rel : null;
      };

      for (const result of Object.values(generators)) {
        for (const absPath of result.unchanged) {
          const rel = toRel(absPath);
          if (rel === null || outputSet.has(rel)) continue;
          const rec = scanned[rel];
          if (!rec || rec.kind !== "file" || rec.hash === null) return null;
          outputs[rel] = rec.hash;
          outputSet.add(rel);
        }
        for (const absPath of result.skipped) {
          const rel = toRel(absPath);
          if (rel === null || inputSet.has(rel) || outputSet.has(rel)) continue;
          const rec = scanned[rel];
          if (!rec) return null;
          inputs[rel] = rec;
          inputSet.add(rel);
        }
      }
      for (const [rel, rec] of Object.entries(scanned)) {
        if (outputSet.has(rel) || inputSet.has(rel)) continue;
        inputs[rel] = rec;
      }
      // Merge the previously-recorded entry (if any): outputs win over
      // inputs everywhere, since a file recorded as a generated target must
      // stay one for bucket validation to hold.
      if (existing) {
        for (const [rel, hash] of Object.entries(existing.outputs)) {
          if (!outputSet.has(rel)) {
            outputs[rel] = hash;
            outputSet.add(rel);
          }
        }
        for (const [rel, rec] of Object.entries(existing.inputs)) {
          if (!outputSet.has(rel) && !inputSet.has(rel)) {
            inputs[rel] = rec;
            inputSet.add(rel);
          }
        }
        for (const rel of Object.keys(inputs)) {
          if (outputSet.has(rel)) delete inputs[rel];
        }
      }
      if (Object.keys(inputs).length + Object.keys(outputs).length > MAX_MODULE_FILES) {
        return null;
      }

      const bucketMap: Record<string, CacheGeneratorBuckets> = {
        ...existing?.generators,
      };
      for (const [gen, result] of Object.entries(generators)) {
        bucketMap[gen] = {
          unchanged: result.unchanged.map((p) => toRel(p) ?? "").filter(Boolean),
          skipped: result.skipped.map((p) => toRel(p) ?? "").filter(Boolean),
        };
      }
      const entry: CacheModuleEntry = { outputs, inputs, generators: bucketMap };
      this.data.modules[moduleName] = entry;
      this.validated.set(moduleName, entry);
      return entry;
    } catch {
      return null;
    }
  }

  /**
   * Persist atomically (temp file + rename). `keepModules` prunes entries for
   * modules that are no longer bounded contexts. A save failure is a WARN,
   * never a run failure — the next run simply re-verifies from scratch.
   */
  async save(
    workspaceRoot: string,
    logger: LoggerPort,
    keepModules?: ReadonlySet<string>,
  ): Promise<void> {
    this.workspaceRoot = workspaceRoot;
    const filePath = cacheFilePath(workspaceRoot);
    try {
      if (keepModules) {
        for (const key of Object.keys(this.data.modules)) {
          if (!keepModules.has(key)) delete this.data.modules[key];
        }
      }
      for (const key of this.invalidModules) delete this.data.modules[key];
      const json = JSON.stringify(this.data);
      if (Buffer.byteLength(json, "utf8") > CHECK_CACHE_MAX_BYTES) {
        logger.warn("sync-check cache exceeds the size budget — not persisting");
        return;
      }
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
      await fs.writeFile(tmpPath, json, "utf8");
      await fs.rename(tmpPath, filePath);
    } catch (err) {
      logger.warn(
        `sync-check cache could not be written (${err instanceof Error ? err.message : err}) — the next run re-verifies in full`,
      );
    }
  }
}

/**
 * Read + fully validate the persisted cache. NEVER throws and NEVER trusts:
 * an unreadable, symlinked, oversized, malformed, version-mismatched or
 * tampered file yields an EMPTY store (full-check discipline this run); the
 * run may then rebuild it from verified results. Header gate mismatches
 * (schemaVersion, toolchainVersion, manifestHash, globalInputs) discard all
 * module entries but still allow fresh records from a clean run.
 */
export async function loadCheckCache(
  options: LoadCheckCacheOptions,
): Promise<CheckCacheStore> {
  const { workspaceRoot, logger, toolchainVersion, manifestHash, globalInputs } =
    options;
  const empty = (): CheckCacheStore =>
    new CheckCacheStore(
      {
        schemaVersion: CHECK_CACHE_SCHEMA_VERSION,
        toolchainVersion,
        manifestHash,
        globalInputs,
        modules: {},
      },
      workspaceRoot,
    );

  const filePath = cacheFilePath(workspaceRoot);
  try {
    // Bounded, non-following read (dispatch §3.1): a symlinked or non-regular
    // cache file is untrusted and is discarded, never read through.
    const st = await fs.lstat(filePath);
    if (!st.isFile()) {
      logger.debug("sync-check cache ignored: not a regular file");
      return empty();
    }
    if (st.size > CHECK_CACHE_MAX_BYTES) {
      logger.warn("sync-check cache ignored: exceeds the 4 MiB size budget");
      return empty();
    }
    const parsed: unknown = JSON.parse(await fs.readFile(filePath, "utf8"));
    assertSafeKeys(parsed, "cache");
    const data = parsed as Record<string, unknown>;

    if (data.schemaVersion !== CHECK_CACHE_SCHEMA_VERSION) {
      logger.debug("sync-check cache discarded: schemaVersion mismatch");
      return empty();
    }
    if (data.toolchainVersion !== toolchainVersion) {
      logger.debug("sync-check cache discarded: toolchainVersion mismatch");
      return empty();
    }
    if (data.manifestHash !== manifestHash) {
      logger.debug("sync-check cache discarded: manifestHash mismatch");
      return empty();
    }
    assertSafeKeys(data.globalInputs, "cache.globalInputs");
    for (const [rel, hash] of Object.entries(
      data.globalInputs as Record<string, unknown>,
    )) {
      if (!GLOBAL_INPUT_FILES.includes(rel)) {
        throw new Error(`unexpected global input key ${rel}`);
      }
      if (hash !== null && !isSha256(hash)) {
        throw new Error(`invalid global input hash for ${rel}`);
      }
    }
    const storedGlobals = data.globalInputs as Record<string, string | null>;
    for (const rel of GLOBAL_INPUT_FILES) {
      if (storedGlobals[rel] !== globalInputs[rel]) {
        logger.debug(
          `sync-check cache discarded: global input changed (${rel})`,
        );
        return empty();
      }
    }

    assertSafeKeys(data.modules, "cache.modules");
    const modules: Record<string, CacheModuleEntry> = {};
    for (const [name, entry] of Object.entries(
      data.modules as Record<string, unknown>,
    )) {
      if (!isSafeModuleName(name)) {
        throw new Error("cache.modules carries an unsafe module key");
      }
      modules[name] = validateModuleEntry(entry, `cache.modules["${name}"]`);
    }

    return new CheckCacheStore(
      {
        schemaVersion: CHECK_CACHE_SCHEMA_VERSION,
        toolchainVersion,
        manifestHash,
        globalInputs: storedGlobals,
        modules,
      },
      workspaceRoot,
    );
  } catch (err) {
    logger.warn(
      `sync-check cache discarded (fail closed): ${err instanceof Error ? err.message : err}`,
    );
    return empty();
  }
}
