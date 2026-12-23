import {
  writeUnderGrant,
  type DirectWriteResult,
} from "../kernel/authorise-direct-write.js";
import type {
  SubmitArchitecturalSpecToolPort,
  SubmitArchitecturalSpecToolInput,
} from "../ports/in/feature-report-tools.port.js";
import type { GrantSignaturePort } from "../ports/out/grant-signature.port.js";
import type {
  ReportGovernancePort,
  SubmitArchitecturalSpecOutput,
} from "../ports/out/report-governance.port.js";
import type { TraceWritePort } from "../ports/out/trace-write.port.js";

export const SUBMIT_ARCHITECTURAL_SPEC_TOOL =
  "hexagen_submit_architectural_spec";

export class SubmitArchitecturalSpecToolUseCase implements SubmitArchitecturalSpecToolPort {
  constructor(
    private readonly port: ReportGovernancePort,
    private readonly traceWritePort: TraceWritePort,
    private readonly grantSignaturePort: GrantSignaturePort,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute(
    input: SubmitArchitecturalSpecToolInput,
  ): Promise<DirectWriteResult<SubmitArchitecturalSpecOutput>> {
    return writeUnderGrant(
      {
        grant: input.grant,
        tool: SUBMIT_ARCHITECTURAL_SPEC_TOOL,
        featureId: input.featureId,
        text: { spec_content: input.specContent },
        paths: () => this.port.plannedWrites("spec", input.featureId),
        write: () =>
          this.port.submitArchitecturalSpec({
            featureId: input.featureId,
            specContent: input.specContent,
          }),
        failure: (output) =>
          output.success ? undefined : (output.error ?? "not submitted"),
      },
      {
        traceWritePort: this.traceWritePort,
        grantSignaturePort: this.grantSignaturePort,
        now: this.now,
      },
    );
  }
}
