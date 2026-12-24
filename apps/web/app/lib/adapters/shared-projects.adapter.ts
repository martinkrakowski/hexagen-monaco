import type {
  PersistenceError,
  Result,
  SavedProject,
  SavedProjectsPersistencePort,
} from "@hexagen/shared";
import type { SharedProjectGrant } from "../../../lib/platform";
import { getActiveTenantId } from "../active-tenant";
import {
  isProjectPermissionPort,
  isProjectSharingPort,
  isRemoteOwnerPort,
  isUnauthenticatedPersistenceError,
  type ProjectPermissionPort,
  type ProjectSharing,
  type ProjectSharingPort,
} from "./http-saved-projects.adapter";

export type SharedAccess = "read" | "write";

/** Which projects of the list are shared with the user, and how. */
export interface SharedProjectsPort {
  sharedAccess(id: string): SharedAccess | null;
}

export function isSharedProjectsPort(
  port: SavedProjectsPersistencePort,
): port is SavedProjectsPersistencePort & SharedProjectsPort {
  return (
    "sharedAccess" in port &&
    typeof (port as SharedProjectsPort).sharedAccess === "function"
  );
}

export const VIEW_ONLY_MESSAGE = "You can view this project but not change it";
export const NO_LONGER_ALLOWED_MESSAGE =
  "You can no longer change this project";
export const SHARED_DELETE_MESSAGE =
  "A project shared with you cannot be deleted";

interface SharedGrants {
  listShared(): Promise<Result<SharedProjectGrant[], unknown>>;
}

/** The records of one owner, addressed by that owner. */
interface OwnerRecords {
  loadProjectRecord(
    id: string,
  ): Promise<Result<SavedProject, PersistenceError>>;
  updateProjectRecord(
    id: string,
    updater: (project: SavedProject) => SavedProject,
  ): Promise<Result<SavedProject, PersistenceError>>;
}

interface SharedEntry {
  /** The id the project has at its owner's. */
  readonly projectId: string;
  readonly access: SharedAccess;
  readonly records: OwnerRecords;
}

function refused(message: string): { success: false; error: PersistenceError } {
  return {
    success: false,
    error: { kind: "Unknown", message, cause: undefined },
  };
}

function explain<T>(
  result: Result<T, PersistenceError>,
): Result<T, PersistenceError> {
  return !result.success && isUnauthenticatedPersistenceError(result.error)
    ? refused(NO_LONGER_ALLOWED_MESSAGE)
    : result;
}

/**
 * The id a shared project has on this side. A project id is unique only for
 * one owner, so it is made from both, in the form of the other project ids.
 */
async function listedId(ownerId: string, projectId: string): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([ownerId, projectId]));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `8${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

const withId = (project: SavedProject, id: string): SavedProject => ({
  ...project,
  id,
});

/**
 * Adds the projects shared with the user to their own list, and sends every
 * read and write of those to the owner's address, under the id they have
 * there. They are never handed to the wrapped port, so the browser copy holds only the user's own projects.
 */
export class SharedProjectsAdapter
  implements
    SavedProjectsPersistencePort,
    ProjectPermissionPort,
    ProjectSharingPort,
    SharedProjectsPort
{
  /**
   * An entry stays after its share ends, so a later write still goes to the
   * owner's address and is answered there.
   */
  private readonly shared = new Map<string, SharedEntry>();
  private readonly owners = new Map<string, OwnerRecords>();

  constructor(
    private readonly own: SavedProjectsPersistencePort,
    private readonly grants: SharedGrants,
    private readonly recordsOf: (ownerId: string) => OwnerRecords,
    private readonly tenantIdSource: () => string | null = getActiveTenantId,
  ) {}

  sharedAccess(id: string): SharedAccess | null {
    return this.shared.get(id)?.access ?? null;
  }

  canDeleteProject(id: string): boolean {
    if (this.shared.has(id)) return false;
    return isProjectPermissionPort(this.own)
      ? this.own.canDeleteProject(id)
      : true;
  }

  projectSharing(id: string): ProjectSharing | null {
    if (this.shared.has(id)) return null;
    return isProjectSharingPort(this.own) ? this.own.projectSharing(id) : null;
  }

  /** Shared projects are listed beside the user's own, not an organisation's. */
  async loadProjects(): Promise<Result<SavedProject[], PersistenceError>> {
    const personal = this.tenantIdSource() === null;
    const own = await this.own.loadProjects();
    if (!own.success || !personal) return own;
    const shared = await this.loadShared(own.value);
    return { success: true, value: [...own.value, ...shared] };
  }

  private recordsFor(ownerId: string): OwnerRecords {
    const known = this.owners.get(ownerId);
    if (known) return known;
    const records = this.recordsOf(ownerId);
    this.owners.set(ownerId, records);
    return records;
  }

  private async loadShared(
    own: readonly SavedProject[],
  ): Promise<SavedProject[]> {
    const granted = await this.grants.listShared();
    if (!granted.success) return [];
    const ownerId = isRemoteOwnerPort(this.own)
      ? this.own.currentOwnerId()
      : null;
    const ownIds = new Set(own.map((project) => project.id));
    const loaded = await Promise.all(
      granted.value
        // A grant on the user's own project is listed once already.
        .filter(
          (grant) => grant.ownerId !== ownerId || !ownIds.has(grant.projectId),
        )
        .map((grant) => this.loadGranted(grant)),
    );
    return loaded.filter((project) => project !== null);
  }

  private async loadGranted(
    grant: SharedProjectGrant,
  ): Promise<SavedProject | null> {
    const records = this.recordsFor(grant.ownerId);
    const project = await records.loadProjectRecord(grant.projectId);
    if (!project.success) return null;
    const id = await listedId(grant.ownerId, grant.projectId);
    this.shared.set(id, {
      projectId: grant.projectId,
      access: grant.role,
      records,
    });
    return withId(project.value, id);
  }

  saveProjects(
    projects: SavedProject[],
  ): Promise<Result<void, PersistenceError>> {
    return this.own.saveProjects(
      projects.filter((project) => !this.shared.has(project.id)),
    );
  }

  createProjectRecord(
    project: SavedProject,
  ): Promise<Result<SavedProject, PersistenceError>> {
    return this.own.createProjectRecord(project);
  }

  async updateProjectRecord(
    id: string,
    updater: (project: SavedProject) => SavedProject,
  ): Promise<Result<SavedProject, PersistenceError>> {
    const entry = this.shared.get(id);
    if (!entry) return this.own.updateProjectRecord(id, updater);
    if (entry.access === "write") {
      return this.writeShared(id, entry, updater);
    }
    // An updater that changes nothing is a read, which a viewer may do.
    const stored = explain(
      await entry.records.loadProjectRecord(entry.projectId),
    );
    if (!stored.success) return stored;
    const current = withId(stored.value, id);
    return updater(current) === current
      ? { success: true, value: current }
      : refused(VIEW_ONLY_MESSAGE);
  }

  private async writeShared(
    id: string,
    entry: SharedEntry,
    updater: (project: SavedProject) => SavedProject,
  ): Promise<Result<SavedProject, PersistenceError>> {
    const written = explain(
      await entry.records.updateProjectRecord(entry.projectId, (stored) => {
        const current = withId(stored, id);
        const next = updater(current);
        // The same reference tells the owner's records to write nothing.
        return next === current ? stored : withId(next, entry.projectId);
      }),
    );
    return written.success
      ? { success: true, value: withId(written.value, id) }
      : written;
  }

  async deleteProjectRecord(
    id: string,
  ): Promise<Result<void, PersistenceError>> {
    if (this.shared.has(id)) return refused(SHARED_DELETE_MESSAGE);
    return this.own.deleteProjectRecord(id);
  }
}
