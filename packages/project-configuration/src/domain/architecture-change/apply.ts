import type { Result } from "@hexagen/shared";

import { getWorkspaceTemplate } from "../model/workspace-templates/workspace-templates.js";
import {
  ProjectSpecSchema,
  type BoundedContext,
  type PeerContextMapping,
  type ProjectSpec,
} from "../../schema.js";
import { ArchitectureProposalSchema, isInboundPort } from "./commands.js";
import type { ArchitectureCommand } from "./commands.js";
import {
  createBoundedContext,
  inheritedContextDefaults,
} from "./context-defaults.js";
import { slugifyContextName } from "./folder-name.js";
import {
  summarizeChanges,
  type ChangeEntry,
  type ChangeSummary,
} from "./summary.js";

export type ChangeErrorCode =
  | "invalid_proposal"
  | "unknown_context"
  | "ambiguous_context"
  | "name_exists"
  | "invalid_name"
  | "self_relation"
  | "forbidden_relation"
  | "invalid_id"
  | "not_found"
  | "invalid_project";

export interface ChangeError {
  code: ChangeErrorCode;
  message: string;
  /** Position of the refused command, when one command is at fault. */
  commandIndex?: number;
}

export interface AppliedChange {
  spec: ProjectSpec;
  summary: ChangeSummary;
}

/** A new context name becomes a folder and a package name. */
const PACKAGE_NAME_SEGMENT = /^[a-z0-9][a-z0-9-]*$/;
/**
 * The generator gives these another meaning: `web` and `api` are app package
 * names, `constructor` becomes a method name, and it treats `dist` as output or
 * ignores the rest in git. Names containing `shared` become the shared kernel.
 */
const RESERVED_NAME =
  /^(web|api|constructor|dist|coverage|test-results|playwright-report|blob-report)$/;
/** Item names become file names: no separators, dot prefixes or controls. */
const ITEM_NAME = /^[A-Za-z0-9][A-Za-z0-9 _-]*$/;

const ITEM_FIELDS = {
  entity: "coreDomainEntities",
  value_object: "valueObjects",
  domain_event: "domainEvents",
} as const;

class Refusal extends Error {
  constructor(
    readonly code: ChangeErrorCode,
    message: string,
  ) {
    super(message);
  }
}

function findContext(spec: ProjectSpec, name: string): BoundedContext {
  const found = spec.boundedContexts.filter((c) => c.name === name);
  if (found.length === 0) {
    throw new Refusal("unknown_context", `There is no context "${name}".`);
  }
  if (found.length > 1) {
    throw new Refusal(
      "ambiguous_context",
      `More than one context is named "${name}".`,
    );
  }
  // Relations hold ids, so a shared id would reach the other context's too.
  if (spec.boundedContexts.filter((c) => c.id === found[0].id).length > 1) {
    throw new Refusal(
      "ambiguous_context",
      `"${name}" shares its id with another context.`,
    );
  }
  return found[0];
}

function assertFree(
  name: string,
  taken: readonly string[],
  what: string,
  key: (name: string) => string,
): void {
  const wanted = key(name);
  const clash = taken.find((other) => key(other) === wanted);
  if (clash !== undefined) {
    throw new Refusal(
      "name_exists",
      `The ${what} "${clash}" already uses the name "${name}".`,
    );
  }
}

/** The folder form. A name with no ASCII letter or digit has none. */
const folderKey = (name: string) =>
  /[a-z0-9]/i.test(name) ? slugifyContextName(name) : name;

/**
 * Items compare as the generator names their files (`toPascalCaseIdentifier`:
 * only ASCII letters and digits kept, `Stub` before a digit), ignoring case for
 * file systems that do. A name with none of those is generated as `Stub`.
 */
const itemKey = (name: string) =>
  (name.replace(/[^a-z0-9]/gi, "") || "stub")
    .toLowerCase()
    .replace(/^(?=[0-9])/, "stub");

const externalKey = (name: string) => name.trim().toLowerCase();

function assertContextName(
  name: string,
  others: readonly BoundedContext[],
): void {
  if (!PACKAGE_NAME_SEGMENT.test(name)) {
    throw new Refusal(
      "invalid_name",
      `"${name}" is not a package name: use lowercase letters, digits and hyphens.`,
    );
  }
  if (RESERVED_NAME.test(folderKey(name)) || name.includes("shared")) {
    throw new Refusal("invalid_name", `"${name}" is reserved.`);
  }
  const names = others.map((c) => c.name);
  assertFree(name, names, "context", folderKey);
  // Strict templates give each context an app named `web-<context>`.
  const appOf = (context: string) => `web-${folderKey(context)}`;
  const clash = names.find(
    (other) => folderKey(other) === appOf(name) || appOf(other) === name,
  );
  if (clash !== undefined) {
    throw new Refusal(
      "name_exists",
      `"${name}" and "${clash}" would give two packages one name.`,
    );
  }
}

function byName(
  spec: ProjectSpec,
  mapping: PeerContextMapping,
): PeerContextMapping {
  const nameOf = (id: string) =>
    spec.boundedContexts.find((c) => c.id === id)?.name ?? id;
  return {
    ...mapping,
    consumerContext: nameOf(mapping.consumerContext),
    providerContext: nameOf(mapping.providerContext),
  };
}

const describeRelation = (m: PeerContextMapping) =>
  `${m.integrationPattern}, ${m.communicationBoundary}`;

/** Apply one command to `spec` in place, or throw a `Refusal`. */
function applyOne(
  spec: ProjectSpec,
  command: ArchitectureCommand,
  newId: () => string,
): ChangeEntry {
  const { type } = command;
  const entry = (
    target: string,
    before: string | null,
    after: string | null,
  ): ChangeEntry => ({ type, target, before, after });

  switch (command.type) {
    case "add_context": {
      assertContextName(command.name, spec.boundedContexts);
      const context = createBoundedContext(
        newId(),
        inheritedContextDefaults(spec.boundedContexts),
      );
      context.name = command.name;
      context.description = command.description ?? "";
      spec.boundedContexts.push(context);
      return entry(command.name, null, command.name);
    }
    case "rename_context": {
      // Relations hold context ids, so only the name itself changes.
      const context = findContext(spec, command.context);
      if (command.to === command.context) {
        throw new Refusal(
          "name_exists",
          `"${command.to}" is already its name.`,
        );
      }
      assertContextName(
        command.to,
        spec.boundedContexts.filter((c) => c !== context),
      );
      context.name = command.to;
      return entry(command.context, command.context, command.to);
    }
    case "describe_context": {
      const context = findContext(spec, command.context);
      const before = context.description ?? null;
      context.description = command.description;
      return entry(context.name, before, command.description);
    }
    case "remove_context": {
      const context = findContext(spec, command.context);
      const touches = (m: PeerContextMapping) =>
        m.consumerContext === context.id || m.providerContext === context.id;
      const removedRelations = spec.peerMappings
        .filter(touches)
        .map((m) => byName(spec, m));
      spec.peerMappings = spec.peerMappings.filter((m) => !touches(m));
      spec.boundedContexts.splice(spec.boundedContexts.indexOf(context), 1);
      return { ...entry(context.name, context.name, null), removedRelations };
    }
    case "add_item":
    case "remove_item": {
      const context = findContext(spec, command.context);
      const field = ITEM_FIELDS[command.kind];
      const items = context[field] ?? [];
      const target = `${context.name}: ${command.kind}`;
      if (command.type === "add_item") {
        if (!ITEM_NAME.test(command.name)) {
          throw new Refusal(
            "invalid_name",
            `"${command.name}" is not a usable name.`,
          );
        }
        // Entities and value objects share one barrel and its `index` file.
        const inBarrel = command.kind !== "domain_event";
        if (inBarrel && itemKey(command.name) === "index") {
          throw new Refusal("invalid_name", `"${command.name}" is reserved.`);
        }
        const taken = inBarrel
          ? [
              ...(context.coreDomainEntities ?? []),
              ...(context.valueObjects ?? []),
            ]
          : items;
        assertFree(command.name, taken, "item", itemKey);
        context[field] = [...items, command.name];
        return entry(target, null, command.name);
      }
      if (!items.includes(command.name)) {
        throw new Refusal(
          "not_found",
          `"${context.name}" has no ${command.kind} "${command.name}".`,
        );
      }
      context[field] = items.filter((item) => item !== command.name);
      return entry(target, command.name, null);
    }
    case "add_port":
    case "remove_port": {
      const context = findContext(spec, command.context);
      const config = context.portConfiguration;
      const inbound: readonly string[] = config?.inboundPorts ?? [];
      const outbound: readonly string[] = config?.outboundPorts ?? [];
      const present =
        inbound.includes(command.port) || outbound.includes(command.port);
      const adding = command.type === "add_port";
      if (adding === present) {
        throw new Refusal(
          adding ? "name_exists" : "not_found",
          `"${context.name}" ${adding ? "already has" : "has no"} port "${command.port}".`,
        );
      }
      // The command schema fixes which side each value belongs to.
      const side = isInboundPort(command.port)
        ? "inboundPorts"
        : "outboundPorts";
      const values: readonly string[] = config?.[side] ?? [];
      context.portConfiguration = {
        ...config,
        [side]: adding
          ? [...values, command.port]
          : values.filter((v) => v !== command.port),
      };
      return entry(
        context.name,
        adding ? null : command.port,
        adding ? command.port : null,
      );
    }
    case "add_relation":
    case "remove_relation": {
      const consumer = findContext(spec, command.consumer);
      const provider = findContext(spec, command.provider);
      const target = `${consumer.name} → ${provider.name}`;
      const samePair = (m: PeerContextMapping) =>
        m.consumerContext === consumer.id && m.providerContext === provider.id;
      const existing = spec.peerMappings.filter(samePair);
      if (command.type === "add_relation") {
        if (consumer === provider) {
          throw new Refusal(
            "self_relation",
            `"${consumer.name}" cannot relate to itself.`,
          );
        }
        if (existing.length > 0) {
          throw new Refusal("name_exists", `${target} already exists.`);
        }
        // The wizard offers no in-process boundary under a strict template.
        const template = getWorkspaceTemplate(
          spec.governance?.workspaceTemplate ?? "modular-monolith",
        );
        if (
          command.communicationBoundary === "in-process" &&
          template?.rules.strictness === "strict"
        ) {
          throw new Refusal(
            "forbidden_relation",
            `The ${template.id} template needs a networked relation.`,
          );
        }
        const mapping: PeerContextMapping = {
          consumerContext: consumer.id,
          providerContext: provider.id,
          integrationPattern: command.integrationPattern,
          communicationBoundary: command.communicationBoundary,
        };
        spec.peerMappings.push(mapping);
        return entry(target, null, describeRelation(mapping));
      }
      if (existing.length === 0) {
        throw new Refusal("not_found", `There is no relation ${target}.`);
      }
      // A pair stored twice goes as a whole, and each copy is listed.
      spec.peerMappings = spec.peerMappings.filter((m) => !samePair(m));
      return {
        ...entry(target, describeRelation(existing[0]), null),
        removedRelations: existing.map((m) => byName(spec, m)),
      };
    }
    case "add_external_context": {
      assertFree(
        command.name,
        spec.externalContexts.map((c) => c.name),
        "external context",
        externalKey,
      );
      spec.externalContexts.push({
        id: newId(),
        name: command.name,
        relationshipType: command.relationshipType,
        ...(command.isEventDriven === undefined
          ? {}
          : { isEventDriven: command.isEventDriven }),
      });
      return entry(command.name, null, command.relationshipType);
    }
    case "remove_external_context": {
      const index = spec.externalContexts.findIndex(
        (c) => c.name === command.name,
      );
      if (index < 0) {
        throw new Refusal(
          "not_found",
          `There is no external context "${command.name}".`,
        );
      }
      if (
        spec.externalContexts.some(
          (c, i) => i > index && c.name === command.name,
        )
      ) {
        throw new Refusal(
          "ambiguous_context",
          `More than one external context is named "${command.name}".`,
        );
      }
      const [removed] = spec.externalContexts.splice(index, 1);
      return entry(command.name, removed.relationshipType, null);
    }
  }
}

/** Why `value` is not a project, or `undefined` when it is one. */
function projectError(value: unknown): ChangeError | undefined {
  const checked = ProjectSpecSchema.safeParse(value);
  if (checked.success) return undefined;
  const issue = checked.error.issues[0];
  return {
    code: "invalid_project",
    message: `${issue.path.join(".") || "project"}: ${issue.message}`,
  };
}

/** `newId`, refusing an id that is empty or was ever used in this project. */
function uniqueIds(spec: ProjectSpec, newId: () => string): () => string {
  const used = new Set([
    ...spec.boundedContexts.map((c) => c.id),
    ...spec.externalContexts.map((c) => c.id),
    ...spec.peerMappings.flatMap((m) => [m.consumerContext, m.providerContext]),
  ]);
  return () => {
    const id = newId();
    if (!id || used.has(id)) {
      throw new Refusal("invalid_id", `"${id}" cannot be used as a new id.`);
    }
    used.add(id);
    return id;
  };
}

/**
 * Applies the commands one after another. The caller gets back an edited clone
 * that satisfies `ProjectSpecSchema`, or only the reason for the first failure;
 * `spec` itself is not written to. The clone is returned rather than the
 * schema's parse of it, so whatever no command touches keeps its stored form.
 */
export function applyCommands(
  spec: ProjectSpec,
  commands: readonly ArchitectureCommand[],
  newId: () => string,
): Result<AppliedChange, ChangeError> {
  const refuse = (error: ChangeError) => ({ success: false as const, error });

  const proposal = ArchitectureProposalSchema.safeParse(commands);
  if (!proposal.success) {
    const issue = proposal.error.issues[0];
    const [index] = issue.path;
    return refuse({
      code: "invalid_proposal",
      message: `${issue.path.join(".") || "proposal"}: ${issue.message}`,
      ...(typeof index === "number" ? { commandIndex: index } : {}),
    });
  }

  const inputError = projectError(spec);
  if (inputError) return refuse(inputError);

  const next = structuredClone(spec);
  next.boundedContexts ??= [];
  next.externalContexts ??= [];
  next.peerMappings ??= [];
  const takeId = uniqueIds(next, newId);

  const changes: ChangeEntry[] = [];
  for (const [commandIndex, command] of proposal.data.entries()) {
    try {
      changes.push(applyOne(next, command, takeId));
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return refuse({
        code: error.code,
        message: error.message,
        commandIndex,
      });
    }
  }

  const resultError = projectError(next);
  if (resultError) return refuse(resultError);

  return {
    success: true,
    value: { spec: next, summary: summarizeChanges(changes, spec, next) },
  };
}
