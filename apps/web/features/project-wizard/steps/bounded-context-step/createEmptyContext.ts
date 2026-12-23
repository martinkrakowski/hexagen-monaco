import { v4 as uuidv4 } from "uuid";
import {
  createBoundedContext,
  type BoundedContext,
  type ContextDefaults,
} from "@hexagen/project-configuration";

export type { ContextDefaults };

/**
 * A fresh BoundedContext with a new id. The starting values live in
 * `@hexagen/project-configuration`.
 */
export function createEmptyContext(
  defaults: ContextDefaults = {},
): BoundedContext {
  return createBoundedContext(uuidv4(), defaults);
}
