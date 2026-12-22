export interface ESLintConfig {
  extends?: string[];
  rules?: Record<string, unknown>;
}

export interface TSConfigCompilerOptions {
  target?: string;
  lib?: string[];
  module?: string;
  moduleResolution?: string;
  strict?: boolean;
  esModuleInterop?: boolean;
  skipLibCheck?: boolean;
  forceConsistentCasingInFileNames?: boolean;
  composite?: boolean;
  baseUrl?: string;
  resolveJsonModule?: boolean;
  isolatedModules?: boolean;
  jsx?: string;
  declaration?: boolean;
  declarationMap?: boolean;
  emitDeclarationOnly?: boolean;
  rootDir?: string;
  outDir?: string;
  tsBuildInfoFile?: string;
  paths?: Record<string, string[]>;
}

export interface TSConfigRoot {
  compilerOptions?: TSConfigCompilerOptions;
  include?: string[];
  exclude?: string[];
  references?: Array<{ path: string }>;
}

export interface TsConfigTemplate {
  extends?: string;
  compilerOptions?: Record<string, unknown>;
  include?: string[];
  exclude?: string[];
  references?: Array<{ path: string }>;
}

export interface FileTemplate {
  template?: string;
}

export type EslintConfig = FileTemplate;

export interface WorkspaceDefaults {
  tsConfig?: TsConfigTemplate;
  packageJson?: Record<string, unknown>;
  eslint?: EslintConfig;
}

export interface TurboPipeline {
  dependsOn?: string[];
  outputs?: string[];
  // Turbo 2's other task-level array fields (turbo.json schema). Not wired
  // into any generator logic here — declared so a manifest task carrying one
  // is spread through `{ ...task }` (root-files.ts buildTurboContentFromConfig)
  // as a KNOWN field, matching TURBO_COLLAPSIBLE_ARRAY_FIELDS there.
  inputs?: string[];
  env?: string[];
  passThroughEnv?: string[];
  cache?: boolean;
  persistent?: boolean;
}

export interface TurboConfig {
  globalDependencies?: string[];
  pipeline?: Record<string, TurboPipeline>;
  // Turbo's own agent-guidance opt-out (`agentGuidance`), top level in
  // turbo.json — emitted as `false` by default (root-files.ts
  // buildTurboContentFromConfig, BUILTIN_TURBO_TEMPLATE). Declared so a
  // manifest can override the default explicitly; the key only exists in
  // turbo >= 2.11.5, which is the floor the built-in package.json template
  // pins.
  agentGuidance?: boolean;
}

export interface MonorepoRoot {
  hoistDevDependencies?: boolean;
  noInternalDeps?: boolean;
}

export interface RootFilesConfig {
  packageJson?: FileTemplate;
  tsConfig?: FileTemplate;
  turbo?: FileTemplate;
  gitignore?: FileTemplate;
  yarnrc?: FileTemplate;
  setup?: FileTemplate;
  prettierrc?: FileTemplate;
}

export interface ArchInvariantsConfig {
  layerRules?: FileTemplate;
  linterConfig?: FileTemplate;
  generatorConfig?: FileTemplate;
}

export interface MonorepoConfig {
  packageManager?: string;
  /**
   * `license` for generated package.json files (an SPDX expression,
   * `UNLICENSED`, or `SEE LICENSE IN <file>`). Absent = no `license` field.
   */
  license?: string;
  linker?: string;
  buildTool?: string;
  workspaces?: string[];
  root?: MonorepoRoot;
  eslint?: ESLintConfig;
  tsConfigRootFile?: string;
  tsConfigRoot?: TSConfigRoot;
  workspaceDefaults?: WorkspaceDefaults;
  turboConfig?: TurboConfig;
  rootFiles?: RootFilesConfig;
  archInvariants?: ArchInvariantsConfig;
}
