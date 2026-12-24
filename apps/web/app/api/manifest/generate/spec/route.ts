import { NextRequest } from "next/server";
import { getToken } from "next-auth/jwt";
import { checkRateLimit } from "../../../../../lib/rate-limiter";
import { enforceDailyQuota } from "../../../../../lib/enforce-quota";
import { contextLimitMessage } from "../../../../../lib/quota-store";
import { markDecisionCallRecorded } from "../../../../../lib/decision-advice/budgeted-decision-advice";
import { getPlatformStore } from "../../../../../lib/platform";
import {
  ExecuteStructuredConfigGenerationUseCase,
  ClassifyContextTypeUseCase,
  countManifestEntities,
  formatModelChip,
  MAX_STRUCTURED_CONFIG_CHARS,
  parseStructuredConfig,
  StructuredConfigContextLimitError,
  type StructuredConfigGenerationCallbacks,
} from "@hexagen/agentic-interaction";
import {
  createGenerationTransactionManager,
  createJevDecisionAdvice,
  createLLMProviderSelector,
  createStage6ReviewerConfig,
  createStage6ValidatorConfig,
} from "../../../../lib/wire.server";
import { isSameOrigin } from "../../../../lib/request-guards";
import { readCappedBody } from "../../../../lib/capped-body";
import { logger } from "../../../../../lib/structured-logger";

interface SpecRequestBody {
  config: string;
  platform?: string;
  deployment?: string;
  additionalContext?: string;
  preferLocal?: boolean;
}

/**
 * Largest request body, in bytes: six (a `\uXXXX` escape) for each character
 * `config` may hold, and room for the other fields.
 */
const MAX_REQUEST_BYTES = MAX_STRUCTURED_CONFIG_CHARS * 6 + 64 * 1024;

/** A refusal before the stream starts, in the shape this route's client reads. */
function refuse(status: number, message: string): Response {
  return new Response(JSON.stringify({ type: "error", message }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

type NDJSONEvent =
  | { type: "stage-start"; stage: number; label?: string }
  | {
      type: "stage-complete";
      stage: number;
      label?: string;
      durationMs: number;
    }
  | {
      type: "stage-telemetry";
      stage: number;
      telemetry: Record<string, unknown>;
    }
  | { type: "chunk"; stage: number; data: string }
  | { type: "validation-error"; stage: number; errors: string[] }
  // Early manifest (Part B-lite): emitted once, right after Stage-5 assembly,
  // while the Stage-6 review (and optional Stage-7 repair) is still running.
  // NON-terminal — `done` always follows and its yaml supersedes this one.
  // transactionId is "" here: the transaction is only begun AFTER the review
  // passes, so no id exists yet; the real id arrives on `done`.
  | {
      type: "manifest";
      yaml: string;
      contextCount: number;
      portCount: number;
      adapterCount: number;
      transactionId: string;
    }
  | {
      type: "done";
      yaml: string;
      contextCount: number;
      portCount: number;
      adapterCount: number;
      transactionId: string;
      // Stage-6 review findings on the (successfully produced) manifest —
      // advisory, surfaced so the UI can show them instead of just a count.
      validation: { errors: string[]; warnings: string[]; passed: boolean };
      // Stage-7 verify-and-repair outcome — present only when the reviewer was
      // configured AND Stage 6 found errors. Counts let the UI report
      // "repaired K of N" honestly.
      repair?: {
        attempted: boolean;
        applied: boolean;
        errorsBefore: number;
        errorsAfter: number;
        warningsBefore: number;
        warningsAfter: number;
      };
    }
  | { type: "error"; message: string };

// Shared by the early `manifest` frame and the terminal `done` frame so the
// two can never disagree on how counts are derived. NOTE: portCount reads
// context_mappings — the historical wire contract of this route (predates the
// layered-ports layout); kept as-is to avoid changing what `done` reports.
function countsFromParsed(parsed: Record<string, unknown>): {
  contextCount: number;
  portCount: number;
  adapterCount: number;
} {
  const contextCount = Array.isArray(parsed.bounded_contexts)
    ? parsed.bounded_contexts.length
    : 0;
  const portCount = Array.isArray(parsed.context_mappings)
    ? parsed.context_mappings.length
    : 0;
  // Adapters live at `layers.infrastructure.adapters` — that is what
  // `draftToManifest` emits and what the manifest schema mandates. This route
  // read `ctx.adapters` at the context ROOT, a key the transform never writes,
  // so `adapterCount` was 0 on every `manifest` and `done` frame regardless of
  // how many adapters the generated manifest declared. `countManifestEntities`
  // is the shared, correct counter the two server pipelines already use
  // (`pipeline-selection.ts`); this route was the last one still hand-rolling
  // it. It also tolerates null / primitive list items, so the "never throw on
  // LLM-produced YAML" posture is preserved.
  const { adapterCount } = countManifestEntities(parsed);
  return { contextCount, portCount, adapterCount };
}

export async function POST(request: NextRequest) {
  // Same-origin gate (D1), ahead of the rate limiter. Emitted in this route's
  // native ndjson error channel.
  if (!isSameOrigin(request)) {
    return new Response(
      JSON.stringify({
        type: "error",
        message: "Cross-origin request rejected",
      }) + "\n",
      { status: 403, headers: { "Content-Type": "application/x-ndjson" } },
    );
  }

  // Rate limiting
  const rateCheck = checkRateLimit(request, 10, 60 * 1000);
  if (!rateCheck.allowed) {
    const retryAfter = Math.ceil(rateCheck.retryAfter! / 1000);
    return new Response(
      JSON.stringify({ type: "error", message: "Rate limit exceeded" }) + "\n",
      {
        status: 429,
        headers: {
          "Content-Type": "application/x-ndjson",
          "Retry-After": retryAfter.toString(),
        },
      },
    );
  }

  const capped = await readCappedBody(request, MAX_REQUEST_BYTES);
  if (capped.kind === "too-large") {
    return refuse(413, "Request body is too large");
  }
  if (capped.kind === "unreadable") {
    return refuse(400, "Could not read the request body");
  }

  let rawBody: unknown;
  try {
    rawBody = JSON.parse(capped.text);
  } catch {
    return refuse(400, "Invalid JSON");
  }
  // JSON.parse also accepts null, arrays and primitives.
  if (
    rawBody === null ||
    typeof rawBody !== "object" ||
    Array.isArray(rawBody)
  ) {
    return refuse(400, "Body must be a JSON object");
  }
  const body = rawBody as Partial<SpecRequestBody>;

  if (!body.config || typeof body.config !== "string") {
    return refuse(400, "Missing config");
  }
  if (body.config.length > MAX_STRUCTURED_CONFIG_CHARS) {
    return refuse(
      400,
      `Config is too large (exceeds ${MAX_STRUCTURED_CONFIG_CHARS.toLocaleString("en-US")} characters).`,
    );
  }
  // Extracted so the narrowing survives into the stream closure.
  const config = body.config;
  // A config the pipeline cannot read stops there, before any model call, and
  // the pipeline reports why: it costs no quota unit.
  let readable = true;
  try {
    const tooMany = contextLimitMessage(
      parseStructuredConfig(config).bounded_contexts,
    );
    if (tooMany) return refuse(400, tooMany);
  } catch (error) {
    if (error instanceof StructuredConfigContextLimitError) {
      return refuse(400, error.message);
    }
    readable = false;
  }

  // Daily limit (per account, plus the total) — consumed only after the
  // request is known valid, so a malformed request burns no unit. Per-IP check above is the burst backstop. Emitted in this
  // route's native ndjson error channel.
  const quota = await enforceDailyQuota(request, "generation");
  if (!quota.ok) {
    return new Response(
      JSON.stringify({ type: "error", message: quota.message }) + "\n",
      {
        status: quota.status,
        headers: {
          "Content-Type": "application/x-ndjson",
          ...quota.headers,
        },
      },
    );
  }
  if (!readable) quota.refund?.({ includeTotal: true });

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: NDJSONEvent) => {
        controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
      };

      const callbacks: StructuredConfigGenerationCallbacks = {
        onProgress: (stage, _durationMs) => {
          // Omit label so the client uses its own STAGE_LABELS mapping
          // (e.g., "Port Mapping" instead of the generic "Stage 3").
          if (_durationMs === 0) {
            send({ type: "stage-start", stage });
          } else {
            send({
              type: "stage-complete",
              stage,
              durationMs: _durationMs,
            });
          }
        },
        onError: (stage, error) =>
          send({ type: "validation-error", stage, errors: [error] }),
        onChunk: (chunk) => send({ type: "chunk", stage: -1, data: chunk }),
        onStageTelemetry: (telemetry) => {
          // Per-stage observability: this route previously forwarded no
          // telemetry at all (nothing in the server log, nothing on the
          // wire), which is how a 5-minute client run could hide a 16s
          // server pipeline. Log it, forward the structured event, and
          // surface the serving model in the status stream.
          logger.info("[spec-gen] stage complete", {
            stage: telemetry.stage,
            label: telemetry.label,
            model: telemetry.modelName,
            refinerModel: telemetry.refinerModelName,
            durationMs: telemetry.durationMs,
            retryCount: telemetry.retryCount,
            inputTokensEstimate: telemetry.inputTokensEstimate,
            outputTokensActual: telemetry.outputTokensActual,
          });
          send({
            type: "stage-telemetry",
            stage: telemetry.stage,
            telemetry: telemetry as unknown as Record<string, unknown>,
          });
          const chip = formatModelChip(telemetry);
          if (chip) {
            const seconds = (telemetry.durationMs / 1000).toFixed(1);
            send({
              type: "chunk",
              stage: -1,
              data: `Stage ${telemetry.stage} · ${telemetry.label} — ${chip} · ${seconds}s`,
            });
          }
        },
        onManifestReady: (manifest) => {
          // Part B-lite: surface the Stage-5 manifest while Stage 6/7 run.
          send({
            type: "manifest",
            yaml: manifest.yaml || "",
            ...countsFromParsed(
              (manifest.parsedObject as Record<string, unknown>) || {},
            ),
            // No transaction exists until the review completes — see the
            // NDJSONEvent comment. The client ignores this field anyway.
            transactionId: "",
          });
        },
      };

      try {
        const llmAdapter = createLLMProviderSelector({
          preferLocal: false,
          webLlmAdapter: null,
          validateLocalLLM: false,
        });

        // HEX-003: from the composition root, not `new`-ed here.
        const transactionManager = createGenerationTransactionManager();
        const classifyUseCase = new ClassifyContextTypeUseCase(llmAdapter);
        // LLM_ESCALATION_MODEL is opt-in: only set this when you know the
        // configured provider (LLM_BASE_URL) hosts the named model. Setting
        // "gpt-4o" against a non-OpenAI endpoint produces 404s on retry.
        const escalationModel = process.env.LLM_ESCALATION_MODEL || undefined;
        // Stage-7 verify-and-repair reviewer (gpt-4o). Null unless
        // STAGE6_REVIEWER_API_KEY is set — a Martin-gated prod secret; when
        // absent the orchestrator skips repair and behaves exactly as before.
        const reviewerPort = createStage6ReviewerConfig();
        // Dedicated Stage-6 validation reviewer (e.g. nemotron-3-ultra). Null
        // unless STAGE6_VALIDATOR_API_KEY is set — review then stays on the main
        // pipeline model at 800, unchanged.
        const stage6Reviewer = createStage6ValidatorConfig();

        // Jev decision advice (lane J5a2): constructed PER REQUEST inside
        // the handler — never at module scope — because the budgeted
        // wrapper's per-generation call cap must count per run (review
        // note A). Null (no JEV_API_KEY) passes no options and today's
        // behaviour stands byte-for-byte.
        const jev = createJevDecisionAdvice();
        let jevReviewer = false;
        if (jev) {
          // The reviewer's identity is reduced to a boolean HERE, and only
          // the boolean reaches a receipt row; the sub is never stored
          // (decision-receipts-store retention contract).
          // A token that cannot be read is "not the reviewer", never a
          // failed generation.
          const token = await getToken({
            req: request,
            secret: process.env.NEXTAUTH_SECRET,
          }).catch(() => null);
          jevReviewer =
            jev.reviewerSub !== "" && token?.sub === jev.reviewerSub;
        }
        const useCase = new ExecuteStructuredConfigGenerationUseCase(
          llmAdapter,
          transactionManager,
          classifyUseCase,
          escalationModel,
          reviewerPort ?? undefined,
          stage6Reviewer ?? undefined,
          jev
            ? {
                decisionAdvice: jev.port,
                contextTypeMode: jev.contextTypeMode,
                minConfidence: jev.minConfidence,
                receiptSink: (receipt) => {
                  // One durable call row plus one answer row per reviewed
                  // context. Fire-and-forget: a receipt failure never fails
                  // the generation (invariant 4) — the use case catches a
                  // synchronous throw, the .catch below swallows the async
                  // ones. The ledger entry is removed only after the write
                  // resolves: a cost whose row never lands keeps counting
                  // against the ceiling (fail closed).
                  //
                  // "off" never dispatches advice, so a receipt arriving
                  // here is always shadow or primary; the narrowing only
                  // satisfies the store's closed set.
                  const mode =
                    receipt.mode === "primary" ? "primary" : "shadow";
                  void getPlatformStore()
                    .decisionReceipts.recordCall(
                      {
                        use: "context-type",
                        status: receipt.receipt.status,
                        reviewer: jevReviewer,
                        model: receipt.receipt.model,
                        requestId: receipt.receipt.requestId,
                        generationId: receipt.generationId,
                        costMicroUsd: receipt.receipt.costMicroUsd,
                        latencyMs: receipt.receipt.latencyMs,
                      },
                      receipt.answers.map((answer) => ({
                        questionIndex: answer.questionIndex,
                        mode,
                        jevAnswer: answer.jevAnswer,
                        jevConfidence: answer.jevConfidence,
                        todayAnswer: answer.todayAnswer,
                        todaySource: answer.todaySource,
                        agreement: answer.agreement,
                      })),
                    )
                    .then(() => {
                      markDecisionCallRecorded(receipt.receipt.requestId);
                    })
                    .catch(() => {
                      // Swallowed by contract: the generation's outcome is
                      // already decided, and the unrecorded cost stays
                      // counted through the budget ledger.
                    });
                },
              }
            : undefined,
        );

        const result = await useCase.execute(config, callbacks);

        if (result.success) {
          const yaml = result.value.yaml || "";
          const parsed =
            (result.value.parsedObject as Record<string, unknown>) || {};
          const { contextCount, portCount, adapterCount } =
            countsFromParsed(parsed);

          send({
            type: "done",
            yaml,
            contextCount,
            portCount,
            adapterCount,
            transactionId: result.transactionId,
            validation: result.validation,
            ...(result.repair ? { repair: result.repair } : {}),
          });
        } else {
          const msg =
            result.error instanceof Error
              ? result.error.message
              : String(result.error);
          send({ type: "error", message: msg });
        }
      } catch (error) {
        if (process.env.NODE_ENV !== "production") {
          logger.error("Structured config generation error:", { error });
        }
        send({
          type: "error",
          message: error instanceof Error ? error.message : "Unknown error",
        });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      // Rate limit info for clients to understand endpoint constraints
      "X-RateLimit-Limit": process.env.LLM_RATE_LIMIT || "unlimited",
      "X-RateLimit-Window": "60s",
    },
  });
}

// No OPTIONS handler — same-origin only; see the sibling /api/manifest/generate
// route for why the wildcard-CORS preflight was removed rather than narrowed.
