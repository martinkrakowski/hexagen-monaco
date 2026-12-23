import {
  writeUnderGrant,
  type DirectWriteResult,
} from "../kernel/authorise-direct-write.js";
import type {
  InitializeFeatureWorktreeToolPort,
  InitializeFeatureWorktreeToolInput,
} from "../ports/in/feature-report-tools.port.js";
import type { GrantSignaturePort } from "../ports/out/grant-signature.port.js";
import type {
  ReportGovernancePort,
  InitializeFeatureWorktreeOutput,
} from "../ports/out/report-governance.port.js";
import type { TraceWritePort } from "../ports/out/trace-write.port.js";

export const INITIALIZE_FEATURE_WORKTREE_TOOL =
  "hexagen_initialize_feature_worktree";

export class InitializeFeatureWorktreeToolUseCase implements InitializeFeatureWorktreeToolPort {
  constructor(
    private readonly port: ReportGovernancePort,
    private readonly traceWritePort: TraceWritePort,
    private readonly grantSignaturePort: GrantSignaturePort,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute(
    input: InitializeFeatureWorktreeToolInput,
  ): Promise<DirectWriteResult<InitializeFeatureWorktreeOutput>> {
    return writeUnderGrant(
      {
        grant: input.grant,
        tool: INITIALIZE_FEATURE_WORKTREE_TOOL,
        featureId: input.featureId,
        text: {},
        paths: () => this.port.plannedWrites("initialize", input.featureId),
        write: () =>
          this.port.initializeFeatureWorktree({ featureId: input.featureId }),
        failure: () => undefined,
      },
      {
        traceWritePort: this.traceWritePort,
        grantSignaturePort: this.grantSignaturePort,
        now: this.now,
      },
    );
  }
}
