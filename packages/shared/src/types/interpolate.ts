// A placeholder is a *bare* `{identifier}`. Anything `$`-prefixed is code, not a
// placeholder, and must pass through untouched:
//   - `${{ ... }}` — GitHub Actions expression (matched first, whole, so its
//     inner `{{`/`}}` never reach the escape rules; non-greedy body so adjacent
//     `${{ a }}${{ b }}` don't merge).
//   - `${ ... }`   — JS template literal / shell expansion: a `{ident}` whose
//     preceding character is `$` is part of a `${...}` expression and is left
//     verbatim, so e.g. `${res.status}` or `${COOKIE_NAME}` aren't rewritten and
//     don't warn.
//
// The `${...}` case is detected via the replace callback's `offset` argument
// rather than a regex lookbehind: a lookbehind literal throws a parse-time
// SyntaxError in some JS runtimes (e.g. Safari < 16.4), and this module is
// bundled into the browser through `@hexagen/shared` (listed in the web app's
// `transpilePackages`).
// `${{` is matched on its own and its closing `}}` is looked up in
// `interpolate`, so the work grows linearly with the template.
const TOKEN_RE = /\$\{\{|\{\{|\}\}|\{([A-Za-z_][A-Za-z0-9_.-]*)\}/g;

export interface InterpolationResult {
  output: string;
  warnings: string[];
}

/**
 * Replace `{variable}` placeholders in a template string with values from `vars`.
 *
 * - Missing or null/undefined keys leave the placeholder verbatim and add the
 *   identifier to `warnings`.
 * - `{{` → literal `{`, `}}` → literal `}` (escape sequences).
 * - `$`-prefixed expressions pass through untouched — GitHub Actions
 *   `${{ ... }}` and JS/shell `${ ... }` — so workflow templates and emitted
 *   TypeScript can use them freely. Only a *bare* `{var}` is a placeholder.
 * - A single pass only — values containing braces are not re-interpolated.
 */
export function interpolate(
  template: string,
  vars: Record<string, unknown>,
): InterpolationResult {
  const warnings: string[] = [];
  const parts: string[] = [];
  let copied = 0;
  // Once a search for `}}` fails, every later one would fail too.
  let mayClose = true;

  TOKEN_RE.lastIndex = 0;
  let found: RegExpExecArray | null;
  while ((found = TOKEN_RE.exec(template)) !== null) {
    const [match, identifier] = found;
    const offset = found.index;
    let replacement = match;

    if (match === "${{") {
      // A GitHub Actions `${{ ... }}` expression — emit it verbatim.
      const close = mayClose ? template.indexOf("}}", offset + 3) : -1;
      if (close === -1) {
        // Unclosed: the `$` is plain text and the `{{` after it is an escape.
        mayClose = false;
        TOKEN_RE.lastIndex = offset + 1;
      } else {
        TOKEN_RE.lastIndex = close + 2;
      }
      continue;
    }

    if (identifier === undefined) {
      replacement = match === "{{" ? "{" : "}";
    } else if (offset > 0 && template[offset - 1] === "$") {
      // `${identifier}` (JS template literal / shell): the `{` is preceded by
      // `$`, so this is code, not a placeholder — leave it untouched.
    } else if (
      !(identifier in vars) ||
      vars[identifier] === null ||
      vars[identifier] === undefined
    ) {
      warnings.push(identifier);
    } else {
      replacement = String(vars[identifier]);
    }

    parts.push(template.slice(copied, offset), replacement);
    copied = offset + match.length;
  }
  parts.push(template.slice(copied));

  return { output: parts.join(""), warnings };
}
