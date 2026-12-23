import {
  writeUnderGrant,
  type DirectWriteResult,
} from "../kernel/authorise-direct-write.js";
import type {
  LogAgentRemediationToolPort,
  LogAgentRemediationToolInput,
} from "../ports/in/feature-report-tools.port.js";
import type { GrantSignaturePort } from "../ports/out/grant-signature.port.js";
import type {
  ReportGovernancePort,
  LogAgentRemediationOutput,
} from "../ports/out/report-governance.port.js";
import type { TraceWritePort } from "../ports/out/trace-write.port.js";

export const LOG_AGENT_REMEDIATION_TOOL = "hexagen_log_agent_remediation";

export class LogAgentRemediationToolUseCase implements LogAgentRemediationToolPort {
  constructor(
    private readonly port: ReportGovernancePort,
    private readonly traceWritePort: TraceWritePort,
    private readonly grantSignaturePort: GrantSignaturePort,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute(
    input: LogAgentRemediationToolInput,
  ): Promise<DirectWriteResult<LogAgentRemediationOutput>> {
    return writeUnderGrant(
      {
        grant: input.grant,
        tool: LOG_AGENT_REMEDIATION_TOOL,
        featureId: input.featureId,
        text: {
          remediation_content: input.remediationContent,
          ...(input.agentId === undefined ? {} : { agent_id: input.agentId }),
        },
        agentId: input.agentId,
        paths: () => this.port.plannedWrites("remediation", input.featureId),
        write: (grant) =>
          this.port.logAgentRemediation({
            featureId: input.featureId,
            agentId: grant.agent,
            remediationContent: input.remediationContent,
          }),
        failure: (output) =>
          output.logged ? undefined : (output.error ?? "not logged"),
      },
      {
        traceWritePort: this.traceWritePort,
        grantSignaturePort: this.grantSignaturePort,
        now: this.now,
      },
    );
  }
}
