/**
 * Slugify a bounded-context name into a filesystem-safe directory suffix
 * (`[a-z0-9-]`, collapsing other runs to `-` and trimming), so a name with
 * spaces, separators or `..` cannot produce an unsafe directory. Two names with
 * the same slug are treated as the same name.
 */
export function slugifyContextName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "app";
}
