import * as Y from "yjs";
import { fetchBytesWithTimeout, bytesToText } from "../fetch-timeout";

// The relay server is known to occasionally hang while background tasks keep
// running. Without a deadline, one hung relay call blocks its import job forever
// (and, in add-article, wedges the serialized write lock for ALL later jobs).
const RELAY_CHECK_TIMEOUT_MS = 30_000;
const RELAY_WRITE_TIMEOUT_MS = 60_000; // upserts/attachments carry larger payloads
// A folder scan touches every document (1,280 articles) and may load each one
// from storage.
const RELAY_SCAN_TIMEOUT_MS = 5 * 60_000;

// The production relay's id (root AGENTS.md); the local relay uses a0000000-….
const PRODUCTION_RELAY_ID = "cb696037-0f72-4e93-8717-4e433129d789";

export function getRelayConfig() {
  const url = process.env.RELAY_URL || "http://relay-server:8080";
  const token = process.env.RELAY_SERVER_TOKEN || "";
  const relayId = process.env.RELAY_ID || PRODUCTION_RELAY_ID;
  return { url, token, relayId };
}

/** Relay folder video transcripts live in, e.g. "Lens Edu/video_transcripts". */
export function relayTranscriptFolder(): string {
  return process.env.RELAY_TRANSCRIPT_FOLDER || "Lens Edu/video_transcripts";
}

/** Relay folder articles live in, e.g. "Lens Edu/articles". */
export function relayArticleFolder(): string {
  return process.env.RELAY_ARTICLE_FOLDER || "Lens Edu/articles";
}

/** Editor URL a relay document at this path opens under. */
export function editorOpenUrl(docPath: string): string {
  const editorBase =
    process.env.EDITOR_BASE_URL || "https://editor.lensacademy.org";
  return `${editorBase}/open/${encodeURI(docPath)}`;
}

/**
 * Create or update a document in Relay via the internal HTTP API.
 * Uses POST /doc/upsert — creates if new, replaces content if exists.
 */
async function upsertRelayDoc(
  filePath: string,
  content: string,
  signal?: AbortSignal,
  options: { overwrite?: boolean } = {},
): Promise<{ doc_id: string; path: string; created: boolean }> {
  const { url, token } = getRelayConfig();

  // Split "Folder Name/sub/path/file.md" into folder + path
  const slashIdx = filePath.indexOf("/");
  if (slashIdx === -1) {
    throw new Error(`Invalid file path (no folder): ${filePath}`);
  }
  const folder = filePath.slice(0, slashIdx);
  const path = "/" + filePath.slice(slashIdx + 1);

  const resp = await fetchBytesWithTimeout(`${url}/doc/upsert`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      folder,
      path,
      content,
      ...(options.overwrite ? { overwrite: true } : {}),
    }),
    timeoutMs: RELAY_WRITE_TIMEOUT_MS,
    signal,
  });

  if (!resp.ok) {
    throw new Error(
      `Relay upsert failed: ${resp.status} ${bytesToText(resp.bytes)}`,
    );
  }

  return JSON.parse(bytesToText(resp.bytes)) as {
    doc_id: string;
    path: string;
    created: boolean;
  };
}

/**
 * Create or replace a document and return its relay doc id.
 *
 * The id is what makes the document readable again later (see
 * readRelayDocText), which is how a background pass can tell whether the
 * document it wrote is still the one in the relay.
 */
export async function upsertRelayDocReturningId(
  filePath: string,
  content: string,
  signal?: AbortSignal,
): Promise<string> {
  const { doc_id } = await upsertRelayDoc(filePath, content, signal);
  return doc_id;
}

/**
 * A doc-scoped session on a relay document and its current state: mints a
 * full-access doc token with the server token and pulls the encoded state, the
 * same round-trip the editor does over websocket.
 */
async function loadRelayDoc(
  docId: string,
  signal?: AbortSignal,
): Promise<{ doc: Y.Doc; baseUrl: string; token: string }> {
  const { url, token } = getRelayConfig();

  const authResp = await fetchBytesWithTimeout(`${url}/doc/${docId}/auth`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ authorization: "full" }),
    timeoutMs: RELAY_WRITE_TIMEOUT_MS,
    signal,
  });
  if (!authResp.ok) {
    throw new Error(`Relay doc auth failed: ${authResp.status}`);
  }
  const auth = JSON.parse(bytesToText(authResp.bytes)) as {
    baseUrl: string;
    token: string;
  };

  const docResp = await fetchBytesWithTimeout(`${auth.baseUrl}/as-update`, {
    headers: { Authorization: `Bearer ${auth.token}` },
    timeoutMs: RELAY_WRITE_TIMEOUT_MS,
    signal,
  });
  if (!docResp.ok) {
    throw new Error(`Relay doc read failed: ${docResp.status}`);
  }

  const doc = new Y.Doc();
  Y.applyUpdate(doc, new Uint8Array(docResp.bytes));
  return { doc, ...auth };
}

/** The markdown of a document (its `contents` Y.Text). */
export async function readRelayDocText(
  docId: string,
  signal?: AbortSignal,
): Promise<string> {
  const { doc } = await loadRelayDoc(docId, signal);
  const text = doc.getText("contents").toString();
  doc.destroy();
  return text;
}

/**
 * Change a document in place: `edit` changes the loaded Y.Doc, and only what it
 * changed is sent back (POST <doc>/update), so text and authorship elsewhere in
 * the document are untouched, as when the editor writes. `edit` returns false
 * when it decided there is nothing to change, and nothing is sent. Returns
 * whether it sent anything. A collaborator's write between the load and the send
 * merges as any concurrent Yjs edit does.
 */
export async function editRelayDoc(
  docId: string,
  edit: (doc: Y.Doc) => boolean | void,
  signal?: AbortSignal,
): Promise<boolean> {
  const { doc, baseUrl, token } = await loadRelayDoc(docId, signal);
  try {
    const before = Y.encodeStateVector(doc);
    if (edit(doc) === false) return false;
    const after = Y.encodeStateVector(doc);
    if (after.length === before.length && after.every((b, i) => b === before[i])) return false;
    const update = Y.encodeStateAsUpdate(doc, before);
    const resp = await fetchBytesWithTimeout(`${baseUrl}/update`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" },
      body: update,
      timeoutMs: RELAY_WRITE_TIMEOUT_MS,
      signal,
    });
    if (!resp.ok) throw new Error(`Relay doc update failed: ${resp.status} ${bytesToText(resp.bytes)}`);
    return true;
  } finally {
    doc.destroy();
  }
}

/**
 * The relay doc id of the file at a full path ("Lens Edu/articles/x.md"), or
 * null when no file is there. The relay's /debug/resolve reads the folder's
 * filemeta_v0 (the source of truth, so it also finds files nobody has open,
 * which /doc/resolve's in-memory prefix match does not) and returns the doc
 * uuid; the id is "<relay id>-<uuid>".
 */
export async function resolveRelayDocIdByPath(
  filePath: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const { url, token, relayId } = getRelayConfig();
  const resp = await fetchBytesWithTimeout(
    `${url}/debug/resolve?${new URLSearchParams({ path: filePath }).toString()}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      timeoutMs: RELAY_CHECK_TIMEOUT_MS,
      signal,
    },
  );
  if (!resp.ok) {
    throw new Error(`Relay path lookup failed for ${filePath}: ${resp.status} ${bytesToText(resp.bytes)}`);
  }
  const { filemeta_uuid } = JSON.parse(bytesToText(resp.bytes)) as { filemeta_uuid: string | null };
  return filemeta_uuid ? `${relayId}-${filemeta_uuid}` : null;
}

/**
 * Change the markdown of the file at a full path in place: `change` maps its
 * text to the new text, and only the span between what the two share at the
 * start and at the end is rewritten (editRelayDoc), so the rest of the file
 * keeps its authors and edits made meanwhile merge. Returns whether the file
 * changed. Throws when no file is there.
 */
export async function editRelayDocText(
  filePath: string,
  change: (text: string) => string,
  signal?: AbortSignal,
): Promise<boolean> {
  const docId = await resolveRelayDocIdByPath(filePath, signal);
  if (!docId) throw new Error(`No file at ${filePath}`);
  return editRelayDocTextById(docId, change, signal);
}

/** editRelayDocText for a document whose id is known. */
export async function editRelayDocTextById(
  docId: string,
  change: (text: string) => string,
  signal?: AbortSignal,
): Promise<boolean> {
  return editRelayDoc(docId, (doc) => {
    const text = doc.getText("contents");
    const before = text.toString();
    const after = change(before);
    if (after === before) return false;
    let start = 0;
    while (start < before.length && start < after.length && before[start] === after[start]) start++;
    let end = 0;
    const most = Math.min(before.length, after.length) - start;
    while (end < most && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
    // Never split a surrogate pair: half of one does not survive encoding.
    if (/[\uD800-\uDBFF]/.test(before[start - 1] ?? "")) start--;
    if (/[\uDC00-\uDFFF]/.test(before[before.length - end] ?? "")) end--;
    doc.transact(() => {
      text.delete(start, before.length - start - end);
      text.insert(start, after.slice(start, after.length - end));
    });
  }, signal);
}

/** The current markdown of the file at a full path, or null when no file is
 *  there. */
export async function readRelayDocAtPath(
  filePath: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const docId = await resolveRelayDocIdByPath(filePath, signal);
  return docId ? readRelayDocText(docId, signal) : null;
}

/** Create a new document in Relay */
export async function createRelayDoc(
  filePath: string,
  content: string,
  signal?: AbortSignal,
): Promise<void> {
  await upsertRelayDoc(filePath, content, signal);
}

/**
 * Write a .json blob (a timestamps sidecar), replacing it in place when one is
 * already there. Plain createRelayDoc answers 409 for an existing blob; this
 * is for the one caller that means to replace it (a video re-import).
 */
export async function replaceRelayBlob(
  filePath: string,
  content: string,
  signal?: AbortSignal,
): Promise<void> {
  await upsertRelayDoc(filePath, content, signal, { overwrite: true });
}

/** Update an existing document with new content */
export async function updateRelayDoc(
  filePath: string,
  _oldContent: string,
  newContent: string,
  signal?: AbortSignal,
): Promise<void> {
  await upsertRelayDoc(filePath, newContent, signal);
}

/**
 * Check which paths already exist in a relay folder.
 * Returns a map of path → boolean.
 */
export async function checkRelayDocsExist(
  paths: string[],
  signal?: AbortSignal,
): Promise<Record<string, boolean>> {
  if (paths.length === 0) return {};

  const { url, token } = getRelayConfig();

  // All paths share the same folder prefix — extract from first path
  const slashIdx = paths[0].indexOf("/");
  if (slashIdx === -1) {
    throw new Error(`Invalid file path (no folder): ${paths[0]}`);
  }
  const folder = paths[0].slice(0, slashIdx);

  // Strip folder prefix from all paths, add leading /
  const relPaths = paths.map((p) => {
    const idx = p.indexOf("/");
    return "/" + p.slice(idx + 1);
  });

  const resp = await fetchBytesWithTimeout(`${url}/doc/check`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ folder, paths: relPaths }),
    timeoutMs: RELAY_CHECK_TIMEOUT_MS,
    signal,
  });

  if (!resp.ok) {
    throw new Error(
      `Relay check failed: ${resp.status} ${bytesToText(resp.bytes)}`,
    );
  }

  const data = JSON.parse(bytesToText(resp.bytes)) as {
    exists: Record<string, boolean>;
  };

  // Re-map back to full paths (folder/path)
  const result: Record<string, boolean> = {};
  for (let i = 0; i < paths.length; i++) {
    result[paths[i]] = data.exists[relPaths[i]] ?? false;
  }
  return result;
}

/**
 * Check which video IDs already have documents on the relay.
 * Searches document frontmatter for YouTube URLs containing each video ID.
 * Returns a map of video_id → matched relative path (or null if not found).
 */
export async function checkRelayVideoIds(
  videoIds: string[],
  signal?: AbortSignal,
): Promise<Record<string, string | null>> {
  const files = await checkRelayVideoFiles(videoIds, signal);
  return Object.fromEntries(Object.entries(files).map(([id, paths]) => [id, paths[0] ?? null]));
}

/**
 * Every transcript file that holds each video, in path order (a library can
 * hold two copies of one video). Paths are relative to the top folder, as in
 * checkRelayVideoIds.
 */
export async function checkRelayVideoFiles(
  videoIds: string[],
  signal?: AbortSignal,
): Promise<Record<string, string[]>> {
  if (videoIds.length === 0) return {};

  const { url, token } = getRelayConfig();

  const relayFolder = relayTranscriptFolder();
  const slashIdx = relayFolder.indexOf("/");
  const folder = slashIdx !== -1 ? relayFolder.slice(0, slashIdx) : relayFolder;
  const subfolder =
    slashIdx !== -1 ? relayFolder.slice(slashIdx + 1) : undefined;

  const resp = await fetchBytesWithTimeout(`${url}/doc/check-video-ids`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ folder, subfolder, video_ids: videoIds }),
    timeoutMs: RELAY_CHECK_TIMEOUT_MS,
    signal,
  });

  if (!resp.ok) {
    throw new Error(
      `Relay check-video-ids failed: ${resp.status} ${bytesToText(resp.bytes)}`,
    );
  }

  const data = JSON.parse(bytesToText(resp.bytes)) as {
    found: Record<string, string | null>;
    all?: Record<string, string[]>;
  };
  // A relay from before `all` names only the first file.
  return Object.fromEntries(
    Object.entries(data.found).map(([id, path]) => [id, data.all?.[id] ?? (path ? [path] : [])]),
  );
}

/**
 * Check which source URLs already have an article document on the relay.
 * Matches the `source_url` frontmatter field (normalized) — the URL-based
 * duplicate check the add-article importer uses. Returns a map of source_url →
 * matched relative path (or null if not found).
 */
export async function checkRelayArticleUrls(
  sourceUrls: string[],
  signal?: AbortSignal,
): Promise<{
  found: Record<string, string | null>;
  stubs: Record<string, { path: string; content: string } | null>;
}> {
  if (sourceUrls.length === 0) return { found: {}, stubs: {} };

  const { url, token } = getRelayConfig();

  const relayFolder = relayArticleFolder();
  const slashIdx = relayFolder.indexOf("/");
  const folder = slashIdx !== -1 ? relayFolder.slice(0, slashIdx) : relayFolder;
  const subfolder =
    slashIdx !== -1 ? relayFolder.slice(slashIdx + 1) : undefined;

  const resp = await fetchBytesWithTimeout(`${url}/doc/check-source-urls`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ folder, subfolder, source_urls: sourceUrls }),
    timeoutMs: RELAY_CHECK_TIMEOUT_MS,
    signal,
  });

  if (!resp.ok) {
    throw new Error(
      `Relay check-source-urls failed: ${resp.status} ${bytesToText(resp.bytes)}`,
    );
  }

  const data = JSON.parse(bytesToText(resp.bytes)) as {
    found: Record<string, string | null>;
    stubs?: Record<string, { path: string; content: string } | null>;
  };
  return { found: data.found, stubs: data.stubs ?? {} };
}

/** One document of a `POST /doc/frontmatters` scan. */
export interface RelayDocFrontmatter {
  /** Full path, e.g. "Lens Edu/articles/x.md". */
  path: string;
  /** The raw leading `---` block, or "" when it has none. */
  frontmatter: string;
}

/** The frontmatter of every document under a relay folder ("Lens Edu/articles"). */
export async function listRelayFrontmatters(
  folderPath: string,
  signal?: AbortSignal,
): Promise<RelayDocFrontmatter[]> {
  const { url, token } = getRelayConfig();
  const slashIdx = folderPath.indexOf("/");
  const folder = slashIdx !== -1 ? folderPath.slice(0, slashIdx) : folderPath;
  const subfolder = slashIdx !== -1 ? folderPath.slice(slashIdx + 1) : undefined;

  const resp = await fetchBytesWithTimeout(`${url}/doc/frontmatters`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ folder, subfolder }),
    timeoutMs: RELAY_SCAN_TIMEOUT_MS,
    signal,
  });
  if (!resp.ok) {
    throw new Error(
      `Relay frontmatter scan failed for ${folderPath}: ${resp.status} ${bytesToText(resp.bytes)}`,
    );
  }
  return (JSON.parse(bytesToText(resp.bytes)) as { docs: RelayDocFrontmatter[] }).docs;
}

export interface LinkSourceRequest {
  /** The page holding the links. */
  docId: string;
  /** Every spelling to replace. */
  urls: string[];
  /** Full relay path of the library copy, e.g. "Lens Edu/articles/x.md". */
  target: string;
  /** Label for a link that has none; the relay falls back to the file name. */
  title?: string;
  actor: string;
  author: string;
  /** Follow the human-text edit policy instead of changing the page directly. */
  protectHuman: boolean;
}

/** How many links on the page each swap touched. */
export interface LinkSourceResult {
  linked: number;
  suggested: number;
  unswappable: number;
}

const LINK_REFUSALS = {
  doc_not_found: "The page no longer exists",
  target_missing: "The relay can't find the library copy",
  page_not_eligible: "This page can't link to the library: it is in Lens Edu or _trash, or is itself an imported or synced file",
};

/** A swap the relay answered with one of its refusal codes. Anything else
 *  (no answer, a 5xx, a relay without the route) is a plain Error. */
export class RelayLinkError extends Error {
  readonly code: keyof typeof LINK_REFUSALS;
  constructor(code: keyof typeof LINK_REFUSALS) {
    super(LINK_REFUSALS[code]);
    this.name = "RelayLinkError";
    this.code = code;
  }
}

function linkRefusal(body: string): keyof typeof LINK_REFUSALS | null {
  try {
    const { error } = JSON.parse(body) as { error?: string };
    return error && error in LINK_REFUSALS ? (error as keyof typeof LINK_REFUSALS) : null;
  } catch {
    return null;
  }
}

/** Replace a page's links to a source with wikilinks to its library copy. */
export async function linkRelaySource(
  request: LinkSourceRequest,
  signal?: AbortSignal,
): Promise<LinkSourceResult> {
  const { url, token } = getRelayConfig();
  const resp = await fetchBytesWithTimeout(`${url}/doc/link-source`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      doc_id: request.docId,
      urls: request.urls,
      target: request.target,
      title: request.title,
      actor: request.actor,
      author: request.author,
      protect_human: request.protectHuman,
    }),
    timeoutMs: RELAY_WRITE_TIMEOUT_MS,
    signal,
  });
  const text = bytesToText(resp.bytes);
  if (resp.ok) return JSON.parse(text) as LinkSourceResult;
  const refusal = linkRefusal(text);
  if (refusal) throw new RelayLinkError(refusal);
  throw new Error(`Relay link-source failed: ${resp.status} ${text}`);
}

/** Reply of the relay's `POST /doc/attachment`. */
export interface RelayAttachmentResult {
  doc_id: string;
  uuid: string;
  /** Full path, e.g. "Lens Edu/attachments/x.png". */
  path: string;
  /** sha256 of the bytes now stored at `path`. */
  hash: string;
  created: boolean;
  overwritten: boolean;
}

/** The path already holds different bytes and `overwrite` was not set. */
export class RelayAttachmentConflictError extends Error {
  readonly path: string;
  readonly existingHash: string;
  constructor(path: string, existingHash: string, message: string) {
    super(message);
    this.name = "RelayAttachmentConflictError";
    this.path = path;
    this.existingHash = existingHash;
  }
}

/**
 * Upload a binary attachment (e.g. a figure image extracted from a PDF) to the
 * relay and register it as a `filemeta_v0` "image" entry. `folder` is the
 * relay folder's top segment (e.g. "Lens Edu"); `inFolderPath` is the path
 * within it (e.g. "/attachments/x.png").
 *
 * Create-only unless `overwrite`: the same bytes at an existing path is a
 * no-op success (`created:false`); different bytes throw
 * [`RelayAttachmentConflictError`] carrying the existing hash so the caller
 * can pick another name. With `overwrite` the relay keeps the file id and
 * swaps the bytes (`overwritten:true`).
 */
export async function createRelayAttachment(
  folder: string,
  inFolderPath: string,
  data: Uint8Array,
  mimetype: string,
  signal?: AbortSignal,
  opts: { overwrite?: boolean } = {},
): Promise<RelayAttachmentResult> {
  const { url, token } = getRelayConfig();
  const qs = new URLSearchParams({ folder, path: inFolderPath, mimetype });
  if (opts.overwrite) qs.set("overwrite", "true");

  const resp = await fetchBytesWithTimeout(
    `${url}/doc/attachment?${qs.toString()}`,
    {
      method: "POST",
      headers: {
        "Content-Type": mimetype,
        Authorization: `Bearer ${token}`,
      },
      body: data,
      timeoutMs: RELAY_WRITE_TIMEOUT_MS,
      signal,
    },
  );

  const text = bytesToText(resp.bytes);
  if (resp.status === 409) {
    let existingHash = "";
    let message = `Relay attachment conflict at ${inFolderPath}`;
    try {
      const parsed = JSON.parse(text) as { error?: string; existing_hash?: string };
      existingHash = parsed.existing_hash ?? "";
      if (parsed.error) message = parsed.error;
    } catch {
      /* non-JSON 409 body */
    }
    throw new RelayAttachmentConflictError(inFolderPath, existingHash, message);
  }
  if (!resp.ok) {
    throw new Error(
      `Relay attachment upload failed: ${resp.status} ${text}`,
    );
  }
  return JSON.parse(text) as RelayAttachmentResult;
}

/**
 * Is a blob with these exact bytes already in the folder? Returns the
 * in-folder path (e.g. "/attachments/x.png") and ids, or null.
 */
export async function findRelayAttachmentByHash(
  folder: string,
  sha256: string,
  signal?: AbortSignal,
): Promise<{ path: string; uuid: string; doc_id: string; mimetype: string | null } | null> {
  const { url, token } = getRelayConfig();
  const qs = new URLSearchParams({ folder, sha256 });
  const resp = await fetchBytesWithTimeout(
    `${url}/doc/attachment/by-hash?${qs.toString()}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      timeoutMs: RELAY_CHECK_TIMEOUT_MS,
      signal,
    },
  );
  if (!resp.ok) {
    throw new Error(
      `Relay attachment lookup failed: ${resp.status} ${bytesToText(resp.bytes)}`,
    );
  }
  const data = JSON.parse(bytesToText(resp.bytes)) as {
    found: boolean;
    path?: string;
    uuid?: string;
    doc_id?: string;
    mimetype?: string | null;
  };
  if (!data.found || !data.path || !data.uuid) return null;
  return {
    path: data.path,
    uuid: data.uuid,
    doc_id: data.doc_id ?? "",
    mimetype: data.mimetype ?? null,
  };
}
