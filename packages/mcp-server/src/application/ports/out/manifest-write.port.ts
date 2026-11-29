import type { BoundedContextType, Result } from "@hexagen/shared";

export interface AddDependencyCommand {
  sourceModule: string;
  targetModule: string;
}

export interface RegisterBoundedContextCommand {
  name: string;
  type?: BoundedContextType;
  description?: string;
}

export interface RegisterPortCommand {
  contextName: string;
  portName: string;
  direction: "in" | "out";
}

export interface RegisterAdapterCommand {
  contextName: string;
  adapterName: string;
  portName: string;
}

export interface RemovePortCommand {
  contextName: string;
  portName: string;
  direction: "in" | "out";
}

export interface RemoveAdapterCommand {
  contextName: string;
  adapterName: string;
  portName: string;
}

export interface RemoveDependencyCommand {
  sourceModule: string;
  targetModule: string;
}

export interface RemoveContextCommand {
  contextName: string;
}

export interface ManifestWritePort {
  validateDependency(
    command: AddDependencyCommand,
  ): Promise<Result<{ valid: boolean; errors: string[] }>>;
  addDependency(
    command: AddDependencyCommand,
  ): Promise<Result<{ updated: boolean }>>;
  registerBoundedContext(
    command: RegisterBoundedContextCommand,
  ): Promise<Result<{ registered: boolean; alreadyExisted: boolean }>>;
  registerPort(
    command: RegisterPortCommand,
  ): Promise<Result<{ registered: boolean }>>;
  registerAdapter(
    command: RegisterAdapterCommand,
  ): Promise<Result<{ registered: boolean }>>;
  removePort(command: RemovePortCommand): Promise<Result<{ removed: boolean }>>;
  removeAdapter(
    command: RemoveAdapterCommand,
  ): Promise<Result<{ removed: boolean }>>;
  removeDependency(
    command: RemoveDependencyCommand,
  ): Promise<Result<{ removed: boolean }>>;
  removeContext(
    command: RemoveContextCommand,
  ): Promise<Result<{ removed: boolean }>>;
  // Optional read-only checks: they run the same validation and manifest
  // reads as the matching remove* methods but never write. Optional so
  // existing test doubles keep satisfying the interface.
  validateRemovePort?(
    command: RemovePortCommand,
  ): Promise<
    Result<{ valid: boolean; wouldRemove: boolean; errors: string[] }>
  >;
  validateRemoveAdapter?(
    command: RemoveAdapterCommand,
  ): Promise<Result<{ valid: boolean; errors: string[] }>>;
  validateRemoveDependency?(
    command: RemoveDependencyCommand,
  ): Promise<Result<{ valid: boolean; errors: string[] }>>;
}
