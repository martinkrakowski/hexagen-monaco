// incremental/ – `sync --check` acceleration primitives (issue #907).
//
// NOT part of the public barrel (packages/sync/src/index.ts stays untouched so
// public-surface.contract.test.ts keeps pinning the published surface): these
// are engine-internal infrastructure modules, imported directly by
// sync-engine.ts.
export {
  isSafeGitRef,
  parseDiffNameOnlyZ,
  parseStatusPorcelainZ,
  resolveSinceScope,
  type ResolveSinceScopeOptions,
  type SinceScopeResult,
} from "./git-since.js";
export {
  CHECK_CACHE_GENERATOR_KEYS,
  CHECK_CACHE_MAX_BYTES,
  CHECK_CACHE_SCHEMA_VERSION,
  GLOBAL_INPUT_UNREADABLE,
  MAX_MODULE_FILES,
  CheckCacheStore,
  cacheFilePath,
  computeGlobalInputs,
  computeManifestHash,
  isSafeRelPath,
  loadCheckCache,
  scanModuleDir,
  type CacheFileRecord,
  type CacheGeneratorBuckets,
  type CacheModuleEntry,
  type CheckCacheData,
  type LoadCheckCacheOptions,
  type ModuleScan,
} from "./check-cache.js";
