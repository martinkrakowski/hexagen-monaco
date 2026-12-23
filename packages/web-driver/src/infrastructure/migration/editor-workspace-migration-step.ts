import type {
  EditorWorkspacePersistencePort,
  PersistedEditorWorkspace,
  PersistenceDomainRegistryPort,
  PersistenceError,
  Result,
} from "@hexagen/shared";
import type {
  MigrationStep,
  MigrationResult,
} from "./migration-orchestrator.js";

const WORKSPACE_KEY_PREFIX = "hexagen-editor-workspace-";
const EXPECTED_SCHEMA_VERSION = 1;
/** Browsers keep at most 5 MiB of localStorage per origin, so no real copy is longer. */
const MAX_STORED_LENGTH = 5 * 1024 * 1024;

const messageOf = (error: unknown, fallback: string): string =>
  error instanceof Error ? error.message : fallback;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isWorkspaceFile = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value.content === "string" &&
  typeof value.isNew === "boolean" &&
  typeof value.dirty === "boolean" &&
  Number.isFinite(value.updatedAt);

/**
 * The value as a workspace; throws with the reason when it is not one. The
 * editor leaves out a file entry it cannot read, so a workspace with such an
 * entry is not moved: its old copy may be the only one.
 */
function asWorkspace(
  value: unknown,
  sessionId: string,
): PersistedEditorWorkspace {
  if (!isRecord(value) || typeof value.schemaVersion !== "number") {
    throw new Error("missing schemaVersion");
  }
  if (value.schemaVersion !== EXPECTED_SCHEMA_VERSION) {
    throw new Error(
      `expected schemaVersion ${EXPECTED_SCHEMA_VERSION}, got ${value.schemaVersion}`,
    );
  }
  if (value.sessionId !== sessionId) throw new Error("sessionId mismatch");
  if (!Number.isFinite(value.updatedAt)) {
    throw new Error("updatedAt is not a finite number");
  }
  if (
    value.selectedFileId !== null &&
    typeof value.selectedFileId !== "string"
  ) {
    throw new Error("selectedFileId is neither text nor null");
  }
  if (value.unpushed !== undefined && typeof value.unpushed !== "boolean") {
    throw new Error("unpushed is neither true nor false");
  }
  if (
    !isRecord(value.files) ||
    Object.hasOwn(value.files, "__proto__") ||
    !Object.values(value.files).every(isWorkspaceFile)
  ) {
    throw new Error("files is not a set of stored files");
  }
  return value as PersistedEditorWorkspace;
}

function parseOldCopy(
  raw: string,
  sessionId: string,
): PersistedEditorWorkspace {
  if (raw.length > MAX_STORED_LENGTH) throw new Error("too large");
  return asWorkspace(JSON.parse(raw), sessionId);
}

/** Where the workspaces go: the port, plus a read that hides nothing. */
export interface EditorWorkspaceMigrationTarget extends EditorWorkspacePersistencePort {
  /**
   * The stored value as it is, undefined only when there is none.
   * `loadWorkspace` also answers null for a value of another schema version.
   */
  loadStoredWorkspace(
    sessionId: string,
  ): Promise<Result<unknown, PersistenceError>>;
}

export class EditorWorkspaceMigrationStep implements MigrationStep {
  id = "editor-workspace-ls-to-idb";
  description =
    "Migrate editor workspace sessions from localStorage to IndexedDB";

  private editorWorkspacePersistence: EditorWorkspaceMigrationTarget;
  private domainRegistry: PersistenceDomainRegistryPort;

  constructor(
    editorWorkspacePersistence: EditorWorkspaceMigrationTarget,
    domainRegistry: PersistenceDomainRegistryPort,
  ) {
    this.editorWorkspacePersistence = editorWorkspacePersistence;
    this.domainRegistry = domainRegistry;
  }

  async migrate(): Promise<MigrationResult> {
    if (typeof window === "undefined") {
      return { success: true, recordsMigrated: 0, errors: [] };
    }

    try {
      const isMigratedResult =
        await this.domainRegistry.isMigrated("editor-workspace");
      if (isMigratedResult.success && isMigratedResult.value) {
        return { success: true, recordsMigrated: 0, errors: [] };
      }

      const workspaceKeys = this.getWorkspaceKeys();
      if (workspaceKeys.length === 0) {
        const markResult =
          await this.domainRegistry.markMigrated("editor-workspace");
        if (!markResult.success) {
          return {
            success: false,
            recordsMigrated: 0,
            errors: ["Failed to mark editor-workspace as migrated"],
          };
        }
        return { success: true, recordsMigrated: 0, errors: [] };
      }

      const errors: string[] = [];
      let recordsMigrated = 0;

      // One key at a time, so a key that cannot be moved holds back no other.
      for (const key of workspaceKeys) {
        try {
          if (await this.moveKey(key)) recordsMigrated += 1;
        } catch (e) {
          errors.push(`Key ${key}: ${messageOf(e, "could not be moved")}`);
        }
      }

      if (errors.length > 0) {
        return { success: false, recordsMigrated, errors };
      }

      const markResult =
        await this.domainRegistry.markMigrated("editor-workspace");
      if (!markResult.success) {
        return {
          success: false,
          recordsMigrated,
          errors: ["Failed to mark editor-workspace as migrated"],
        };
      }

      return { success: true, recordsMigrated, errors: [] };
    } catch (e) {
      return {
        success: false,
        recordsMigrated: 0,
        errors: [messageOf(e, "Failed to migrate editor workspace")],
      };
    }
  }

  async verify(): Promise<boolean> {
    if (typeof window === "undefined") return true;

    const isMigratedResult =
      await this.domainRegistry.isMigrated("editor-workspace");
    if (!isMigratedResult.success || !isMigratedResult.value) return false;

    try {
      return this.getWorkspaceKeys().length === 0;
    } catch {
      // Cannot see whether anything is left, so it is not verified.
      return false;
    }
  }

  /**
   * Moves one old copy and answers whether it was written to IndexedDB. The old
   * copy is removed only once IndexedDB is known to hold it or a newer one; in
   * every other case this throws and both copies stay. Running it again after
   * any outcome never replaces a copy that is as new or newer.
   */
  private async moveKey(key: string): Promise<boolean> {
    const raw = localStorage.getItem(key);
    if (raw === null) return false;
    if (raw === "") {
      localStorage.removeItem(key);
      return false;
    }

    const sessionId = key.slice(WORKSPACE_KEY_PREFIX.length);
    const oldCopy = parseOldCopy(raw, sessionId);

    const current = await this.loadCurrent(sessionId);
    if (current && current.updatedAt >= oldCopy.updatedAt) {
      localStorage.removeItem(key);
      return false;
    }

    const saved = await this.editorWorkspacePersistence.saveWorkspace(
      sessionId,
      oldCopy,
    );
    if (!saved.success) throw new Error("failed to write to IndexedDB");

    const readBack = await this.loadCurrent(sessionId);
    if (!readBack || readBack.updatedAt < oldCopy.updatedAt) {
      throw new Error("verification read-back failed from IndexedDB");
    }
    localStorage.removeItem(key);
    return true;
  }

  /** The IndexedDB copy, or null when there is none; throws when it cannot be read or judged. */
  private async loadCurrent(
    sessionId: string,
  ): Promise<PersistedEditorWorkspace | null> {
    const loaded =
      await this.editorWorkspacePersistence.loadStoredWorkspace(sessionId);
    if (!loaded.success) throw new Error("failed to read from IndexedDB");
    if (loaded.value === undefined) return null;
    try {
      return asWorkspace(loaded.value, sessionId);
    } catch (e) {
      throw new Error(`copy in IndexedDB: ${messageOf(e, "unreadable")}`);
    }
  }

  private getWorkspaceKeys(): string[] {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith(WORKSPACE_KEY_PREFIX)) {
        keys.push(key);
      }
    }
    return keys;
  }
}
