import type { TemplateQuestion, QuestionAnswer } from "../domain/index.js";

/** A supplied answer does not fit its question. Names the question, never the value. */
export class InvalidAnswerError extends Error {
  constructor(public readonly questionId: string) {
    super(`The answer for '${questionId}' does not fit its question.`);
    this.name = "InvalidAnswerError";
  }
}

const isTextList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/**
 * The text rule of the interactive engine: the pattern applies to non-empty
 * text. A pattern that does not compile matches nothing.
 */
function matchesPattern(value: string, pattern: string | undefined): boolean {
  if (pattern === undefined || value === "") return true;
  try {
    return new RegExp(pattern).test(value);
  } catch {
    return false;
  }
}

function fits(question: TemplateQuestion, value: unknown): boolean {
  switch (question.type) {
    case "select":
      return typeof value === "string" && question.options.includes(value);
    case "multiselect":
      return (
        isTextList(value) &&
        value.every((item) => question.options.includes(item))
      );
    case "boolean":
      return typeof value === "boolean";
    case "text":
      return (
        typeof value === "string" &&
        matchesPattern(value, question.validation?.pattern)
      );
    case "auto":
      return (
        typeof value === "string" ||
        typeof value === "boolean" ||
        isTextList(value)
      );
    default:
      return false;
  }
}

/** Returns the supplied answer, or throws InvalidAnswerError. */
export function checkAnswer(
  question: TemplateQuestion,
  value: unknown,
): QuestionAnswer {
  if (!fits(question, value)) throw new InvalidAnswerError(question.id);
  return value as QuestionAnswer;
}
