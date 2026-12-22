/**
 * Shared wording for violation messages.
 *
 * A message answers three questions in this order: what was found, what is
 * allowed instead, and how to fix it. The first line stays the rule's own
 * finding, because the PR comment shows only that line.
 *
 * Two limits on what a message may say:
 *
 *  - It never offers an exception, an allow-list entry or a baseline entry as
 *    the fix. Those silence the finding and leave the import where it was. The
 *    README documents exceptions for people who decided to make one.
 *  - It offers text to paste only where exactly one answer is right. Where the
 *    fix is a design choice, it names the choice.
 *
 * And one on its shape: a continuation line never starts with "- ". The web
 * app's lint adapter splits the linter's stderr on that bullet, so such a line
 * would be read as a second violation.
 *
 * Messages are display text. The baseline key is `rule | file | specifier`, so
 * re-wording one never moves a baseline entry.
 */

const MAX_LISTED = 12;

/** `a, b, c`, shortened after twelve items; `(none)` when empty. */
export function listNames(items: Iterable<string>): string {
  const unique = [...new Set(items)];
  if (unique.length === 0) return "(none)";
  const shown = unique.slice(0, MAX_LISTED).join(", ");
  const hidden = unique.length - MAX_LISTED;
  return hidden > 0 ? `${shown} and ${hidden} more` : shown;
}

export interface Diagnostic {
  /** The finding itself. Always the first line. */
  found: string;
  /** What would be legal at this place. */
  allowed: string;
  /** How to get there. */
  fix: string;
  /** Exact text, only where one answer is right. `into` says where it goes. */
  paste?: { into: string; text: string };
}

export function renderDiagnostic(diagnostic: Diagnostic): string {
  const { found, allowed, fix, paste } = diagnostic;
  const lines = [found, `  Allowed: ${allowed}`, `  Fix: ${fix}`];
  if (paste) lines.push(`  Paste into ${paste.into}: ${paste.text}`);
  return lines.join("\n");
}

/**
 * How code in `sourceLayer` gets at something the layer may not import. The
 * answer depends on both ends: domain has no ports to call, application does.
 */
export function layerFix(sourceLayer: string, target: string): string {
  if (sourceLayer === "domain") {
    return `keep the domain free of ${target}: let the application layer fetch the data and pass it in as plain domain values.`;
  }
  return `declare what you need as an interface in application/ports/out, implement it in infrastructure with ${target}, and have the implementation passed in.`;
}
