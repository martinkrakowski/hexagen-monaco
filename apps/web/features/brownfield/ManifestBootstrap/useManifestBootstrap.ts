"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { fetchWithCsrf } from "@/lib/csrf-fetch";
import { downloadBlob } from "@/lib/download-blob";
import type { ManifestRatificationPayload } from "../ManifestRatify/manifest-draft";
import {
  BOOTSTRAP_CLIENT_TIMEOUT_MS,
  BOOTSTRAP_ENDPOINT,
  MANIFEST_FILE_NAME,
  NO_ANSWER_FAILURE,
  UNEXPECTED_RESPONSE_FAILURE,
  UNREACHABLE_FAILURE,
  describeBootstrapFailure,
  readManifestFile,
  type BootstrapFailure,
} from "./bootstrap-request";

/**
 * Where the action stands. One discriminated value rather than a phase plus
 * nullable fields, so "ready with no file" cannot be expressed.
 */
export type ManifestBootstrapState =
  | { readonly phase: "idle" }
  | { readonly phase: "creating" }
  | { readonly phase: "ready"; readonly manifestYaml: string }
  | { readonly phase: "failed"; readonly failure: BootstrapFailure };

export interface ManifestBootstrapController {
  readonly state: ManifestBootstrapState;
  /** True after a download the browser refused. */
  readonly saveFailed: boolean;
  /** Sends the ratified answers. Also the retry. Never called on mount. */
  readonly create: () => Promise<void>;
  /** Hands the returned file to the browser. */
  readonly download: () => void;
}

/**
 * The only module in this folder that talks to the network.
 *
 * The answers are read from the caller on every attempt and never copied or
 * changed here, so a failure cannot lose them and a retry sends the same ones.
 */
export function useManifestBootstrap(
  payload: ManifestRatificationPayload,
): ManifestBootstrapController {
  const [state, setState] = useState<ManifestBootstrapState>({ phase: "idle" });
  const [saveFailed, setSaveFailed] = useState(false);

  // Doubles as the in-flight guard: two clicks inside one React batch both see
  // the old `state`, and each request costs the server a process.
  const requestRef = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      requestRef.current?.abort();
      requestRef.current = null;
    },
    [],
  );

  const create = useCallback(async () => {
    if (requestRef.current !== null) return;
    const controller = new AbortController();
    requestRef.current = controller;
    setSaveFailed(false);
    setState({ phase: "creating" });
    const timer = setTimeout(
      () => controller.abort(),
      BOOTSTRAP_CLIENT_TIMEOUT_MS,
    );
    // Raced as well as passed on: `fetchWithCsrf` may first wait for a token
    // request it shares with other callers, and that one takes no signal.
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener(
        "abort",
        () => reject(controller.signal.reason),
        { once: true },
      );
    });

    let next: ManifestBootstrapState;
    try {
      const response = await Promise.race([
        fetchWithCsrf(BOOTSTRAP_ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: controller.signal,
        }),
        aborted,
      ]);
      // A body that is not JSON is the same as one without the file: the
      // status still picks the copy, and a 200 becomes "unexpected response".
      const body: unknown = await Promise.race([
        response.json().catch(() => null),
        aborted,
      ]);
      if (response.ok) {
        const manifestYaml = readManifestFile(body);
        next =
          manifestYaml === null
            ? { phase: "failed", failure: UNEXPECTED_RESPONSE_FAILURE }
            : { phase: "ready", manifestYaml };
      } else {
        next = {
          phase: "failed",
          failure: describeBootstrapFailure(
            response.status,
            body,
            response.headers.get("Retry-After"),
          ),
        };
      }
    } catch {
      next = {
        phase: "failed",
        failure: controller.signal.aborted
          ? NO_ANSWER_FAILURE
          : UNREACHABLE_FAILURE,
      };
    } finally {
      clearTimeout(timer);
    }

    // Unmounted while waiting: the screen this would update is gone.
    if (requestRef.current !== controller) return;
    requestRef.current = null;
    setState(next);
  }, [payload]);

  const download = useCallback(() => {
    if (state.phase !== "ready") return;
    const saved = downloadBlob(
      new Blob([state.manifestYaml], { type: "text/yaml;charset=utf-8" }),
      MANIFEST_FILE_NAME,
    );
    setSaveFailed(!saved.success);
  }, [state]);

  return { state, saveFailed, create, download };
}
