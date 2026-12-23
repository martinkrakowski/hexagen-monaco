"use client";

import { useCallback, useMemo, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { Button } from "@hexagen/ui";
import type { ProjectScanResponse } from "@/lib/project-scan/types";
import {
  deriveStateFromEvent,
  type BrownfieldFlowEvent,
  type BrownfieldFlowState,
  type BrownfieldFlowViewState,
  type BrownfieldGateInstallMode,
  type BrownfieldLayoutDraft,
  type BrownfieldManifestDraft,
} from "../BrownfieldFlow/types";
import {
  freshFindingCountOf,
  packagesFromLayoutDraft,
  readDetectedPackages,
} from "../BrownfieldFlow/scan-artifacts";
import { FindingsReview } from "../FindingsReview/FindingsReview";
import { LayoutRatify } from "../LayoutRatify/LayoutRatify";
import { ManifestRatify } from "../ManifestRatify/ManifestRatify";
import {
  createManifestDraft,
  manifestMatchesLayout,
  toRatificationPayload,
} from "../ManifestRatify/manifest-draft";
import { Report } from "../Report/Report";
import {
  BrownfieldNotice,
  BrownfieldScreenFrame,
} from "../views/BrownfieldScreenFrame";

/**
 * S3–S7 of the brownfield flow, shared by every entry point that ends in a scan.
 *
 * Extracted from `BrownfieldImportPage` so the GitHub scan (Tier B) walks the
 * same screens as the artifact upload (Tier A) instead of growing a second copy
 * of them. What differs between the two — how the scan was obtained, whether a
 * draft is persisted, and where Back from the first screen lands — stays with
 * the host and comes in through props.
 *
 * ## It is controlled, and it never navigates
 *
 * The host owns the view state; every edit and every transition goes out
 * through `onViewChange`, already folded through the state machine. There is no
 * router here: leaving the flow is `onExit`, raised by a button and by nothing
 * else.
 *
 * ## Why Back from the layout screen is the host's
 *
 * The machine sends `layout_ratify` back to `tier_pick`. The upload page
 * renders that state; the GitHub page does not, and has a scan to discard on
 * the way. One prop is smaller than teaching this component about tiers.
 */
const RATIFICATION_STATES: ReadonlySet<BrownfieldFlowState> = new Set([
  "layout_ratify",
  "manifest_ratify",
  "findings_review",
  "report",
  "gate_install",
]);

/** True for exactly the states {@link RatificationScreens} renders. */
export function isRatificationState(state: BrownfieldFlowState): boolean {
  return RATIFICATION_STATES.has(state);
}

export interface RatificationScreensProps {
  view: BrownfieldFlowViewState;
  /** Receives the next view. A host that persists a draft does it here. */
  onViewChange: (next: BrownfieldFlowViewState) => void;
  /**
   * The scan being ratified, or `null` on a resumed run — a scan is server
   * state and BF-3.4 deliberately does not persist it.
   */
  scan: ProjectScanResponse | null;
  /** Names the downloaded gate bundle. See `deriveScanId`. */
  scanId: string;
  projectName: string;
  /** Back from the first screen. The host decides what happens to the scan. */
  onBackFromLayout: () => void;
  /** Leaves the flow. A button, never a success arm. */
  onExit: () => void;
}

export function RatificationScreens({
  view,
  onViewChange,
  scan,
  scanId,
  projectName,
  onBackFromLayout,
  onExit,
}: RatificationScreensProps) {
  /** Every screen change goes through the machine; an illegal edge is inert. */
  const dispatch = useCallback(
    (
      event: BrownfieldFlowEvent,
      patch: Partial<BrownfieldFlowViewState> = {},
    ) => {
      onViewChange({
        ...view,
        ...patch,
        state: deriveStateFromEvent(view.state, event),
      });
    },
    [view, onViewChange],
  );

  /**
   * The detected packages S3 edits — the join this flow was missing.
   *
   * LIVE SCAN FIRST, draft projection second. When the run produced artifacts,
   * the packages come from the returned `layout.yaml` text. On a resumed run
   * there is no scan, and `resolveResumeState` still permits `layout_ratify`
   * because the ratified draft is persisted; `packagesFromLayoutDraft` rebuilds
   * the rows from it so the screen shows what the user confirmed rather than an
   * empty grid. See that function's docblock for what the rebuild loses.
   */
  const detected = useMemo(
    () => readDetectedPackages(scan?.layoutExcerpt ?? null),
    [scan],
  );
  const resumedPackages = useMemo(
    () => packagesFromLayoutDraft(view.layoutDraft),
    [view.layoutDraft],
  );
  const layoutPackages = scan === null ? resumedPackages : detected.packages;
  const layoutProblem =
    scan !== null
      ? detected.problem
      : resumedPackages.length === 0
        ? "This run was resumed and its scan is gone, so there is nothing to confirm. Start again from the import options."
        : null;

  /**
   * S4's draft. Seeded from what S3 ratified the first time the screen is
   * reached, then held in the flow state so S5 -> S4 shows what the user typed.
   */
  const manifestDraft = useMemo(
    () =>
      view.manifestDraft ??
      createManifestDraft(view.layoutDraft ?? { contexts: [] }, projectName),
    [view.manifestDraft, view.layoutDraft, projectName],
  );

  /**
   * What the report screen can turn into `manifest.yaml`. Projected from the
   * RATIFIED draft, never from the seed above: a file nobody confirmed is not
   * something to offer.
   */
  const ratifiedManifest = useMemo(
    () =>
      view.manifestDraft ? toRatificationPayload(view.manifestDraft) : null,
    [view.manifestDraft],
  );

  const goBack = useCallback(() => {
    dispatch({ type: "GO_BACK" });
  }, [dispatch]);

  const handleLayoutDraftChange = useCallback(
    (layoutDraft: BrownfieldLayoutDraft) => {
      onViewChange({ ...view, layoutDraft });
    },
    [view, onViewChange],
  );

  /**
   * The layout the manifest draft was seeded from.
   *
   * Remembered here because the flow state cannot say: every edit on S3 is
   * written to `view.layoutDraft` straight away, so by the time Continue is
   * pressed that field already equals the layout being confirmed. Past S3 the
   * field does hold the confirmed layout, which is what a run resumed there
   * starts from. Not persisted: `manifestMatchesLayout` covers a run resumed on
   * S3 itself, where this is `null`.
   */
  const [confirmedLayout, setConfirmedLayout] =
    useState<BrownfieldLayoutDraft | null>(() =>
      view.state === "layout_ratify" ? null : (view.layoutDraft ?? null),
    );

  // True while S4 shows a context list that replaced earlier answers.
  const [manifestReset, setManifestReset] = useState(false);

  /**
   * Ratifying the layout also DROPS a manifest draft seeded from an older one.
   *
   * S4's contexts are seeded from S3's output, so walking back, changing which
   * packages are included and returning would otherwise show a context list
   * that no longer matches the layout the user just confirmed. The draft is
   * only discarded when the contexts actually differ.
   */
  const handleRatifyLayout = useCallback(
    (layoutDraft: BrownfieldLayoutDraft) => {
      const manifest = view.manifestDraft ?? null;
      const keep =
        manifest !== null &&
        manifestMatchesLayout(manifest, confirmedLayout, layoutDraft);
      setConfirmedLayout(layoutDraft);
      setManifestReset(manifest !== null && !keep);
      dispatch(
        { type: "RATIFY_LAYOUT" },
        {
          layoutDraft,
          manifestDraft: keep ? manifest : null,
        },
      );
    },
    [dispatch, view.manifestDraft, confirmedLayout],
  );

  const handleManifestDraftChange = useCallback(
    (next: BrownfieldManifestDraft) => {
      onViewChange({ ...view, manifestDraft: next });
    },
    [view, onViewChange],
  );

  /**
   * `freshFindingCount` is the REAL count, never a convenient zero.
   *
   * The machine skips `findings_review` only on an explicit `0`, and its comment
   * explains why a `> 0` test would be wrong. `freshFindingCountOf` returns a
   * negative sentinel when there is no findings list — the case for every
   * Tier-A handoff today, and for a GitHub scan whose list could not be read or
   * is too long — so the user is routed TO the review screen, where the copy
   * says an unread list is not an empty one. Defaulting to `0` here would skip
   * the screen and present an unmeasured tree as clean.
   */
  const handleRatifyManifest = useCallback(
    (_payload: unknown, draft: BrownfieldManifestDraft) => {
      dispatch(
        {
          type: "RATIFY_MANIFEST",
          freshFindingCount: freshFindingCountOf({
            findings: scan?.findings ?? null,
          }),
        },
        { manifestDraft: draft },
      );
    },
    [dispatch, scan],
  );

  const handleDecisionsChange = useCallback(
    (baselinedFindingKeys: string[]) => {
      onViewChange({ ...view, baselinedFindingKeys });
    },
    [view, onViewChange],
  );

  const handleRatifyFindings = useCallback(
    (baselinedFindingKeys: string[]) => {
      dispatch({ type: "RATIFY_FINDINGS" }, { baselinedFindingKeys });
    },
    [dispatch],
  );

  const handleInstallGate = useCallback(() => {
    dispatch({ type: "INSTALL_GATE" });
  }, [dispatch]);

  /**
   * Records WHICH way the gate was taken, and does nothing else. Not a
   * navigation trigger: this is a success arm, and success arms do not route.
   */
  const handleGateDelivered = useCallback(
    (gateInstallMode: BrownfieldGateInstallMode) => {
      onViewChange({ ...view, gateInstallMode });
    },
    [view, onViewChange],
  );

  // Each ratification screen renders its OWN shell, because each owns its own
  // footer actions and its own content width (the plan gives S1 `max-w-3xl` and
  // the dense S3 `max-w-4xl`). A single shared shell can express neither, and
  // mounting the screens conditionally is also what keeps their hooks
  // conditional — `useScanReport` needs a scan, and there is none to give it on
  // a resumed run.

  if (view.state === "layout_ratify") {
    return (
      <LayoutRatify
        packages={layoutPackages}
        ratifiedDraft={view.layoutDraft ?? null}
        projectName={projectName}
        detectionProblem={layoutProblem}
        onDraftChange={handleLayoutDraftChange}
        onRatify={handleRatifyLayout}
        onBack={onBackFromLayout}
      />
    );
  }

  if (view.state === "manifest_ratify") {
    // S4 is the one screen whose view renders its own Back/Continue inside the
    // content column, so its shell footer carries only the way out of the flow.
    // That is `ManifestRatifyView`'s existing choice, not a new convention.
    return (
      <BrownfieldScreenFrame
        measure="wide"
        footer={
          <Button variant="outline" onClick={onExit}>
            <ArrowLeft className="h-4 w-4 mr-2" />
            Back to import options
          </Button>
        }
      >
        {manifestReset && (
          <BrownfieldNotice>
            The layout changed, so this step starts again from the new list of
            contexts. Your earlier answers here were not kept.
          </BrownfieldNotice>
        )}
        <ManifestRatify
          draft={manifestDraft}
          onDraftChange={handleManifestDraftChange}
          onBack={goBack}
          onRatify={handleRatifyManifest}
        />
      </BrownfieldScreenFrame>
    );
  }

  if (view.state === "findings_review") {
    return (
      <FindingsReview
        findings={scan?.findings ?? null}
        ratifiedKeys={view.baselinedFindingKeys ?? null}
        projectName={projectName}
        onDecisionsChange={handleDecisionsChange}
        onRatify={handleRatifyFindings}
        onBack={goBack}
      />
    );
  }

  // `gate_install` renders the SAME screen: S7 is a dialog over the report, not
  // a page, and `gate_install` has no outgoing edge — so a host that switched on
  // `report` alone would blank the page the moment the installer opened.
  if (view.state === "report" || view.state === "gate_install") {
    if (scan === null) {
      // Reachable only by a restored draft, which cannot carry a scan. Saying so
      // is the honest arm; rendering a report assembled from nothing is not.
      return (
        <BrownfieldScreenFrame
          footer={
            <Button onClick={onExit}>
              <ArrowLeft className="h-4 w-4 mr-2" />
              Back to import options
            </Button>
          }
        >
          <BrownfieldNotice assertive>
            This run was resumed, and a scan report is not something that can be
            restored — it describes a repository as it was when it was read.
            Start the import again to produce one.
          </BrownfieldNotice>
        </BrownfieldScreenFrame>
      );
    }
    return (
      <Report
        scan={scan}
        manifest={ratifiedManifest}
        scanId={scanId}
        onInstallGate={handleInstallGate}
        onGateDelivered={handleGateDelivered}
        onExit={onExit}
      />
    );
  }

  return null;
}
