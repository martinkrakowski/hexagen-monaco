import { z } from "zod";

import {
  ExternalContextSchema,
  PeerContextMappingSchema,
  PortConfigurationSchema,
} from "../../schema.js";

export const MAX_COMMANDS = 40;
export const MAX_NAME_LENGTH = 64;
export const MAX_DESCRIPTION_LENGTH = 500;

// The length limit is for names being created; any stored name stays usable.
const name = z.string().min(1).max(MAX_NAME_LENGTH);
const ref = z.string().min(1);
const description = z.string().max(MAX_DESCRIPTION_LENGTH);
const itemKind = z.enum(["entity", "value_object", "domain_event"]);
// Inbound and outbound values do not overlap, so the value names the side.
const inboundPort =
  PortConfigurationSchema.shape.inboundPorts.removeDefault().element;
const port = z.union([
  inboundPort,
  PortConfigurationSchema.shape.outboundPorts.removeDefault().element,
]);

export function isInboundPort(value: string): boolean {
  return inboundPort.safeParse(value).success;
}

function command<T extends string, S extends z.ZodRawShape>(type: T, shape: S) {
  return z.object({ type: z.literal(type), ...shape }).strict();
}

/** Commands refer to contexts by name, so one can use a context just added. */
export const ArchitectureCommandSchema = z.discriminatedUnion("type", [
  command("add_context", { name, description: description.optional() }),
  command("rename_context", { context: ref, to: name }),
  command("describe_context", { context: ref, description }),
  command("remove_context", { context: ref }),
  command("add_item", { context: ref, kind: itemKind, name }),
  command("remove_item", { context: ref, kind: itemKind, name: ref }),
  command("add_port", { context: ref, port }),
  command("remove_port", { context: ref, port }),
  command("add_relation", {
    consumer: ref,
    provider: ref,
    integrationPattern: PeerContextMappingSchema.shape.integrationPattern,
    communicationBoundary: PeerContextMappingSchema.shape.communicationBoundary,
  }),
  command("remove_relation", { consumer: ref, provider: ref }),
  command("add_external_context", {
    name,
    relationshipType: ExternalContextSchema.shape.relationshipType,
    isEventDriven: z.boolean().optional(),
  }),
  command("remove_external_context", { name: ref }),
]);

export const ArchitectureProposalSchema = z
  .array(ArchitectureCommandSchema)
  .min(1)
  .max(MAX_COMMANDS);

export type ArchitectureCommand = z.infer<typeof ArchitectureCommandSchema>;
export type ArchitectureCommandType = ArchitectureCommand["type"];
