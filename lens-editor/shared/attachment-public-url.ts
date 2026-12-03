/**
 * Folder -> public raw base URL of its attachments, as pushed by
 * relay-git-sync. The server can override this with ATTACHMENT_PUBLIC_URLS
 * (server/attachments/public-url.ts); the browser only knows the default.
 */
export const DEFAULT_PUBLIC_URLS =
  "Lens Edu=https://raw.githubusercontent.com/Lens-Academy/lens-edu-staging/staging";

/** Parse `Folder=https://base;Other=https://base2` into a map. */
export function parsePublicUrlMap(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of raw.split(";")) {
    const eq = entry.indexOf("=");
    if (eq === -1) continue;
    const folder = entry.slice(0, eq).trim();
    const base = entry.slice(eq + 1).trim().replace(/\/+$/, "");
    if (folder && base) out.set(folder, base);
  }
  return out;
}

/** The relay file behind a public attachment URL: `{ folder: "Lens Edu",
 *  path: "/attachments/x.png" }`, or null for any other URL. */
export function folderPathOfPublicUrl(
  url: string,
  raw: string = DEFAULT_PUBLIC_URLS,
): { folder: string; path: string } | null {
  for (const [folder, base] of parsePublicUrlMap(raw)) {
    if (!url.startsWith(`${base}/`)) continue;
    const rest = url.slice(base.length + 1).split(/[?#]/)[0];
    try {
      return { folder, path: `/${rest.split("/").map(decodeURIComponent).join("/")}` };
    } catch {
      return null;
    }
  }
  return null;
}
