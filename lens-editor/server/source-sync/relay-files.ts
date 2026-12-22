/**
 * SyncFiles over the relay's server-token HTTP API -- the same authenticated
 * path the article importer writes through, never storage directly.
 */

import { posix } from "node:path";
import { createRelayDoc, readRelayDocText, resolveRelayDocIdByPath } from "../add-video/relay-docs";
import { defaultAttachmentRouteDeps, importAttachment } from "../attachments/routes";
import { PermanentImageError, type SyncFiles } from "./types";

/** "Chapter 1 - Capabilities" -> "chapter-1-capabilities" (attachment name stem). */
function stemOf(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60).replace(/-$/, "") || "synced";
}

const LENS_EDU_RAW = "https://raw.githubusercontent.com/Lens-Academy/lens-edu-staging/staging";

/**
 * Host image bytes in the top-level `folder`, in a file named after `name`
 * and the bytes' hash; resolves to the URL to embed. Outside Lens Edu (only
 * a local test folder) that is the path from the in-folder directory `fromDir`.
 */
export async function hostRelayImage(folder: string, name: string, bytes: Uint8Array, fromDir = "/"): Promise<string> {
  let path: string;
  try {
    // The MCP import_attachment path: type and size checks, dedup by content, hashed name.
    ({ path } = await importAttachment(
      { folder, content_base64: Buffer.from(bytes).toString("base64"), stem: stemOf(name) },
      defaultAttachmentRouteDeps(),
      () => true,
    ));
  } catch (err) {
    // 413/415/422: too large, not an image type Lens hosts, or empty -- retrying will not help.
    const status = (err as { status?: number }).status;
    if (status === 413 || status === 415 || status === 422) throw new PermanentImageError((err as Error).message);
    throw new Error(`Relay: hosting an image failed: ${(err as Error).message}`);
  }

  // The converters write `![alt](url "chart id")`, which has no `![[...]]`
  // form, so a synced image keeps the raw URL Lens Edu is published at.
  if (folder !== "Lens Edu") return posix.relative(fromDir, path);
  return `${LENS_EDU_RAW}${path.split("/").map(encodeURIComponent).join("/")}`;
}

/** Relay failures named as the relay's (not Google's), with the path. */
async function relay<T>(what: string, path: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    const message = (err as Error).message;
    // A 404 on write usually means the top-level folder name is wrong.
    const hint = what === "writing" && / 404\b/.test(message) ? ` (does the top-level folder "${path.split("/")[0]}" exist?)` : "";
    throw new Error(`Relay: ${what} "${path}" failed: ${message}${hint}`);
  }
}

export function relayFiles(): SyncFiles {
  return {
    read: (path) =>
      relay("reading", path, async () => {
        const id = await resolveRelayDocIdByPath(path);
        return id ? readRelayDocText(id) : null;
      }),

    write: (path, content) => relay("writing", path, () => createRelayDoc(path, content)),

    /** Beside `targetPath`, named after its file. */
    hostImage(targetPath, bytes) {
      const folder = targetPath.slice(0, targetPath.indexOf("/"));
      return hostRelayImage(folder, posix.basename(targetPath, ".md"), bytes, posix.dirname(targetPath.slice(folder.length)));
    },
  };
}
