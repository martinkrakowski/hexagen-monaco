"use client";

import { useId } from "react";
import { Download, FileText } from "lucide-react";
import { Button, Spinner } from "@hexagen/ui";
import type { ManifestRatificationPayload } from "../ManifestRatify/manifest-draft";
import { MANIFEST_FILE_PATH } from "./bootstrap-request";
import { useManifestBootstrap } from "./useManifestBootstrap";

/**
 * "Create manifest.yaml", on the report screen.
 *
 * It turns the answers ratified on S4 into the file `hexagen bootstrap` writes
 * for them, and offers that file for download. Both are presses: nothing is
 * requested on arrival, nothing is saved unasked, and nothing here moves the
 * flow. The gate installer beside it does not depend on this.
 */
export interface ManifestBootstrapProps {
  /** The ratified answers, already in the route's body shape. */
  payload: ManifestRatificationPayload;
}

export function ManifestBootstrap({ payload }: ManifestBootstrapProps) {
  const headingId = useId();
  const { state, saveFailed, create, download } = useManifestBootstrap(payload);

  return (
    <section
      aria-labelledby={headingId}
      className="mt-6 space-y-4 rounded-lg border border-border p-4"
    >
      <div className="space-y-2">
        <h3
          id={headingId}
          className="flex items-center gap-2 text-sm font-medium text-foreground"
        >
          <FileText aria-hidden="true" className="h-4 w-4" />
          Your manifest
        </h3>
        <p className="text-sm text-muted-foreground">
          Creates <code className="font-mono">manifest.yaml</code> from the
          answers you confirmed. You download it and add it to your repository
          as <code className="font-mono">{MANIFEST_FILE_PATH}</code>. If that
          file already exists there, this one replaces it. The server keeps no
          copy.
        </p>
        <p className="text-sm text-muted-foreground">
          <code className="font-mono">layout.yaml</code> is not created here. It
          belongs to the layout step, and{" "}
          <code className="font-mono">hexagen scan</code> writes it in your
          repository, where it can see your code. If you renamed a context in
          this import, use the same name there. The gate bundle works without
          the file from this step.
        </p>
      </div>

      {state.phase === "failed" ? (
        <div
          role="alert"
          className="space-y-1 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive"
        >
          <p className="font-medium">{state.failure.title}</p>
          <p className="whitespace-pre-wrap">{state.failure.detail}</p>
          <p>{state.failure.hint}</p>
        </div>
      ) : null}

      {/* Always mounted, so a screen reader hears the text change. */}
      <p role="status" className="text-sm text-muted-foreground">
        {state.phase === "creating"
          ? "Creating manifest.yaml…"
          : state.phase === "ready"
            ? "manifest.yaml is ready."
            : ""}
      </p>

      {state.phase === "ready" ? (
        <>
          <pre
            tabIndex={0}
            aria-label="Contents of manifest.yaml"
            className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border p-3 font-mono text-xs text-foreground"
          >
            {state.manifestYaml}
          </pre>
          {saveFailed ? (
            <p role="alert" className="text-sm text-destructive">
              Your browser would not save the file. Check whether downloads are
              blocked for this site, or copy the text above.
            </p>
          ) : null}
          <Button variant="outline" onClick={download}>
            <Download aria-hidden="true" className="mr-2 h-4 w-4" />
            Download manifest.yaml
          </Button>
        </>
      ) : (
        <Button
          variant="outline"
          disabled={state.phase === "creating"}
          onClick={() => {
            // Not awaited: every outcome is already in `state`.
            void create();
          }}
        >
          {state.phase === "creating" ? (
            <Spinner className="mr-2 h-4 w-4" />
          ) : null}
          {state.phase === "failed" ? "Try again" : "Create manifest.yaml"}
        </Button>
      )}
    </section>
  );
}
