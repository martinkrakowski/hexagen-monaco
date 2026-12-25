// {toolchainVersion} is the engine's OWN version (resolveToolchainVersion,
// PR-A3 RCA #1) — the scaffold and the pins it emits are the same code
// generation by construction. Never hardcode a version here: the previous
// hardcoded pin survived two co-releases (0.4 → 0.6) and had consumers
// installing a stale toolchain. (A test sweeps generators/ for the old
// literal — prose included, which is why this comment spells it obliquely.)
// Manifest-supplied packageJson templates may use the same placeholder.
//
// `"turbo": "^2.11.5"` is a FLOOR, not a toolchain pin, and it must stay in
// step with the `agentGuidance` key BUILTIN_TURBO_TEMPLATE emits below.
// turbo 2.11.5 is the first 2.x whose schema.json carries `agentGuidance`
// (absent from 2.10.0 and 2.11.0); from that version on, when turbo detects an
// AI agent (`AI_AGENT`/`CLAUDECODE`) it appends a
// `<!-- BEGIN:turborepo-agent-rules -->` block to the repo-root AGENTS.md on
// every repo-scoped command, and re-adds it if removed. In a generated project
// that dirties a tree the generator owns, and `sync --check` then reports the
// edited AGENTS.md. `"agentGuidance": false` is the documented opt-out, so the
// two must not drift: a wider floor is safe, a narrower one pairs the key with
// a turbo that would reject it.
const BUILTIN_PACKAGE_JSON_TEMPLATE = `{
  "name": "{system}",
  "private": true,
  "type": "module",
  "packageManager": "{packageManager}",
  "workspaces": {workspaces},
  "scripts": {
    "build": "turbo build",
    "dev": "turbo dev",
    "lint": "turbo lint",
    "typecheck": "turbo typecheck",
    "test": "turbo test",
    "clean": "turbo clean",
    "sync": "hexagen sync --trust",
    "sync:dry": "hexagen sync --dry-run",
    "sync:force": "hexagen sync --force --trust",
    "sync:check": "hexagen sync --check",
    "lint:arch": "hexagen arch validate",
    "templates:add": "hexagen add",
    "templates:validate": "hexagen validate-templates",
    "format": "prettier --write \\"**/*.{ts,tsx}\\""
  },
  "devDependencies": {
    "turbo": "^2.11.5",
    "typescript": "^5.5.4",
    "eslint": "^9.0.0",
    "prettier": "^3.0.0",
    "@hexagen-monaco/sync": "^{toolchainVersion}",
    "@hexagen-monaco/arch-linter": "^{toolchainVersion}"
  }
}
`;

const BUILTIN_TSCONFIG_BASE_TEMPLATE = `{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "skipLibCheck": true,
    "composite": true,
    "declaration": true,
    "emitDeclarationOnly": true,
    "paths": {
      "@{scope}/*": ["./packages/*/src/index.ts"]
    }
  }
}
`;

// `agentGuidance: false` opts the generated project out of turbo >=2.11.5's
// automatic AI-agent rules block (see the `turbo` floor above for the full
// story). A manifest may override it explicitly through
// `monorepo.turboConfig.agentGuidance`; root-files.ts
// (buildTurboContentFromConfig) is the other half of that contract and emits
// the same default on the structured path, so a project with a `turboConfig`
// gets the opt-out too. An author-supplied `rootFiles.turbo.template` is a
// full-file override and stays verbatim — its author owns the key.
const BUILTIN_TURBO_TEMPLATE = `{
  "$schema": "https://turbo.build/schema.json",
  "agentGuidance": false,
  "tasks": {
    "build": {
      "dependsOn": ["^build"],
      "outputs": ["dist/**"]
    },
    "dev": {
      "cache": false,
      "persistent": true
    },
    "lint": {
      "dependsOn": ["^build"]
    },
    "typecheck": {
      "dependsOn": ["^build"],
      "outputs": [],
      "cache": true
    },
    "test": {
      "dependsOn": ["^build"]
    }
  }
}
`;

// Every rule here applies to projects whose contexts and folders we cannot know,
// so a common word (`build`, `out`, `data`) is always anchored: an unanchored
// one hides a source folder of that name at any depth. Files that teams commit
// on purpose are left out: `.npmrc`, `.crt` certificates, shared `.vscode`
// settings. `.pem` is ignored although it can hold a public certificate, because
// the name does not tell it from a private key; a project re-includes its own.
const BUILTIN_GITIGNORE_TEMPLATE = `# Dependencies
node_modules/
.pnp.*
.yarn/*
!.yarn/patches
!.yarn/plugins
!.yarn/releases
!.yarn/sdks
!.yarn/versions

# Build output
dist/
/build/
apps/*/build/
packages/*/build/
.turbo/
.next/
.nitro/
.output/
.vercel/
next-env.d.ts
*.tsbuildinfo
*.tgz

# Failed/partial tsc runs can leave vitest.config declaration artifacts at
# package roots (F20) — build noise, never source; keep them out of git status.
packages/*/vitest.config.d.ts
packages/*/vitest.config.d.ts.map

# Next.js static export — anchored to apps so a bare \`out/\` can't shadow a
# bounded context's hexagonal \`src/application/ports/out/\` source (which a
# pattern without a leading path matches at any depth).
apps/*/out/

# Test / coverage
coverage/
.nyc_output/
*.lcov
test-results/
playwright-report/
blob-report/

# Tool caches
.cache/
.eslintcache
.stylelintcache

# Environment
.env
.env.*
!.env.example
# Add-on templates ship additional committed examples (.env.bullmq.example,
# .env.rate-limit.example, …) that \`.env.*\` would otherwise swallow — without
# this re-include \`git add -A\` stages only 1 of N example files (F3).
!.env.*.example

# Private keys and credential files
*.pem
*.key
*.p8
*.p12
*.pfx
*.jks
*.keystore
id_rsa
id_ecdsa
id_ed25519
credentials.json
service-account*.json
.netrc
.hexagen/grant-signing.key

# Local databases and runtime data
*.sqlite
*.sqlite-*
*.sqlite3
*.sqlite3-*
*.db
*.db-*
/.data/
apps/*/.data/

# Logs, editors & OS
*.log
.idea/
.vscode/*
!.vscode/settings.json
!.vscode/extensions.json
!.vscode/launch.json
!.vscode/tasks.json
*.swp
.DS_Store
Thumbs.db

# Hexagen run report
SYNC-MIGRATION-REPORT.md

# Git worktrees and personal agent settings
.worktrees/
.claude/settings.local.json
.claude/worktrees/
CLAUDE.local.md
`;

const BUILTIN_YARNRC_TEMPLATE = `# Generated by hexagen. Corepack reads \`packageManager\` in package.json to
# select the Yarn version; the node-modules linker keeps installs conventional.
nodeLinker: node-modules
`;

// First-push bootstrap doc. {packageManager} is the manifest's package manager
// (e.g. yarn@4.12.0). One-time — see the note about deleting it after setup.
const BUILTIN_SETUP_MD_TEMPLATE = `# Setup

This project was scaffolded by hexagen. Before your first push:

\`\`\`bash
corepack enable                 # activate the pinned package manager
yarn install                    # resolves dependencies, writes yarn.lock
git add yarn.lock && git commit -m "chore: add lockfile"
git push
\`\`\`

Once \`yarn.lock\` is committed, you can switch CI to a reproducible install by
adding \`--immutable\` to the \`yarn install\` step in
\`.github/workflows/ci.yml\` (npm: \`npm ci\`; pnpm: \`pnpm install --frozen-lockfile\`).

**Notes**

- CI reads your package-manager version from \`package.json\` (\`packageManager\`)
  via Corepack, so bumping it stays in sync automatically — nothing to edit in
  \`ci.yml\`.
- **This file is a one-time bootstrap doc — delete it after your first push.**
  Its pre-lockfile guidance goes stale once \`yarn.lock\` is committed. (Run
  \`hexagen sync\` won't bring it back — it's a protected root file.)
`;

// Prettier config for the format script above (`root-file-templates.ts:28`).
// Without this, `prettier --write` reformats to Prettier's own defaults on
// first run and buries real changes under whole-file churn (the defect this
// file exists to close). Values chosen are Prettier 3's own defaults —
// pinned explicitly, not to change behavior today, but so a future Prettier
// major version bump can't silently reformat the whole generated tree out
// from under a project that never opted in. `printWidth`/`tabWidth` are
// pinned for the same reason AND because root-files.ts's own array-collapsing
// and indentation read them back off this exact content (see
// resolveEffectivePrettierOptions there) — an override that changes them
// is still honored (that function has its own defaults-only fallback), but
// pinning here means the common case needs no override at all. `md` is
// deliberately excluded from the emitted `format` script's glob (see the
// script above): a Markdown formatter rewraps hand-wrapped prose (planning
// docs, AGENTS.md) into an unreviewable diff; a project can opt prose back
// in deliberately.
const BUILTIN_PRETTIERRC_TEMPLATE = `{
  "semi": true,
  "singleQuote": false,
  "trailingComma": "all",
  "printWidth": 80,
  "tabWidth": 2,
  "arrowParens": "always",
  "endOfLine": "lf",
  "objectWrap": "preserve"
}
`;

export {
  BUILTIN_PACKAGE_JSON_TEMPLATE,
  BUILTIN_TSCONFIG_BASE_TEMPLATE,
  BUILTIN_TURBO_TEMPLATE,
  BUILTIN_GITIGNORE_TEMPLATE,
  BUILTIN_YARNRC_TEMPLATE,
  BUILTIN_SETUP_MD_TEMPLATE,
  BUILTIN_PRETTIERRC_TEMPLATE,
};
