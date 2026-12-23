#!/usr/bin/env node
/**
 * scripts/check-typecheck-test-coverage.mjs
 *
 * Fails when a workspace with tests is silently left out of
 * `turbo run typecheck:test`, or runs it over a config that misses its tests.
 *
 * Exit codes: 0 compliant · 1 drift · 2 the check could not run.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { checkTypecheckTestCoverage } from "./lib/typecheck-test-coverage.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Workspaces excused today. Shrink this list; do not grow it. */
const EXCEPTIONS = [];

const { code, lines } = checkTypecheckTestCoverage(ROOT, EXCEPTIONS);
for (const line of lines) (code === 0 ? console.log : console.error)(line);
process.exit(code);
