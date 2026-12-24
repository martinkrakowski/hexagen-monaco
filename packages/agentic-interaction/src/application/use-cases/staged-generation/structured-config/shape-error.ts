/**
 * The config errors and the text helpers their messages use. Imports nothing,
 * so ./limits can be bundled for the browser without any domain code.
 */

export class StructuredConfigShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StructuredConfigShapeError";
  }
}

/** Its own class, so a caller can refuse this case before it starts a run. */
export class StructuredConfigContextLimitError extends StructuredConfigShapeError {}

const MAX_SHOWN_CHARS = 200;

export function clip(text: string, max = MAX_SHOWN_CHARS): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** `["use_cases", "Orders", 0]` → `use_cases.Orders[0]`, for error messages. */
export function formatConfigPath(path: ReadonlyArray<string | number>): string {
  const text = path
    .map((part) => (typeof part === "number" ? `[${part}]` : `.${part}`))
    .join("");
  return clip(text.replace(/^\./, "")) || "(root)";
}
