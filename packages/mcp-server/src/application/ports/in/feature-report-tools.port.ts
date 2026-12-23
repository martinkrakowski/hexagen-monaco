import type { DirectWriteResult } from "../../kernel/authorise-direct-write.js";
import type { Grant } from "../../kernel/grant.js";
import type {
  InitializeFeatureWorktreeInput,
  InitializeFeatureWorktreeOutput,
  LogAgentRemediationOutput,
  SubmitArchitecturalSpecInput,
  SubmitArchitecturalSpecOutput,
} from "../out/report-governance.port.js";

/**
 * Inbound (driving) ports per ADR-0048 for the three feature-report tools. Each
 * writes at once, so each call carries the Grant that allows it.
 */
export type InitializeFeatureWorktreeToolInput =
  InitializeFeatureWorktreeInput & { readonly grant?: Grant };

export type SubmitArchitecturalSpecToolInput = SubmitArchitecturalSpecInput & {
  readonly grant?: Grant;
};

export interface LogAgentRemediationToolInput {
  featureId: string;
  /** When sent it must equal the grant's `agent`, which is what is recorded. */
  agentId?: string;
  remediationContent: string;
  readonly grant?: Grant;
}

export interface InitializeFeatureWorktreeToolPort {
  execute(
    input: InitializeFeatureWorktreeToolInput,
  ): Promise<DirectWriteResult<InitializeFeatureWorktreeOutput>>;
}

export interface SubmitArchitecturalSpecToolPort {
  execute(
    input: SubmitArchitecturalSpecToolInput,
  ): Promise<DirectWriteResult<SubmitArchitecturalSpecOutput>>;
}

export interface LogAgentRemediationToolPort {
  execute(
    input: LogAgentRemediationToolInput,
  ): Promise<DirectWriteResult<LogAgentRemediationOutput>>;
}
