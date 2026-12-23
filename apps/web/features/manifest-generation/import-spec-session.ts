/**
 * The import page's copy of the uploaded spec in `sessionStorage`, which lets a
 * reload pick the import up again. A convenience only: the page works from
 * React state, so a browser that blocks or has filled its storage must not stop
 * an upload, a Back or a save. Reads answer "nothing stored"; writes are best
 * effort.
 */
const SPEC_KEY = "import_spec_content";
const ORIGINAL_SPEC_KEY = "import_spec_original_content";

function read(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function remove(key: string): void {
  try {
    sessionStorage.removeItem(key);
  } catch {
    // Best effort.
  }
}

/** False when the browser would not store it. */
function write(key: string, value: string): boolean {
  try {
    sessionStorage.setItem(key, value);
    return true;
  } catch {
    // An older upload's text must not stay behind as if it were this one's.
    remove(key);
    return false;
  }
}

/** The text the page works on; after a conversion, the converted config. */
export const readImportSpec = () => read(SPEC_KEY);
export const storeImportSpec = (text: string) => write(SPEC_KEY, text);

/** The user's own words, as uploaded. */
export const readOriginalImportSpec = () => read(ORIGINAL_SPEC_KEY);
export const storeOriginalImportSpec = (text: string) =>
  write(ORIGINAL_SPEC_KEY, text);

export function clearImportSpec(): void {
  remove(SPEC_KEY);
  remove(ORIGINAL_SPEC_KEY);
}
