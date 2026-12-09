/**
 * Public raw URL of an attachment once relay-git-sync has pushed it.
 *
 * The mapping folder -> raw base URL comes from ATTACHMENT_PUBLIC_URLS
 * (`Folder=https://base;Other=https://base2`), the same variable the relay
 * reads for the MCP import_attachment reply. Without it the historical
 * `Lens Edu` -> lens-edu-staging mapping applies, so imports keep producing
 * the URLs they always have.
 */
import { DEFAULT_PUBLIC_URLS, parsePublicUrlMap } from "../../shared/attachment-public-url";

export { parsePublicUrlMap };

export const PUBLIC_URLS_ENV = "ATTACHMENT_PUBLIC_URLS";

/** Raw base URL for a top-level relay folder, or null when unpublished. */
export function publicBaseUrlForFolder(folder: string): string | null {
  const raw = process.env[PUBLIC_URLS_ENV]?.trim() || DEFAULT_PUBLIC_URLS;
  return parsePublicUrlMap(raw).get(folder) ?? null;
}

/** Public URL for an in-folder path (`/attachments/x.png`), or null when the
 *  folder has no public base. Path segments are percent-encoded. */
export function attachmentPublicUrl(folder: string, inFolderPath: string): string | null {
  const base = publicBaseUrlForFolder(folder);
  if (!base) return null;
  const encoded = inFolderPath
    .replace(/^\/+/, "")
    .split("/")
    .map(encodeURIComponent)
    .join("/");
  return `${base}/${encoded}`;
}
