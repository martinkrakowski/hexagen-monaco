/**
 * The Grant check and the evidence for a tool that writes at once, without a
 * transaction to accept (docs/kernel/GRANT.md "Enforcement point").
 */
import type { GrantSignaturePort } from "../ports/out/grant-signature.port.js";
import type { TraceWritePort } from "../ports/out/trace-write.port.js";
import {
  checkGrantMode,
  checkGrantWindow,
  type Grant,
  type GrantCheck,
  type GrantDenialCode,
} from "./grant.js";
import {
  checkGrantProvenance,
  UNRECORDED_REFUSAL_NOTE,
} from "./grant-verification.js";
import { checkWriteAgainstGrant } from "./write-grant.js";

/** The most one text argument of a direct write may hold. */
export const MAX_TEXT_ARGUMENT_BYTES = 256 * 1024;

export interface DirectWriteDeps {
  readonly grantSignaturePort: GrantSignaturePort;
  readonly traceWritePort: TraceWritePort;
  readonly now: () => Date;
}

export interface DirectWriteRequest {
  readonly grant: Grant | undefined;
  readonly tool: string;
  /** What prompted the call, as the trace names it. */
  readonly goalId: string;
  /** Every file the call will write. */
  readonly paths: readonly string[];
  /** The call's arguments, digested into the trace. */
  readonly args: unknown;
  /** The agent the caller says it is, when it says. */
  readonly agentId?: unknown;
}

export interface DirectWriteRefusal {
  readonly allowed: false;
  readonly code:
    | GrantDenialCode
    | "grant_missing"
    | "invalid_argument"
    | "error";
  readonly reason: string;
  /** Set when the refusal left no record in the trace. */
  readonly trace_note?: string;
  /** Set when the refusal's own record could not be written. */
  readonly trace_write_error?: string;
}

export type DirectWriteResult<T> =
  | { readonly allowed: true; readonly output: T }
  | DirectWriteRefusal;

export type DirectWriteAuthorisation =
  | {
      readonly allowed: true;
      readonly grant: Grant;
      /** The instant the grant was checked at. */
      readonly time: string;
    }
  | DirectWriteRefusal;

/**
 * In order, each refusing before the next runs: the grant's signature, its
 * mode (`write`), its window, then the tool, every path and `max_files`. A
 * refusal is recorded here: before the grant is verified as a `grant_missing`
 * record, afterwards as a line naming the grant.
 */
export async function authoriseDirectWrite(
  request: DirectWriteRequest,
  deps: DirectWriteDeps,
): Promise<DirectWriteAuthorisation> {
  const at = deps.now();
  const time = at.toISOString();
  const provenance = await checkGrantProvenance(
    request.grant,
    deps.grantSignaturePort,
  );
  if (!provenance.allowed) {
    const traced = await deps.traceWritePort.appendGrantMissing({
      tool: request.tool,
      args: request.args,
      goal_id: request.goalId,
      reason: provenance.record,
      time,
    });
    return {
      allowed: false,
      code:
        provenance.record === "signature not verified"
          ? provenance.code
          : "grant_missing",
      reason: provenance.reason,
      ...(traced.success
        ? traced.value?.recorded === false
          ? { trace_note: UNRECORDED_REFUSAL_NOTE }
          : {}
        : { trace_write_error: traced.error.message }),
    };
  }

  const grant = provenance.grant;
  const check = checkVerifiedGrant(grant, request, at);
  if (check.allowed) return { allowed: true, grant, time };

  const traced = await deps.traceWritePort.appendLine({
    grant_id: grant.id,
    goal_id: request.goalId,
    tool_call: {
      name: request.tool,
      args: request.args,
      result: { halt_reason: check.code, reason: check.reason },
      time,
    },
    halt_reason: check.code,
    transaction_ids: [],
    started_at: time,
    ended_at: time,
  });
  return {
    allowed: false,
    code: check.code,
    reason: check.reason,
    ...(traced.success ? {} : { trace_write_error: traced.error.message }),
  };
}

function checkVerifiedGrant(
  grant: Grant,
  request: DirectWriteRequest,
  at: Date,
): GrantCheck {
  const mode = checkGrantMode(grant);
  if (!mode.allowed) {
    return {
      ...mode,
      reason: `Grant '${grant.id}' has mode '${grant.mode}'; tool '${request.tool}' writes at once and needs a 'write' grant`,
    };
  }
  const window = checkGrantWindow(grant, at);
  if (!window.allowed) return window;
  const scope = checkWriteAgainstGrant(grant, {
    tool: request.tool,
    paths: request.paths,
  });
  if (!scope.allowed) return scope;
  if (request.agentId !== undefined && request.agentId !== grant.agent) {
    return {
      allowed: false,
      code: "grant_denied",
      reason: `agent_id differs from the agent of grant '${grant.id}'`,
    };
  }
  return { allowed: true };
}

export interface GuardedWrite<T> {
  readonly grant: Grant | undefined;
  readonly tool: string;
  readonly featureId: string;
  /** Text arguments by name; an `undefined` one was not sent. */
  readonly text: Readonly<Record<string, unknown>>;
  readonly agentId?: unknown;
  /** Every file the write touches; throws on a feature id it does not accept. */
  readonly paths: () => readonly string[];
  readonly write: (grant: Grant) => Promise<T>;
  /** Why the write did not happen, when its output says so. */
  readonly failure: (output: T) => string | undefined;
}

function textProblem(
  text: Readonly<Record<string, unknown>>,
): string | undefined {
  const encoder = new TextEncoder();
  for (const [name, value] of Object.entries(text)) {
    if (typeof value !== "string") return `${name} must be a string`;
    if (encoder.encode(value).length > MAX_TEXT_ARGUMENT_BYTES) {
      return `${name} is larger than ${MAX_TEXT_ARGUMENT_BYTES} bytes`;
    }
  }
  return undefined;
}

/**
 * Checks the arguments and the grant, writes the evidence line, and only then
 * writes. A write that then fails adds an `error` line.
 */
export async function writeUnderGrant<T>(
  call: GuardedWrite<T>,
  deps: DirectWriteDeps,
): Promise<DirectWriteResult<T>> {
  const invalid = (reason: string): DirectWriteRefusal => ({
    allowed: false,
    code: "invalid_argument",
    reason,
  });
  let paths: readonly string[];
  try {
    paths = call.paths();
  } catch (error) {
    return invalid(error instanceof Error ? error.message : String(error));
  }
  const problem = textProblem(call.text);
  if (problem !== undefined) return invalid(problem);

  const args = { feature_id: call.featureId, ...call.text };
  const authorised = await authoriseDirectWrite(
    {
      grant: call.grant,
      tool: call.tool,
      goalId: call.featureId,
      paths,
      args,
      agentId: call.agentId,
    },
    deps,
  );
  if (!authorised.allowed) return authorised;
  const { grant, time } = authorised;

  const line = (
    haltReason: "completed" | "error",
    result: unknown,
    at: string,
  ) =>
    deps.traceWritePort.appendLine({
      grant_id: grant.id,
      goal_id: call.featureId,
      tool_call: { name: call.tool, args, result, time: at },
      halt_reason: haltReason,
      transaction_ids: [],
      started_at: at,
      ended_at: at,
    });

  const traced = await line(
    "completed",
    { halt_reason: "completed", paths },
    time,
  );
  if (!traced.success) {
    return {
      allowed: false,
      code: "error",
      reason: `trace evidence could not be written, so nothing was written: ${traced.error.message}`,
    };
  }

  // Best effort: the call is already reporting its failure.
  const traceError = async (reason: string): Promise<void> => {
    await line(
      "error",
      { halt_reason: "error", reason },
      deps.now().toISOString(),
    ).catch(() => undefined);
  };
  try {
    const output = await call.write(grant);
    const reason = call.failure(output);
    if (reason !== undefined) await traceError(reason);
    return { allowed: true, output };
  } catch (error) {
    await traceError(error instanceof Error ? error.message : String(error));
    throw error;
  }
}
