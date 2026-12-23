"use client";

import { useCallback, useId, useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, ArrowRight, PlugZap } from "lucide-react";
import { Button, Spinner } from "@hexagen/ui";
import { ProjectsShellWithFreeTier } from "@/ProjectsShellWithFreeTier";
import { EmptyState } from "@/primitives/EmptyState";
import { MAX_PROJECT_NAME_CHARS } from "@/lib/project-scan/limits";
import type { ProjectScanResponse } from "@/lib/project-scan/types";
import {
  deriveStateFromEvent,
  type BrownfieldBlockReason,
  type BrownfieldFlowEvent,
  type BrownfieldFlowState,
  type BrownfieldFlowViewState,
} from "../BrownfieldFlow/types";
import { deriveScanId } from "../BrownfieldFlow/scan-artifacts";
import { readScanFindings } from "../FindingsReview/baseline-draft";
import {
  isRatificationState,
  RatificationScreens,
} from "../Ratification/RatificationScreens";
import { RepoEntryView } from "../RepoEntry/RepoEntryView";
import {
  describeSubmitBlocker,
  readRepoInput,
  suggestProjectName,
  toRepoReference,
} from "../RepoEntry/repo-input";
import { ScanProgressView } from "./ScanProgressView";
import {
  collectLogLines,
  describeUnavailable,
  summarizeScanRun,
} from "./scan-stream";
import { useGithubScan } from "./useGithubScan";

/**
 * S2 boundary component — Tier B, "scan a public GitHub repository"
 * (F-16, packet BF-5.3).
 *
 * The only file in the packet that talks to the router, the network (through
 * `useGithubScan`) or the state machine. `RepoEntryView` and `ScanProgressView`
 * are pure; `repo-input.ts` and `scan-stream.ts` are pure; this composes them.
 * Same split as `BrownfieldImportPage` (S1) and the S3/S4/S5 screens.
 *
 * ## Arriving here IS the tier choice
 *
 * `/projects/new/import/github` is a first-class entry point, so the flow
 * starts at `repo_entry` with `tier: "clone"` rather than at `tier_pick`. That
 * is exactly the state `SELECT_TIER { tier: "clone" }` produces, so the
 * machine's vocabulary is unchanged; the screen simply enters the flow one
 * state in.
 *
 * ## From the finished scan into ratification
 *
 * A finished scan is rendered IN PLACE and nothing moves by itself: **the
 * success arm performs no navigation.** When the run carries a report the
 * footer offers an explicit **Continue**, and that press is the only place
 * `SCAN_COMPLETE` is raised here. From then on `RatificationScreens` — the same
 * component the artifact upload uses — renders S3–S7 against `run.outcome`.
 *
 * Two things differ from the upload page:
 *
 *  - **Back from the layout screen starts over.** The machine sends it to
 *    `tier_pick`, which this route does not render, so it is folded on through
 *    `SELECT_TIER { tier: "clone" }` to the form. The scan and everything
 *    ratified from it are dropped, and the form says so, because a new scan
 *    counts against the daily limit.
 *  - **No draft is persisted.** A reload starts at the form. The scan is the
 *    input to every later screen and is never stored.
 *
 * The route sends the linter's findings list, or says why there is none (not
 * collected, unusable, too long). Without a list the findings screen states the
 * reason and stops there; the count is never assumed to be zero.
 *
 * ## Cancelling is not failing
 *
 * `scanning` has exactly two outgoing edges (`layout_ratify` and `blocked`), so
 * a cancel cannot walk backwards in one step — and calling a user's own choice
 * "blocked" would be a lie in the copy. It is therefore folded through three
 * LEGAL edges (`SCAN_BLOCKED -> TRY_ANOTHER_TIER -> SELECT_TIER`), which is the
 * machine's own definition of starting a new run, and the block reason is
 * cleared on the way past so nothing stale survives.
 */

/** Copy shown under a finished result that can be ratified. */
const NEXT_STEP_NOTE =
  "The clone has already been deleted from the server; only the artifacts above were kept, and only for this page. Continue to confirm the layout and the manifest they describe. Going back from the layout step discards this scan, and a new one counts against today's scan limit.";

/** Added when the scan carried no readable findings, so the end is no surprise. */
const NO_FINDINGS_NOTE =
  "This scan came back without a findings list, so the findings step will say so and stop there.";

/** The same, for a list the page will not show. */
const TOO_MANY_FINDINGS_NOTE =
  "This scan found more findings than this page can show, so the findings step will say so and stop there. Use the hexagen CLI in your repository to work through them.";

/** Copy shown when the layout was cut, so no package list can be read from it. */
const LAYOUT_TOO_LARGE_NOTE =
  "The layout of this repository is too large for this page, so only its beginning is shown and it cannot be confirmed here. Another scan would end the same way. Run hexagen scan in your repository to confirm the layout there.";

/** Copy shown when the run finished but there is nothing to ratify. */
const NO_REPORT_NOTE =
  "This scan came back without a report, so there is nothing to confirm from it. Scan again, or go back to the import options.";

/** Shown on the form after Back from the layout screen dropped a scan. */
const SCAN_DISCARDED_NOTICE =
  "The previous scan was discarded, along with anything you had confirmed from it. Starting a new scan counts against today's scan limit.";

/**
 * Whether a finished scan carries something to ratify: the same rule the
 * upload page applies to a handoff, where no report means no Continue.
 */
function hasUsableReport(outcome: ProjectScanResponse | null): boolean {
  return (
    outcome !== null &&
    outcome.verdict !== "could-not-run" &&
    (outcome.reportMarkdown ?? "").trim() !== ""
  );
}

/**
 * A cut layout names no packages, so Continue would lead to a layout step that
 * cannot be finished.
 */
function canRatifyOutcome(outcome: ProjectScanResponse | null): boolean {
  return hasUsableReport(outcome) && outcome?.layoutTooLarge !== true;
}

function resultNoteFor(outcome: ProjectScanResponse | null): string {
  if (outcome === null || !hasUsableReport(outcome)) return NO_REPORT_NOTE;
  if (!canRatifyOutcome(outcome)) return LAYOUT_TOO_LARGE_NOTE;
  switch (readScanFindings(outcome.findings).kind) {
    case "collected":
      return NEXT_STEP_NOTE;
    case "too-many":
      return `${NEXT_STEP_NOTE} ${TOO_MANY_FINDINGS_NOTE}`;
    default:
      return `${NEXT_STEP_NOTE} ${NO_FINDINGS_NOTE}`;
  }
}

/**
 * Failure code -> the machine's block-reason vocabulary.
 *
 * Keyed by `ScanFailureCopy.code`, which is the route's own wire code where
 * there was one and a `http-*`/`stream-*` marker where the failure happened
 * before or outside the protocol. Anything unlisted is `could-not-run`, which
 * is the honest default: the run did not produce artifacts and we are not
 * going to guess why.
 */
const BLOCK_REASON_FOR: Readonly<Record<string, BrownfieldBlockReason>> = {
  clone_failed: "repo-unreachable",
  repo_too_large: "repo-too-large",
};

function blockReasonFor(code: string | undefined): BrownfieldBlockReason {
  if (code === undefined) return "could-not-run";
  return BLOCK_REASON_FOR[code] ?? "could-not-run";
}

interface FormNotice {
  readonly text: string;
  /** True for a response to a failed action, false for an FYI. */
  readonly assertive: boolean;
}

/** The state a fresh entry into this route produces. */
function freshView(): BrownfieldFlowViewState {
  return { state: "repo_entry", tier: "clone" };
}

export function GithubScanPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const formId = useId();

  // Carried in from the shared name step when the user came through it. This
  // screen does not REQUIRE it -- unlike Tier A it has its own name field, so
  // a direct link to /projects/new/import/github is a complete entry point
  // rather than a redirect back to a step the user did not ask for.
  const carriedName = searchParams.get("name")?.trim() ?? "";

  const [view, setView] = useState<BrownfieldFlowViewState>(freshView);
  const [repoInput, setRepoInput] = useState("");
  const [refInput, setRefInput] = useState("");
  const [projectName, setProjectName] = useState(
    carriedName.slice(0, MAX_PROJECT_NAME_CHARS),
  );
  const [nameTouched, setNameTouched] = useState(carriedName.length > 0);
  const [notice, setNotice] = useState<FormNotice | null>(null);

  const { availability, run, start, cancel, reset } = useGithubScan();

  /** Fold a sequence of events through the machine, left to right. */
  const foldEvents = useCallback(
    (from: BrownfieldFlowState, events: BrownfieldFlowEvent[]) =>
      events.reduce(deriveStateFromEvent, from),
    [],
  );

  const repoReading = useMemo(() => readRepoInput(repoInput), [repoInput]);

  const handleRepoInputChange = useCallback(
    (value: string) => {
      setRepoInput(value);
      setNotice(null);
      // Prefill the project name from the repository name, but only while the
      // user has not typed one themselves. They always see the result and can
      // always overwrite it -- it is a suggestion, never a decision.
      if (!nameTouched) setProjectName(suggestProjectName(value));
    },
    [nameTouched],
  );

  const handleProjectNameChange = useCallback((value: string) => {
    setNameTouched(true);
    setProjectName(value);
    setNotice(null);
  }, []);

  const handleSubmit = useCallback(async () => {
    // The submit button is deliberately NOT disabled on an incomplete form: a
    // disabled control hides the reason it is disabled, and "why can I not
    // press this" is the single most common complaint about forms of this
    // shape. Pressing it always answers the question.
    const blocker = describeSubmitBlocker(repoInput, projectName);
    if (blocker !== null) {
      setNotice({ text: blocker, assertive: true });
      return;
    }
    const reference = toRepoReference(repoInput);
    if (reference === null) {
      setNotice({
        text: "That repository could not be read. Use `owner/repo`, or a full github.com URL.",
        assertive: true,
      });
      return;
    }

    setNotice(null);
    const scanning: BrownfieldFlowViewState = {
      ...view,
      state: deriveStateFromEvent(view.state, {
        type: "SUBMIT_REPO_REF",
        repoUrl: reference,
        ref: refInput.trim(),
      }),
      repoUrl: reference,
      repoRef: refInput.trim() || null,
      projectName: projectName.trim(),
      blockReason: null,
      error: null,
    };
    setView(scanning);

    const settled = await start({
      projectName,
      repoReference: reference,
      ref: refInput,
    });

    if (settled.phase === "cancelled") {
      setView({
        ...scanning,
        state: foldEvents(scanning.state, [
          { type: "SCAN_BLOCKED", reason: "could-not-run" },
          { type: "TRY_ANOTHER_TIER" },
          { type: "SELECT_TIER", tier: "clone" },
        ]),
        blockReason: null,
        error: null,
      });
      setNotice({
        text: "Scan cancelled. The server was told to stop and delete the clone; nothing was kept.",
        assertive: false,
      });
      return;
    }

    if (settled.phase === "blocked") {
      const reason = blockReasonFor(settled.failure?.code);
      setView({
        ...scanning,
        state: deriveStateFromEvent(scanning.state, {
          type: "SCAN_BLOCKED",
          reason,
        }),
        blockReason: reason,
        error: settled.failure?.detail ?? null,
      });
      return;
    }

    // Complete. No transition, no navigation: Continue raises SCAN_COMPLETE.
  }, [repoInput, projectName, refInput, view, start, foldEvents]);

  /**
   * "Scan a different repository" — two situations, one button.
   *
   * From `blocked` the machine has a real path back: `TRY_ANOTHER_TIER` walks
   * to `tier_pick` and `SELECT_TIER` re-enters at `repo_entry`. That is the
   * machine's own definition of starting a new run, so it is used.
   *
   * From a COMPLETED scan there is deliberately no backward edge at all —
   * `scanning` leads only to `layout_ratify` or `blocked`, because a scan is a
   * point-in-time artifact and the machine refuses to re-run one in place. So
   * this is not a transition there; it is a fresh entry into the flow, exactly
   * what mounting this route produces. Doing it by RESETTING rather than by
   * forcing an illegal edge leaves the machine's guarantee intact — and the
   * fold is attempted first, so the `blocked` path keeps its context.
   *
   * The typed repository, branch and project name are deliberately kept in
   * both cases: "a different repository" almost always means editing this one.
   */
  const startAnother = useCallback(() => {
    setView((current) => {
      const walked = foldEvents(current.state, [
        { type: "TRY_ANOTHER_TIER" },
        { type: "SELECT_TIER", tier: "clone" },
      ]);
      return walked === "repo_entry"
        ? { ...current, state: walked, blockReason: null, error: null }
        : freshView();
    });
    reset();
    setNotice(null);
  }, [foldEvents, reset]);

  const canRatify = run.phase === "complete" && canRatifyOutcome(run.outcome);

  /** The one place this page raises `SCAN_COMPLETE`: an explicit press. */
  const continueToRatification = useCallback(() => {
    if (!canRatify) return;
    setView((current) => ({
      ...current,
      state: deriveStateFromEvent(current.state, { type: "SCAN_COMPLETE" }),
    }));
  }, [canRatify]);

  /**
   * Back from the layout screen. `GO_BACK` alone lands on `tier_pick`, which
   * this route does not render, so the clone tier is selected again on the way.
   * The rest of the view is rebuilt from scratch: a layout or manifest ratified
   * from the discarded scan must not be replayed over the next repository.
   */
  const discardScan = useCallback(() => {
    setView((current) => ({
      ...freshView(),
      state: foldEvents(current.state, [
        { type: "GO_BACK" },
        { type: "SELECT_TIER", tier: "clone" },
      ]),
    }));
    reset();
    setNotice({ text: SCAN_DISCARDED_NOTICE, assertive: false });
  }, [foldEvents, reset]);

  /**
   * Names the gate bundle. The suffix is the server's run id, so two scans in
   * one visit get two names; the mount-time fallback covers a stream that
   * carried none.
   */
  const [mountSuffix] = useState(() => Date.now().toString(36));
  const scannedName = view.projectName ?? projectName.trim();
  const scanId = useMemo(
    () => deriveScanId(scannedName, run.runId ?? mountSuffix),
    [scannedName, run.runId, mountSuffix],
  );

  const toImportOptions = useCallback(() => {
    router.push("/projects/new/import");
  }, [router]);

  if (isRatificationState(view.state)) {
    return (
      <RatificationScreens
        view={view}
        onViewChange={setView}
        scan={run.outcome}
        scanId={scanId}
        projectName={scannedName}
        onBackFromLayout={discardScan}
        onExit={toImportOptions}
      />
    );
  }

  const streaming = run.phase === "streaming";
  const onProgressScreen =
    view.state === "scanning" || view.state === "blocked";

  const footer = (() => {
    if (availability === "not-enabled") {
      return (
        <Button onClick={toImportOptions}>
          <ArrowLeft className="h-4 w-4 mr-2" />
          Back to import options
        </Button>
      );
    }

    if (onProgressScreen) {
      if (streaming) {
        return (
          <Button variant="outline" onClick={cancel}>
            Cancel
          </Button>
        );
      }
      return (
        <>
          <Button variant="outline" onClick={startAnother}>
            Scan a different repository
          </Button>
          <Button
            variant={canRatify ? "outline" : "default"}
            onClick={toImportOptions}
          >
            {run.phase === "complete"
              ? "Back to import options"
              : "Try another way"}
          </Button>
          {canRatify ? (
            <Button onClick={continueToRatification}>
              Continue
              <ArrowRight className="h-4 w-4 ml-2" />
            </Button>
          ) : null}
        </>
      );
    }

    return (
      <>
        <Button variant="outline" onClick={toImportOptions}>
          <ArrowLeft className="h-4 w-4 mr-2" />
          Back
        </Button>
        <Button
          type="submit"
          form={formId}
          disabled={availability === "checking" || streaming}
        >
          {streaming ? (
            <>
              <Spinner className="h-4 w-4 mr-2" />
              Scanning
            </>
          ) : (
            "Start scan"
          )}
        </Button>
      </>
    );
  })();

  const unavailable = describeUnavailable();

  return (
    <ProjectsShellWithFreeTier
      title="Import an existing codebase"
      footer={footer}
    >
      <div className="h-full overflow-y-auto">
        <div className="flex items-center justify-center min-h-full py-6 sm:py-12">
          <div className="max-w-3xl mx-auto px-4 sm:px-6 w-full">
            {availability === "not-enabled" ? (
              // The kill switch is OFF by default, so this is the state most
              // deployments are in. It says so plainly: "not available" is the
              // truth, and "something went wrong" would not be.
              <EmptyState
                icon={PlugZap}
                headingLevel={2}
                title={unavailable.title}
                description={
                  <span className="space-y-2 block">
                    <span className="block">{unavailable.detail}</span>
                    <span className="block">{unavailable.hint}</span>
                  </span>
                }
              />
            ) : onProgressScreen ? (
              <ScanProgressView
                repoLabel={run.repoLabel ?? view.repoUrl ?? null}
                stages={run.stages}
                summary={summarizeScanRun(run)}
                streaming={streaming}
                logLines={collectLogLines(run)}
                logClipped={run.stages.some((stage) => stage.clipped)}
                runId={run.runId}
                failure={run.failure}
                outcome={run.outcome}
                resultNote={resultNoteFor(run.outcome)}
              />
            ) : (
              <>
                {notice === null ? null : (
                  <p
                    role={notice.assertive ? "alert" : "status"}
                    className={
                      notice.assertive
                        ? "mb-6 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive"
                        : "mb-6 rounded-md border border-border bg-muted/40 p-3 text-sm text-muted-foreground"
                    }
                  >
                    {notice.text}
                  </p>
                )}
                <RepoEntryView
                  formId={formId}
                  repoInput={repoInput}
                  refInput={refInput}
                  projectName={projectName}
                  advisory={repoReading.advisory}
                  frozen={streaming}
                  onRepoInputChange={handleRepoInputChange}
                  onRefInputChange={(value) => {
                    setRefInput(value);
                    setNotice(null);
                  }}
                  onProjectNameChange={handleProjectNameChange}
                  onSubmit={() => {
                    void handleSubmit();
                  }}
                />
              </>
            )}
          </div>
        </div>
      </div>
    </ProjectsShellWithFreeTier>
  );
}
