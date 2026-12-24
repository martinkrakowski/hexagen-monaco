import {
  createLLMRequest,
  DomainModelId,
  type LLMRequest,
  type SendStructuredRequestPort,
} from "@hexagen/local-llm/client";
import {
  applyCommands,
  projectConfigSchema,
  type ArchitectureCommand,
  type ChangeSummary,
  type ProjectSpec,
} from "@hexagen/project-configuration";
import type { Result } from "@hexagen/shared";
import { LARGE_OUTPUT_STAGE_TIMEOUT_MS } from "../staged-generation/stage-timeout";
import {
  ArchitectureAnswerSchema,
  architectureChangeRepairPrompt,
  architectureChangeSystemPrompt,
  architectureChangeUserPrompt,
  cut,
  MAX_ECHO_CHARS,
  MAX_SENTENCE_CHARS,
} from "./prompt";

export interface ProposeArchitectureChangeInput {
  /** What the user wants changed, in their words. */
  request: string;
  spec: ProjectSpec;
  signal?: AbortSignal;
}

export type ArchitectureChangeProposal =
  | {
      kind: "changes";
      commands: ArchitectureCommand[];
      explanation: string;
      /**
       * What a dry run on the given project changed. The resulting project is
       * not returned: whoever accepts applies `commands` again.
       */
      summary: Pick<ChangeSummary, "changes" | "removesManyContexts">;
    }
  | { kind: "question"; question: string };

export type ArchitectureChangeFailure =
  | "not_understood"
  | "invalid_answer"
  | "model_unavailable"
  | "cancelled"
  | "too_large"
  | "invalid_project"
  | "internal_error";

type Outcome<T> = Result<T, ArchitectureChangeFailure>;

/** The first answer and one repair. */
const MAX_CALLS = 2;
const MAX_REASONS = 5;

const UNPRINTABLE = /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu;

/** Nothing a reader would see. */
const INVISIBLE = /^[\s\p{Default_Ignorable_Code_Point}]+/u;

const printable = (text: string) =>
  text.replace(UNPRINTABLE, " ").replace(/\s+/g, " ").trim();

/** Model text for the screen: one line, without controls, cut to its limit. */
const sentence = (text: string) =>
  cut(printable(text).replace(INVISIBLE, ""), MAX_SENTENCE_CHARS);

const fail = (error: ArchitectureChangeFailure) => ({
  success: false as const,
  error,
});

const unfilled = (value: unknown) =>
  value === null ||
  (typeof value === "string" && !sentence(value)) ||
  (Array.isArray(value) && value.length === 0);

/**
 * The text inside a code fence around the whole answer, or else the text. Read
 * by position, as a pattern can take very long on an answer that never closes.
 */
function unfence(text: string): string {
  const firstLine = text.indexOf("\n");
  if (firstLine < 0 || !text.startsWith("```") || !text.endsWith("```")) {
    return text;
  }
  const language = text.slice(3, firstLine).trim().toLowerCase();
  if (language !== "" && language !== "json") return text;
  return text.slice(firstLine + 1, -3);
}

/** The answer's JSON object without the known fields it left empty. */
function parseAnswer(content: string): object | undefined {
  try {
    const parsed: unknown = JSON.parse(unfence(content.trim()));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    return Object.fromEntries(
      Object.entries(parsed).filter(
        ([key, value]) =>
          !(
            Object.hasOwn(ArchitectureAnswerSchema.shape, key) &&
            unfilled(value)
          ),
      ),
    );
  } catch {
    return undefined;
  }
}

/**
 * Turns a request into architecture commands, or into a question. Nothing is
 * changed: the commands are only tried on the project. At most two requests are
 * sent to the model.
 */
export class ProposeArchitectureChangeUseCase {
  constructor(
    private readonly llm: SendStructuredRequestPort,
    private readonly newId: () => string = () => crypto.randomUUID(),
  ) {}

  async execute({
    request,
    spec,
    signal,
  }: ProposeArchitectureChangeInput): Promise<
    Outcome<ArchitectureChangeProposal>
  > {
    if (signal?.aborted) return fail("cancelled");
    const text = request.trim();
    if (!text) return fail("not_understood");
    // A stored project can be of any shape; the dry run would refuse it only
    // after a paid request.
    if (!projectConfigSchema.safeParse(spec).success) {
      return fail("invalid_project");
    }
    // The prompt and the dry run see one version, whatever the caller does.
    const project = structuredClone(spec);
    const userPrompt = architectureChangeUserPrompt(text, project);
    if (userPrompt === undefined) return fail("too_large");

    let messages: LLMRequest["messages"] = [
      { role: "system", content: architectureChangeSystemPrompt() },
      { role: "user", content: userPrompt },
    ];
    for (let call = 0; call < MAX_CALLS; call++) {
      const answer = await this.send(messages, signal);
      if (!answer.success) return answer;
      if (!answer.value.trim()) return fail("not_understood");
      let read: ReturnType<typeof this.read>;
      try {
        read = this.read(answer.value, project);
      } catch {
        return fail("internal_error");
      }
      if (read.success) return read;
      messages = [
        ...messages,
        { role: "assistant", content: cut(answer.value, MAX_ECHO_CHARS) },
        { role: "user", content: architectureChangeRepairPrompt(read.error) },
      ];
    }
    return fail("invalid_answer");
  }

  /**
   * One request with its own time limit. Nothing of a failure but its kind
   * leaves this method.
   */
  private async send(
    messages: LLMRequest["messages"],
    signal: AbortSignal | undefined,
  ): Promise<Outcome<string>> {
    if (signal?.aborted) return fail("cancelled");
    const request = createLLMRequest(
      // Required by the type; the cloud adapter uses its configured chain.
      DomainModelId.QWEN_CODER_3B,
      messages,
      ArchitectureAnswerSchema,
      { stream: false, temperature: 0.1, maxTokens: 4096 },
    );
    const call = new AbortController();
    let timedOut = false;
    const limit = setTimeout(() => {
      timedOut = true;
      call.abort();
    }, LARGE_OUTPUT_STAGE_TIMEOUT_MS);
    const cancel = () => call.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    request.signal = call.signal;
    try {
      const result = await this.llm.sendRequest(request);
      if (signal?.aborted) return fail("cancelled");
      if (timedOut || !result.success) return fail("model_unavailable");
      return { success: true, value: result.value.content };
    } catch {
      return fail(signal?.aborted ? "cancelled" : "model_unavailable");
    } finally {
      clearTimeout(limit);
      signal?.removeEventListener("abort", cancel);
    }
  }

  /** The proposal an answer holds, or why it is refused. */
  private read(
    content: string,
    spec: ProjectSpec,
  ): Result<ArchitectureChangeProposal, string[]> {
    const refuse = (...reasons: string[]) => ({
      success: false as const,
      error: reasons,
    });
    const answer = parseAnswer(content);
    if (!answer) return refuse("The answer is not one JSON object.");
    const checked = ArchitectureAnswerSchema.safeParse(answer);
    if (!checked.success) {
      return refuse(
        ...checked.error.issues
          .slice(0, MAX_REASONS)
          .map((i) => `${i.path.join(".") || "answer"}: ${i.message}`),
      );
    }
    const { commands, explanation = "", question } = checked.data;
    if ((commands === undefined) === (question === undefined)) {
      return refuse('Give either "commands" or "question".');
    }
    if (commands === undefined) {
      return {
        success: true,
        value: { kind: "question", question: sentence(question ?? "") },
      };
    }
    const explained = sentence(explanation);
    if (!explained) return refuse('"commands" needs an "explanation".');
    const applied = applyCommands(spec, commands, this.newId);
    if (!applied.success) {
      const { commandIndex, message } = applied.error;
      return refuse(
        commandIndex === undefined
          ? message
          : `Command ${commandIndex + 1}: ${message}`,
      );
    }
    return {
      success: true,
      value: {
        kind: "changes",
        commands,
        explanation: explained,
        summary: {
          changes: applied.value.summary.changes,
          removesManyContexts: applied.value.summary.removesManyContexts,
        },
      },
    };
  }
}
