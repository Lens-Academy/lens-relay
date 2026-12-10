use crate::doc_resolver::{read_folder_name, DocInfo, DocumentResolver};
use crate::doc_sync::DocWithSyncKv;
use crate::link_parser::{
    compute_wikilink_move_edits, compute_wikilink_rename_edits,
    compute_wikilink_rename_edits_resolved, extract_wikilinks,
};
use dashmap::DashMap;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, RwLock};
use tokio::sync::mpsc;
use tokio::time::{Duration, Instant};
use yrs::{Any, Doc, GetString, Map, MapRef, Out, ReadTxn, Text, Transact, WriteTxn};

/// Transaction origin for link-indexer rewrites. The doc_sync update observer
/// matches on this to skip re-queueing derived-index work for the indexer's
/// own writes (see `DocWithSyncKv`).
pub const LINK_INDEXER_ORIGIN: &str = "link-indexer";

// ---------------------------------------------------------------------------
// parse_doc_id
// ---------------------------------------------------------------------------

/// Parse a doc_id into (relay_id, doc_uuid).
///
/// Format: "relay_id-doc_uuid" where both are UUIDs (36 chars: 8-4-4-4-12)
/// Example: "cb696037-0f72-4e93-8717-4e433129d789-f7c85d0f-8bb4-4a03-80b5-408498d77c52"
///
/// Returns None if the format is invalid.
pub fn parse_doc_id(doc_id: &str) -> Option<(&str, &str)> {
    // UUID is 36 chars: 8-4-4-4-12 with hyphens
    // Full doc_id is: 36 (relay_id) + 1 (hyphen) + 36 (doc_uuid) = 73 chars
    if doc_id.len() >= 73 && doc_id.as_bytes()[36] == b'-' {
        let relay_id = &doc_id[..36];
        let doc_uuid = &doc_id[37..];
        Some((relay_id, doc_uuid))
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// `path` without a final `.md` (any case).
pub fn without_terminal_md(path: &str) -> &str {
    let suffix_start = path.len().saturating_sub(3);
    match path.get(suffix_start..) {
        Some(suffix) if suffix.eq_ignore_ascii_case(".md") => &path[..suffix_start],
        _ => path,
    }
}

fn has_terminal_html(path: &str) -> bool {
    let suffix_start = path.len().saturating_sub(5);
    path.get(suffix_start..)
        .is_some_and(|suffix| suffix.eq_ignore_ascii_case(".html"))
}

/// Whether a wikilink can point at this filemeta entry: a Markdown document,
/// or an HTML page (widgets are `widgets/<name>.html`, stored as type "file").
/// Port of the frontend's `isLinkTarget()` in document-resolver.ts. Images
/// are targets too, of links that name an image (`![[pic.png]]`, see
/// `image_embed_path`), so that a rename rewrites the embeds and a delete
/// sees them.
pub fn is_link_target(path: &str, entry_type: &str) -> bool {
    has_terminal_html(path) || entry_type == "markdown" || entry_type == "image"
}

/// Whether a link names an image the course site shows (lens-platform
/// content_processor/src/image-embeds.ts IMAGE_FILE).
fn is_image_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

/// The path from the shared folder's root that the course site loads for an
/// image embed's target (lens-platform content_processor/src/image-embeds.ts
/// imageEmbedPath): leading `./`, `../` and `/` dropped, a bare name in
/// attachments/.
fn image_embed_path(target: &str) -> String {
    let mut path = target.trim();
    while let Some(rest) = path
        .strip_prefix("../")
        .or_else(|| path.strip_prefix("./"))
        .or_else(|| path.strip_prefix('/'))
    {
        path = rest;
    }
    if path.contains('/') {
        path.to_string()
    } else {
        format!("attachments/{}", path)
    }
}

/// The other file a link without an extension could mean: `x.html` for
/// `x.md` and `x.md` for `x.html`. A folder may not hold both, because
/// `[[x]]` could not tell them apart.
pub fn twin_path(path: &str) -> Option<String> {
    if has_terminal_html(path) {
        Some(format!("{}.md", &path[..path.len() - 5]))
    } else if without_terminal_md(path).len() != path.len() {
        Some(format!("{}.html", without_terminal_md(path)))
    } else {
        None
    }
}

/// The path of an entry in `filemeta` that is `path`'s twin (case-insensitive,
/// as links resolve), other than the file `except_id` itself (a file moving
/// from x.md to x.html is not its own twin).
pub fn find_twin_in_filemeta(
    filemeta: &MapRef,
    txn: &impl ReadTxn,
    path: &str,
    except_id: Option<&str>,
) -> Option<String> {
    let twin = twin_path(path)?.to_lowercase();
    filemeta.iter(txn).find_map(|(entry_path, value)| {
        if entry_path.to_lowercase() != twin {
            return None;
        }
        let id = extract_id_from_filemeta_entry(&value, txn);
        if except_id.is_some() && id.as_deref() == except_id {
            return None;
        }
        Some(entry_path.to_string())
    })
}

/// The message for a create or move refused because of a twin.
pub fn twin_conflict_message(path: &str, twin: &str) -> String {
    format!(
        "Cannot use '{}': '{}' exists in the same folder. A .md and a .html file cannot share a name, because a link like [[name]] could not tell them apart.",
        path, twin
    )
}

/// Resolve a page name relative to the directory containing `current_file_path`.
/// Returns an absolute filemeta path with `.md` extension, or with `.html` when
/// the page name ends in `.html`.
///
/// Port of frontend's `resolveRelative()` in document-resolver.ts.
///
/// Example: `resolve_relative("/Notes/Source.md", "../Ideas")` → `"/Ideas.md"`
pub fn resolve_relative(current_file_path: &str, page_name: &str) -> String {
    let page_name = without_terminal_md(page_name);
    let (page_name, extension) = if has_terminal_html(page_name) {
        (&page_name[..page_name.len() - 5], ".html")
    } else {
        (page_name, ".md")
    };
    let last_slash = current_file_path.rfind('/').unwrap_or(0);
    let dir = &current_file_path[..last_slash];
    let mut segments: Vec<&str> = dir.split('/').filter(|s| !s.is_empty()).collect();

    for part in page_name.split('/') {
        if part == ".." {
            if !segments.is_empty() {
                segments.pop();
            }
        } else if part != "." && !part.is_empty() {
            segments.push(part);
        }
    }

    if segments.is_empty() {
        // Edge case: resolved to root with just a filename
        format!("/{}", extension)
    } else {
        format!("/{}{}", segments.join("/"), extension)
    }
}

/// Extract the "id" field from a filemeta_v0 entry value.
///
/// filemeta_v0 entries can be stored as either:
/// - `Out::YMap(MapRef)` — from Rust/Yrs code using MapPrelim (unit tests, server-side writes)
/// - `Out::Any(Any::Map(HashMap))` — from JavaScript Y.js clients setting plain objects
pub fn extract_id_from_filemeta_entry(value: &Out, txn: &impl ReadTxn) -> Option<String> {
    match value {
        Out::YMap(meta_map) => {
            if let Some(Out::Any(Any::String(ref id))) = meta_map.get(txn, "id") {
                Some(id.to_string())
            } else {
                None
            }
        }
        Out::Any(Any::Map(ref map)) => {
            if let Some(Any::String(ref id)) = map.get("id") {
                Some(id.to_string())
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Extract the "type" field from a filemeta_v0 entry value.
///
/// Parallel to `extract_id_from_filemeta_entry`. Handles both `Out::YMap` and `Out::Any(Any::Map)`.
pub fn extract_type_from_filemeta_entry(value: &Out, txn: &impl ReadTxn) -> Option<String> {
    match value {
        Out::YMap(meta_map) => {
            if let Some(Out::Any(Any::String(ref t))) = meta_map.get(txn, "type") {
                Some(t.to_string())
            } else {
                None
            }
        }
        Out::Any(Any::Map(ref map)) => {
            if let Some(Any::String(ref t)) = map.get("type") {
                Some(t.to_string())
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Extract the "hash" field from a filemeta_v0 entry value (blob files only).
///
/// Parallel to `extract_id_from_filemeta_entry`. Handles both `Out::YMap` and `Out::Any(Any::Map)`.
pub fn extract_hash_from_filemeta_entry(value: &Out, txn: &impl ReadTxn) -> Option<String> {
    match value {
        Out::YMap(meta_map) => {
            if let Some(Out::Any(Any::String(ref h))) = meta_map.get(txn, "hash") {
                Some(h.to_string())
            } else {
                None
            }
        }
        Out::Any(Any::Map(ref map)) => {
            if let Some(Any::String(ref h)) = map.get("hash") {
                Some(h.to_string())
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Ensure all ancestor folder entries exist in filemeta_v0 and the legacy docs map.
///
/// For a path like "/Projects/Alpha/Document.md", creates entries for
/// "/Projects" and "/Projects/Alpha" if they don't already exist.
///
/// Returns the number of entries created.
pub fn ensure_ancestor_folders(
    filemeta: &MapRef,
    docs_map: &MapRef,
    txn: &mut yrs::TransactionMut,
    path: &str,
) -> usize {
    let parts: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    if parts.len() <= 1 {
        return 0;
    }
    let mut created = 0;
    for i in 1..parts.len() {
        let ancestor = format!("/{}", parts[..i].join("/"));
        if filemeta.get(txn, &ancestor).is_some() {
            continue;
        }
        let folder_uuid = uuid::Uuid::new_v4().to_string();
        let mut map = std::collections::HashMap::new();
        map.insert("id".to_string(), Any::String(folder_uuid.clone().into()));
        map.insert("type".to_string(), Any::String("folder".into()));
        map.insert("version".to_string(), Any::Number(0.0));
        filemeta.insert(txn, &*ancestor, Any::Map(map.into()));
        docs_map.insert(txn, &*ancestor, Any::String(folder_uuid.into()));
        created += 1;
    }
    created
}

// ---------------------------------------------------------------------------
// Trash folder conventions (shared by the relay's `delete` tool, `move`, and
// the purge sweep).
// ---------------------------------------------------------------------------

/// Top-level folder inside every shared folder that holds trashed entries.
pub const TRASH_DIR: &str = "_trash";
/// In-folder path of the trash root, e.g. `/_trash`.
pub const TRASH_ROOT: &str = "/_trash";
/// `filemeta_v0` field (unix ms) stamped on every trashed entry. Cleared by
/// `move` when an entry leaves the trash; absent entries under `/_trash/`
/// are stamped by the purge sweep on first sight.
pub const TRASHED_AT_FIELD: &str = "trashed_at";

/// True when an in-folder path (leading slash) is the trash root or inside it.
pub fn is_trash_path(in_folder_path: &str) -> bool {
    in_folder_path == TRASH_ROOT || in_folder_path.starts_with("/_trash/")
}

/// Read `trashed_at` (unix ms) from extracted filemeta fields.
pub fn trashed_at_from_fields(fields: &HashMap<String, Any>) -> Option<u64> {
    match fields.get(TRASHED_AT_FIELD) {
        Some(Any::Number(n)) if *n >= 0.0 => Some(*n as u64),
        Some(Any::BigInt(n)) if *n >= 0 => Some(*n as u64),
        _ => None,
    }
}

/// Drop `trashed_at` from the fields of an entry whose destination is
/// outside the trash (a restore). Entries moved within or into the trash
/// keep whatever stamp they have.
pub fn clear_trashed_at_if_restored(fields: &mut HashMap<String, Any>, new_path: &str) {
    if !is_trash_path(new_path) {
        fields.remove(TRASHED_AT_FIELD);
    }
}

/// Find the filemeta path key for a given UUID by scanning all entries.
/// Returns `None` if the UUID is not found in the filemeta map.
pub fn find_path_for_uuid(filemeta: &MapRef, txn: &impl ReadTxn, uuid: &str) -> Option<String> {
    for (path, value) in filemeta.iter(txn) {
        if let Some(id) = extract_id_from_filemeta_entry(&value, txn) {
            if id == uuid {
                return Some(path.to_string());
            }
        }
    }
    None
}

/// Read a backlinks array for a given target UUID from a backlinks_v0 Y.Map.
pub fn read_backlinks_array(
    backlinks: &MapRef,
    txn: &impl ReadTxn,
    target_uuid: &str,
) -> Vec<String> {
    backlinks
        .get(txn, target_uuid)
        .and_then(|v| {
            if let Out::Any(Any::Array(arr)) = v {
                Some(
                    arr.iter()
                        .filter_map(|item| {
                            if let Any::String(s) = item {
                                Some(s.to_string())
                            } else {
                                None
                            }
                        })
                        .collect(),
                )
            } else {
                None
            }
        })
        .unwrap_or_default()
}

/// An entry in the virtual filesystem tree that unifies all folder docs.
/// Virtual paths include the folder name prefix, e.g., "/Relay Folder 1/Notes/Ideas.md".
#[derive(Debug, Clone)]
pub struct VirtualEntry {
    /// Virtual path: "/{folder_name}{filemeta_path}", e.g., "/Lens/Notes/Ideas.md"
    pub virtual_path: String,
    /// Entry type: "markdown", "folder", etc.
    pub entry_type: String,
    /// Document UUID
    pub id: String,
    /// Index of the folder doc this entry came from
    pub folder_idx: usize,
}

/// The lower-case virtual paths a wikilink could mean, best first: relative
/// to the source's directory, then absolute; each `.md` path followed by its
/// `.html` twin for a link without an extension.
fn wikilink_candidate_paths(link_name: &str, source_virtual_path: Option<&str>) -> Vec<String> {
    let stripped = without_terminal_md(link_name);
    // [[x.md]] names the Markdown file: no .html fallback, as in the content processor
    let names_md = stripped.len() != link_name.len();
    let link_name = stripped;
    let relative_path = source_virtual_path.map(|svp| resolve_relative(svp, link_name));
    let absolute_path = if has_terminal_html(link_name) {
        format!("/{}", link_name)
    } else {
        format!("/{}.md", link_name)
    };

    // Candidates in priority order: an image where the course site finds it,
    // in the source's shared folder; then each .md path followed by its .html
    // twin, for a link without an extension.
    let mut candidates: Vec<String> = Vec::with_capacity(5);
    if is_image_name(link_name) {
        if let Some(folder) = source_virtual_path.and_then(|p| p.split('/').find(|s| !s.is_empty()))
        {
            candidates.push(format!("/{}/{}", folder, image_embed_path(link_name)).to_lowercase());
        }
    }
    for path in relative_path.iter().chain(std::iter::once(&absolute_path)) {
        let lower = path.to_lowercase();
        match lower.strip_suffix(".md") {
            Some(stem) if !names_md => {
                let html = format!("{}.html", stem);
                candidates.push(lower);
                candidates.push(html);
            }
            _ => candidates.push(lower),
        }
    }
    candidates
}

/// Lower case for comparing names, the same whatever surrounds a letter
/// (`str::to_lowercase` picks a Greek sigma's form by its position in the
/// word, so a name would not always match itself inside a longer text).
fn fold_case(text: &str) -> String {
    if text.is_ascii() {
        return text.to_ascii_lowercase();
    }
    text.chars()
        .flat_map(|c| c.to_lowercase())
        .map(|c| if c == 'ς' { 'σ' } else { c })
        .collect()
}

/// The file name a wikilink ends in, case-folded and without `.md` or
/// `.html`: "notes/Old.md" -> "old". Except for a link that ends in a `.` or
/// `..` segment, a link can only resolve to a file whose name, read the same
/// way, is this; so it serves to pick out the links worth resolving.
fn wikilink_file_name(link_name: &str) -> String {
    let mut name = link_name
        .rsplit('/')
        .find(|part| !part.is_empty() && *part != "." && *part != "..")
        .unwrap_or("");
    // The resolver strips `.md` more than once ("x.md.md" finds x.md).
    while without_terminal_md(name).len() != name.len() {
        name = without_terminal_md(name);
    }
    if has_terminal_html(name) {
        name = &name[..name.len() - 5];
    }
    fold_case(name)
}

/// Resolve a wikilink in the virtual filesystem tree.
///
/// Algorithm (matches frontend's `resolvePageName()` exactly):
/// 1. Relative: resolve link_name from source's directory, case-insensitive
/// 2. Absolute (fallback): /{link_name}.md, case-insensitive
///
/// At each step a link without an extension finds `{name}.md`, and failing
/// that `{name}.html`; `[[name.md]]` and `[[name.html]]` find only that file. Only link
/// targets (see `is_link_target`) match.
pub fn resolve_in_virtual_tree<'a>(
    link_name: &str,
    source_virtual_path: Option<&str>,
    entries: &'a [VirtualEntry],
) -> Option<&'a VirtualEntry> {
    let candidates = wikilink_candidate_paths(link_name, source_virtual_path);

    let mut best: Option<(usize, &VirtualEntry)> = None;
    for entry in entries {
        if !is_link_target(&entry.virtual_path, &entry.entry_type) {
            continue;
        }
        let lower_entry = entry.virtual_path.to_lowercase();
        if let Some(rank) = candidates.iter().position(|c| *c == lower_entry) {
            if best.map_or(true, |(best_rank, _)| rank < best_rank) {
                if rank == 0 {
                    return Some(entry);
                }
                best = Some((rank, entry));
            }
        }
    }

    best.map(|(_, entry)| entry)
}

/// [`resolve_in_virtual_tree`] over a hash index of the entries' lower-case
/// paths, for callers that resolve many links against one tree: building it
/// costs one pass, each resolve a handful of lookups. Same results, including
/// which entry wins when two share a lower-case path (the first one).
pub struct VirtualTreeIndex<'a> {
    by_lower_path: HashMap<String, &'a VirtualEntry>,
}

impl<'a> VirtualTreeIndex<'a> {
    pub fn new(entries: &'a [VirtualEntry]) -> Self {
        let mut by_lower_path = HashMap::with_capacity(entries.len());
        for entry in entries {
            if is_link_target(&entry.virtual_path, &entry.entry_type) {
                by_lower_path
                    .entry(entry.virtual_path.to_lowercase())
                    .or_insert(entry);
            }
        }
        Self { by_lower_path }
    }

    pub fn resolve(
        &self,
        link_name: &str,
        source_virtual_path: Option<&str>,
    ) -> Option<&'a VirtualEntry> {
        wikilink_candidate_paths(link_name, source_virtual_path)
            .iter()
            .find_map(|c| self.by_lower_path.get(c).copied())
    }
}

/// Compute wikilink text that resolves from `source_virtual_path` to `target_virtual_path`.
///
/// Both paths include folder prefix: "/{folder}/{path}.md"
/// Returns the page-name portion (no .md or .html extension) for use inside
/// `[[ ]]`; links to HTML pages leave out the extension too, as widget links do.
///
/// Examples:
/// - `("/Lens/Getting Started.md", "/Lens/Archive/Welcome.md")` → `"Archive/Welcome"`
/// - `("/Lens/Notes/Ideas.md", "/Lens/Archive/Welcome.md")` → `"../Archive/Welcome"`
/// - `("/Lens/Getting Started.md", "/Lens Edu/Welcome.md")` → `"../Lens Edu/Welcome"`
/// - `("/Lens/Getting Started.md", "/Lens/Welcome.md")` → `"Welcome"`
pub fn compute_relative_wikilink(source_virtual_path: &str, target_virtual_path: &str) -> String {
    // Extract source directory segments (everything before last '/')
    let source_dir = &source_virtual_path[..source_virtual_path.rfind('/').unwrap_or(0)];
    let source_segments: Vec<&str> = source_dir.split('/').filter(|s| !s.is_empty()).collect();

    // Extract target segments: strip .md or .html, split by '/', skip leading empty
    let target_no_ext = target_virtual_path
        .strip_suffix(".md")
        .or_else(|| target_virtual_path.strip_suffix(".html"))
        .unwrap_or(target_virtual_path);
    let target_segments: Vec<&str> = target_no_ext.split('/').filter(|s| !s.is_empty()).collect();

    // Find common prefix length (case-insensitive)
    let common_len = source_segments
        .iter()
        .zip(target_segments.iter())
        .take_while(|(a, b)| a.to_lowercase() == b.to_lowercase())
        .count();

    // Build path: ".." for each remaining source segment, then remaining target segments
    let ups = source_segments.len() - common_len;
    let remaining_target = &target_segments[common_len..];

    let mut parts: Vec<&str> = Vec::new();
    for _ in 0..ups {
        parts.push("..");
    }
    parts.extend_from_slice(remaining_target);

    parts.join("/")
}

/// `new_name` (from [`compute_relative_wikilink`], which leaves the extension
/// out) with the `.md` or `.html` that `link_name` was written with, while the
/// file it points at has that extension. A move changes where a link points,
/// not how it is written: [[a/x.html]] becomes [[b/x.html]] and [[a/x]]
/// becomes [[b/x]]. [[x.md]] loses its `.md` when x.md becomes x.html, as
/// [[x.md]] never finds an HTML page.
fn with_written_extension(new_name: String, link_name: &str, target_virtual_path: &str) -> String {
    let stem_len = if has_terminal_html(link_name) {
        link_name.len() - 5
    } else {
        without_terminal_md(link_name).len()
    };
    let written = &link_name[stem_len..];
    let target_extension = if has_terminal_html(target_virtual_path) {
        ".html"
    } else {
        ".md"
    };
    if !written.is_empty() && written.eq_ignore_ascii_case(target_extension) {
        new_name + written
    } else {
        new_name
    }
}

/// Snapshot a single folder doc's filemeta into VirtualEntry list.
///
/// Used by `index_document` to read folder metadata under a short-lived lock
/// without holding locks on other folders simultaneously.
/// Returns (folder_name, entries).
pub fn snapshot_folder_entries(
    folder_doc: &Doc,
    folder_doc_id: &str,
    folder_idx: usize,
) -> (String, Vec<VirtualEntry>) {
    let folder_name = read_folder_name(folder_doc, folder_doc_id);
    let txn = folder_doc.transact();
    let mut entries = Vec::new();
    if let Some(filemeta) = txn.get_map("filemeta_v0") {
        for (path, value) in filemeta.iter(&txn) {
            let entry_type = extract_type_from_filemeta_entry(&value, &txn)
                .unwrap_or_else(|| "unknown".to_string());
            let id = match extract_id_from_filemeta_entry(&value, &txn) {
                Some(id) => id,
                None => continue,
            };
            let virtual_path = format!("/{}{}", folder_name, path);
            entries.push(VirtualEntry {
                virtual_path,
                entry_type,
                id,
                folder_idx,
            });
        }
    }
    (folder_name, entries)
}

/// Build a flat list of virtual entries from multiple folder docs.
///
/// Virtual paths are constructed as "/{folder_name}{filemeta_path}",
/// e.g., "/Lens/Notes/Ideas.md" for filemeta path "/Notes/Ideas.md" in folder "Lens".
pub fn build_virtual_entries(folder_docs: &[&Doc], folder_names: &[&str]) -> Vec<VirtualEntry> {
    let mut entries = Vec::new();
    for (fi, folder_doc) in folder_docs.iter().enumerate() {
        let txn = folder_doc.transact();
        if let Some(filemeta) = txn.get_map("filemeta_v0") {
            let folder_name = folder_names[fi];
            for (path, value) in filemeta.iter(&txn) {
                let entry_type = extract_type_from_filemeta_entry(&value, &txn)
                    .unwrap_or_else(|| "unknown".to_string());
                let id = match extract_id_from_filemeta_entry(&value, &txn) {
                    Some(id) => id,
                    None => continue,
                };
                let virtual_path = format!("/{}{}", folder_name, path);
                entries.push(VirtualEntry {
                    virtual_path,
                    entry_type,
                    id,
                    folder_idx: fi,
                });
            }
        }
    }
    entries
}

/// Resolve wikilinks against virtual entries and group target UUIDs by folder index.
///
/// Pure computation — no Doc access or locks needed.
/// Returns a Vec of HashSets, one per folder, containing target UUIDs.
pub fn compute_backlink_targets(
    source_uuid: &str,
    link_names: &[String],
    entries: &[VirtualEntry],
    num_folders: usize,
) -> Vec<HashSet<String>> {
    let source_virtual_path: Option<String> = entries
        .iter()
        .find(|e| e.id == source_uuid)
        .map(|e| e.virtual_path.clone());

    let mut resolved: Vec<(String, usize)> = Vec::new();
    for name in link_names {
        if let Some(entry) = resolve_in_virtual_tree(name, source_virtual_path.as_deref(), entries)
        {
            resolved.push((entry.id.clone(), entry.folder_idx));
        }
    }

    let mut targets_per_folder: Vec<HashSet<String>> = vec![HashSet::new(); num_folders];
    for (uuid, fi) in &resolved {
        targets_per_folder[*fi].insert(uuid.clone());
    }
    targets_per_folder
}

// ---------------------------------------------------------------------------
// apply_backlink_diff
// ---------------------------------------------------------------------------

/// Apply a backlink diff to a single folder doc's backlinks_v0 map.
///
/// For `source_uuid`, ensures exactly `new_targets` are listed in backlinks.
/// Adds source_uuid to targets that don't have it, removes from targets that
/// are no longer linked. Preserves other sources' backlinks.
pub fn apply_backlink_diff(folder_doc: &Doc, source_uuid: &str, new_targets: &HashSet<String>) {
    let mut txn = folder_doc.transact_mut_with(LINK_INDEXER_ORIGIN);
    let backlinks = txn.get_or_insert_map("backlinks_v0");

    // Add source to new targets
    for target_uuid in new_targets {
        let current: Vec<String> = read_backlinks_array(&backlinks, &txn, target_uuid);
        if !current.contains(&source_uuid.to_string()) {
            let mut updated = current;
            updated.push(source_uuid.to_string());
            let arr: Vec<Any> = updated.into_iter().map(|s| Any::String(s.into())).collect();
            backlinks.insert(&mut txn, target_uuid.as_str(), arr);
        }
    }

    // Remove source from targets no longer linked
    let all_keys: Vec<String> = backlinks.keys(&txn).map(|k| k.to_string()).collect();
    for key in all_keys {
        if new_targets.contains(&key) {
            continue;
        }
        let current: Vec<String> = read_backlinks_array(&backlinks, &txn, &key);
        if current.contains(&source_uuid.to_string()) {
            let updated: Vec<String> = current.into_iter().filter(|s| s != source_uuid).collect();
            if updated.is_empty() {
                backlinks.remove(&mut txn, &key);
            } else {
                let arr: Vec<Any> = updated.into_iter().map(|s| Any::String(s.into())).collect();
                backlinks.insert(&mut txn, key.as_str(), arr);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Folder doc scanning helpers
// ---------------------------------------------------------------------------

/// The name a wikilink uses for a file: its title, without ".html" for an HTML
/// page either. Rename detection compares these, so renaming `x.md` to `x.html`
/// (converting a widget) leaves `[[x]]` links alone, and `x.html` → `y.html`
/// rewrites `[[x]]` to `[[y]]`.
fn link_name_from_filemeta_path(path: &str) -> String {
    let title = title_from_filemeta_path(path);
    match title.strip_suffix(".html") {
        Some(stem) => stem.to_string(),
        None => title,
    }
}

/// Derive a display title from a filemeta_v0 path: strip the leading "/",
/// the trailing ".md", and any directory components.
pub fn title_from_filemeta_path(path: &str) -> String {
    path.strip_prefix('/')
        .unwrap_or(path)
        .strip_suffix(".md")
        .unwrap_or(path)
        .rsplit('/')
        .next()
        .unwrap_or(path)
        .to_string()
}

/// A folder's files as the link indexer tracks them: uuid -> (link name, path).
/// None when the doc has no filemeta_v0.
fn read_filemeta_names(folder_doc: &Doc) -> Option<HashMap<String, (String, String)>> {
    let txn = folder_doc.transact();
    let filemeta = txn.get_map("filemeta_v0")?;
    let mut map = HashMap::new();
    for (path, value) in filemeta.iter(&txn) {
        if let Some(uuid) = extract_id_from_filemeta_entry(&value, &txn) {
            let basename = link_name_from_filemeta_path(&path);
            map.insert(uuid, (basename, path.to_string()));
        }
    }
    Some(map)
}

/// The uuids of every HTML page listed in the given folder docs.
fn html_page_uuids(
    docs: &DashMap<String, DocWithSyncKv>,
    folder_doc_ids: &[String],
) -> HashSet<String> {
    let mut uuids = HashSet::new();
    for folder_doc_id in folder_doc_ids {
        // Clone Arc out of DashMap ref, then drop shard lock before awareness lock.
        let Some(awareness) = docs.get(folder_doc_id).map(|doc_ref| doc_ref.awareness()) else {
            continue;
        };
        let guard = awareness.read().unwrap_or_else(|e| e.into_inner());
        let txn = guard.doc.transact();
        let Some(filemeta) = txn.get_map("filemeta_v0") else {
            continue;
        };
        for (path, value) in filemeta.iter(&txn) {
            if has_terminal_html(&path) {
                if let Some(uuid) = extract_id_from_filemeta_entry(&value, &txn) {
                    uuids.insert(uuid);
                }
            }
        }
    }
    uuids
}

/// Find all loaded folder docs (docs with non-empty filemeta_v0).
/// Returns doc_ids of all folder docs.
pub fn find_all_folder_docs(docs: &DashMap<String, DocWithSyncKv>) -> Vec<String> {
    // Snapshot keys first — only DashMap shard locks, no external locks.
    let keys: Vec<String> = docs.iter().map(|e| e.key().clone()).collect();
    // Iterator dropped — all shard locks released.

    // Now safe to acquire awareness locks without holding shard locks.
    let mut result: Vec<String> = keys
        .into_iter()
        .filter(|key| {
            // Clone Arc out of DashMap ref, then drop shard lock before awareness lock.
            let awareness = match docs.get(key) {
                Some(doc_ref) => doc_ref.awareness(),
                None => return false,
            };
            // Shard lock released; safe to acquire awareness lock.
            let guard = awareness.read().unwrap_or_else(|e| e.into_inner());
            let txn = guard.doc.transact();
            if let Some(filemeta) = txn.get_map("filemeta_v0") {
                return filemeta.len(&txn) > 0;
            }
            false
        })
        .collect();
    result.sort();
    result
}

/// Check if a doc is a folder doc (has non-empty filemeta_v0).
/// Returns the list of content doc UUIDs listed in filemeta_v0, or None.
pub fn is_folder_doc(doc_id: &str, docs: &DashMap<String, DocWithSyncKv>) -> Option<Vec<String>> {
    // Clone Arc out of DashMap ref, then drop shard lock before awareness lock.
    let awareness = docs.get(doc_id)?.awareness();
    // Shard lock released; safe to acquire awareness lock.
    let guard = awareness.read().unwrap_or_else(|e| e.into_inner());
    let txn = guard.doc.transact();
    let filemeta = txn.get_map("filemeta_v0")?;
    if filemeta.len(&txn) == 0 {
        return None;
    }
    let mut content_uuids = Vec::new();
    for (_path, value) in filemeta.iter(&txn) {
        if let Some(id) = extract_id_from_filemeta_entry(&value, &txn) {
            content_uuids.push(id);
        }
    }
    Some(content_uuids)
}

// ---------------------------------------------------------------------------
// Core indexing function (testable with bare Y.Docs)
// ---------------------------------------------------------------------------

/// Core indexing logic — operates on bare Y.Docs for testability.
///
/// Single-folder convenience wrapper. All existing callers and tests continue to work.
pub fn index_content_into_folder(
    source_uuid: &str,
    content_doc: &Doc,
    folder_doc: &Doc,
) -> anyhow::Result<()> {
    index_content_into_folders(source_uuid, content_doc, &[folder_doc])
}

/// Multi-folder indexing: resolves wikilinks across all folder docs and writes
/// backlinks to the folder doc that owns each target.
pub fn index_content_into_folders(
    source_uuid: &str,
    content_doc: &Doc,
    folder_docs: &[&Doc],
) -> anyhow::Result<()> {
    let markdown = {
        let txn = content_doc.transact();
        if let Some(contents) = txn.get_text("contents") {
            contents.get_string(&txn)
        } else {
            return Ok(());
        }
    };
    let link_names = extract_wikilinks(&markdown);
    tracing::info!(
        "Doc {}: content length={}, wikilinks={:?}",
        source_uuid,
        markdown.len(),
        link_names
    );
    let folder_name_strings: Vec<String> = folder_docs
        .iter()
        .map(|doc| read_folder_name(doc, ""))
        .collect();
    let folder_name_strs: Vec<&str> = folder_name_strings.iter().map(|s| s.as_str()).collect();
    index_content_into_folders_from_text(
        source_uuid,
        &markdown,
        &link_names,
        folder_docs,
        &folder_name_strs,
    )
}

/// Core indexing logic: resolves wikilinks against folder docs and updates backlinks_v0.
/// Takes the content as text to avoid holding a content read lock while
/// taking folder write locks (which deadlocks when content doc == folder doc).
fn index_content_into_folders_from_text(
    source_uuid: &str,
    _markdown: &str,
    link_names: &[String],
    folder_docs: &[&Doc],
    folder_names: &[&str],
) -> anyhow::Result<()> {
    // Build virtual tree from all folder docs
    let entries = build_virtual_entries(folder_docs, folder_names);

    // Find source's virtual path
    let source_virtual_path: Option<String> = entries
        .iter()
        .find(|e| e.id == source_uuid)
        .map(|e| e.virtual_path.clone());

    // Resolve each link in the virtual tree
    let mut resolved: Vec<(String, usize)> = Vec::new();

    for name in link_names {
        if let Some(entry) = resolve_in_virtual_tree(name, source_virtual_path.as_deref(), &entries)
        {
            resolved.push((entry.id.clone(), entry.folder_idx));
        }
    }

    tracing::info!(
        "Doc {}: resolved {} links -> {} targets across {} folders",
        source_uuid,
        link_names.len(),
        resolved.len(),
        folder_docs.len()
    );

    // Group resolved targets by folder index
    let mut targets_per_folder: Vec<HashSet<String>> = vec![HashSet::new(); folder_docs.len()];
    for (uuid, fi) in &resolved {
        targets_per_folder[*fi].insert(uuid.clone());
    }

    // Diff-update backlinks_v0 on each folder doc
    for (fi, folder_doc) in folder_docs.iter().enumerate() {
        let new_targets = &targets_per_folder[fi];
        let mut txn = folder_doc.transact_mut_with(LINK_INDEXER_ORIGIN);
        let backlinks = txn.get_or_insert_map("backlinks_v0");

        for target_uuid in new_targets {
            let current: Vec<String> = read_backlinks_array(&backlinks, &txn, target_uuid);
            if !current.contains(&source_uuid.to_string()) {
                let mut updated = current;
                updated.push(source_uuid.to_string());
                let arr: Vec<Any> = updated.into_iter().map(|s| Any::String(s.into())).collect();
                backlinks.insert(&mut txn, target_uuid.as_str(), arr);
            }
        }

        let all_keys: Vec<String> = backlinks.keys(&txn).map(|k| k.to_string()).collect();
        for key in all_keys {
            if new_targets.contains(&key) {
                continue;
            }
            let current: Vec<String> = read_backlinks_array(&backlinks, &txn, &key);
            if current.contains(&source_uuid.to_string()) {
                let updated: Vec<String> =
                    current.into_iter().filter(|s| s != source_uuid).collect();
                if updated.is_empty() {
                    backlinks.remove(&mut txn, &key);
                } else {
                    let arr: Vec<Any> =
                        updated.into_iter().map(|s| Any::String(s.into())).collect();
                    backlinks.insert(&mut txn, key.as_str(), arr);
                }
            }
        }
    }

    Ok(())
}

/// Remove all backlink entries for a given source UUID from all folder docs.
///
/// Scans backlinks_v0 on each folder doc and removes source_uuid from every
/// backlink array. Removes empty arrays entirely. Idempotent: calling on a
/// UUID with no backlinks is a no-op.
///
/// Returns the number of backlink arrays modified.
pub fn remove_doc_from_backlinks(source_uuid: &str, folder_docs: &[&Doc]) -> anyhow::Result<usize> {
    let mut modified_count = 0;

    for folder_doc in folder_docs {
        let mut txn = folder_doc.transact_mut_with(LINK_INDEXER_ORIGIN);
        let backlinks = txn.get_or_insert_map("backlinks_v0");

        let all_keys: Vec<String> = backlinks.keys(&txn).map(|k| k.to_string()).collect();
        for key in all_keys {
            let current: Vec<String> = read_backlinks_array(&backlinks, &txn, &key);
            if current.contains(&source_uuid.to_string()) {
                let updated: Vec<String> =
                    current.into_iter().filter(|s| s != source_uuid).collect();
                if updated.is_empty() {
                    backlinks.remove(&mut txn, &key);
                } else {
                    let arr: Vec<Any> =
                        updated.into_iter().map(|s| Any::String(s.into())).collect();
                    backlinks.insert(&mut txn, key.as_str(), arr);
                }
                modified_count += 1;
            }
        }
    }

    Ok(modified_count)
}

// ---------------------------------------------------------------------------
// Document move — filemeta update + index cascade + wikilink rewriting
// ---------------------------------------------------------------------------

/// Result of a document move operation.
pub struct MoveResult {
    /// Previous filemeta path (e.g. "/Photosynthesis.md")
    pub old_path: String,
    /// New filemeta path
    pub new_path: String,
    /// Folder name the document was in before the move
    pub old_folder_name: String,
    /// Folder name the document is in after the move
    pub new_folder_name: String,
    /// Total wikilink edits across all backlinker docs
    pub links_rewritten: usize,
}

/// Move a document to a new path within or across folders.
///
/// Operates on bare Y.Docs (no DocWithSyncKv, no async). Steps:
/// 1. Find UUID in source_folder_doc's filemeta_v0, extract old path + metadata
/// 2. Update filemeta_v0 (within-folder: remove old + insert new; cross-folder: remove from source, add to target)
/// 3. Update DocumentResolver with new path
/// 4. Build virtual tree with OLD paths for backlink resolution
/// 5. Read backlinks for the moved UUID, rewrite wikilinks in each backlinker
/// 6. Re-index the moved doc's own backlinks (wikilinks may resolve differently at new location)
///
/// Does NOT update SearchIndex (caller can do that with content doc text).
#[allow(clippy::too_many_arguments)]
pub fn move_document(
    uuid: &str,
    new_path: &str,
    source_folder_doc: &Doc,
    target_folder_doc: &Doc,
    all_folder_docs: &[&Doc],
    all_folder_names: &[&str],
    doc_resolver: &DocumentResolver,
    content_docs: &HashMap<String, &Doc>,
) -> anyhow::Result<MoveResult> {
    // 1. Find the UUID in source filemeta_v0, extract old path + metadata fields
    let (old_path, mut meta_fields) = {
        let txn = source_folder_doc.transact();
        let filemeta = txn
            .get_map("filemeta_v0")
            .ok_or_else(|| anyhow::anyhow!("source folder doc has no filemeta_v0"))?;

        let mut found: Option<(String, HashMap<String, Any>)> = None;
        for (path, value) in filemeta.iter(&txn) {
            if let Some(id) = extract_id_from_filemeta_entry(&value, &txn) {
                if id == uuid {
                    // Extract all fields from the metadata entry
                    let fields = extract_filemeta_fields(&value, &txn);
                    found = Some((path.to_string(), fields));
                    break;
                }
            }
        }
        found.ok_or_else(|| anyhow::anyhow!("UUID {} not found in source filemeta_v0", uuid))?
    };

    // A move out of `/_trash/` is a restore: the entry stops expiring.
    clear_trashed_at_if_restored(&mut meta_fields, new_path);

    // Moving to `.html` turns the document into an HTML page (converting a
    // widget keeps its id): type "file" and no legacy "docs" entry, as a page
    // created with that path gets. The text stays in Y.Text("contents").
    let becomes_html = has_terminal_html(new_path);
    let old_type = meta_fields.get("type").cloned();
    if becomes_html {
        meta_fields.insert("type".to_string(), Any::String("file".into()));
    }

    // Determine folder names
    let source_folder_name = read_folder_name(source_folder_doc, "");
    let target_folder_name = read_folder_name(target_folder_doc, "");
    let is_cross_folder = !std::ptr::eq(source_folder_doc, target_folder_doc);

    // 2. Update filemeta_v0 and legacy "docs" map
    // Both maps must stay in sync — Obsidian treats entries only in filemeta_v0 as orphaned
    if is_cross_folder {
        // Cross-folder: remove from source, add to target
        {
            let mut txn = source_folder_doc.transact_mut_with(LINK_INDEXER_ORIGIN);
            let filemeta = txn.get_or_insert_map("filemeta_v0");
            filemeta.remove(&mut txn, &old_path);
            let docs_map = txn.get_or_insert_map("docs");
            docs_map.remove(&mut txn, &old_path);
        }
        {
            let mut txn = target_folder_doc.transact_mut_with(LINK_INDEXER_ORIGIN);
            let filemeta = txn.get_or_insert_map("filemeta_v0");
            let docs_map = txn.get_or_insert_map("docs");
            ensure_ancestor_folders(&filemeta, &docs_map, &mut txn, new_path);
            filemeta.insert(&mut txn, new_path, Any::Map(meta_fields.clone().into()));
            if !becomes_html {
                docs_map.insert(&mut txn, new_path, Any::String(uuid.into()));
            }
        }
    } else {
        // Within-folder: remove old, insert new in one transaction
        let mut txn = source_folder_doc.transact_mut_with(LINK_INDEXER_ORIGIN);
        let filemeta = txn.get_or_insert_map("filemeta_v0");
        let docs_map = txn.get_or_insert_map("docs");
        ensure_ancestor_folders(&filemeta, &docs_map, &mut txn, new_path);
        filemeta.remove(&mut txn, &old_path);
        filemeta.insert(&mut txn, new_path, Any::Map(meta_fields.clone().into()));
        docs_map.remove(&mut txn, &old_path);
        if !becomes_html {
            docs_map.insert(&mut txn, new_path, Any::String(uuid.into()));
        }
    }

    // 3. Update DocumentResolver
    let new_stripped = new_path.strip_prefix('/').unwrap_or(new_path);
    let new_full_path = format!("{}/{}", target_folder_name, new_stripped);

    // Build DocInfo for the resolver -- we need relay_id and folder_doc_id
    // Try to get them from the existing resolver entry, or construct minimal ones
    let (relay_id, folder_doc_id) = if let Some(old_info) = doc_resolver
        .path_for_uuid(uuid)
        .and_then(|p| doc_resolver.resolve_path(&p))
    {
        (
            old_info.relay_id.clone(),
            if is_cross_folder {
                // For cross-folder, we don't know the new folder_doc_id from here,
                // but we can try to find it from the resolver's existing entries
                // for the target folder. For now, keep old folder_doc_id and let
                // the HTTP handler update it. In tests, this field isn't checked.
                old_info.folder_doc_id.clone()
            } else {
                old_info.folder_doc_id.clone()
            },
        )
    } else {
        (String::new(), String::new())
    };

    let doc_info = DocInfo {
        uuid: uuid.to_string(),
        relay_id: relay_id.clone(),
        folder_doc_id,
        folder_name: target_folder_name.clone(),
        doc_id: if relay_id.is_empty() {
            uuid.to_string()
        } else {
            format!("{}-{}", relay_id, uuid)
        },
        hash: None,
    };
    doc_resolver.upsert_doc(uuid, &new_full_path, doc_info);

    // 4. Build virtual tree with OLD paths for backlink resolution
    //    (filemeta already has new path, so we need to patch the moved doc's entry back)
    let mut entries = build_virtual_entries(all_folder_docs, all_folder_names);

    // Patch virtual tree: restore old path for the moved document
    let old_virtual_path = format!("/{}{}", source_folder_name, old_path);
    for entry in entries.iter_mut() {
        if entry.id == uuid {
            entry.virtual_path = old_virtual_path.clone();
            if let Some(Any::String(t)) = &old_type {
                entry.entry_type = t.to_string();
            }
        }
    }

    // 5. Read backlinks for the moved UUID from all folder docs
    let mut all_backlinker_uuids: Vec<String> = Vec::new();
    for folder_doc in all_folder_docs {
        let txn = folder_doc.transact();
        if let Some(backlinks) = txn.get_map("backlinks_v0") {
            let backlnks = read_backlinks_array(&backlinks, &txn, uuid);
            for bl in backlnks {
                if !all_backlinker_uuids.contains(&bl) {
                    all_backlinker_uuids.push(bl);
                }
            }
        }
    }

    // Docs the caller handed in without a backlink: it found them another
    // way (`LinkIndexer::unreached_linkers`, during a startup reindex). The
    // rewrite below only touches links that resolve to the moved file.
    for handed_in in content_docs.keys() {
        if handed_in != uuid && !all_backlinker_uuids.contains(handed_in) {
            all_backlinker_uuids.push(handed_in.clone());
        }
    }

    // 6. For each backlinker, rewrite wikilinks (handles both renames and directory moves)
    let new_virtual_path = format!("/{}{}", target_folder_name, new_path);
    let mut total_rewritten = 0usize;
    for backlinker_uuid in &all_backlinker_uuids {
        if let Some(content_doc) = content_docs.get(backlinker_uuid) {
            // Find the backlinker's virtual path for resolution context
            let source_virtual_path: Option<&str> = entries
                .iter()
                .find(|e| e.id == *backlinker_uuid)
                .map(|e| e.virtual_path.as_str());

            if let Some(svp) = source_virtual_path {
                match rewrite_wikilinks_for_move(
                    content_doc,
                    svp,
                    &old_virtual_path,
                    &new_virtual_path,
                    &entries,
                ) {
                    Ok(count) => total_rewritten += count,
                    Err(e) => {
                        tracing::error!(
                            "Failed to update wikilinks in backlinker {}: {:?}",
                            backlinker_uuid,
                            e
                        );
                    }
                }
            }
        }
    }

    // 6b. Rewrite outgoing links in the moved document itself. Not in an HTML
    // page: `[[` there may be script or data, and its links are not indexed.
    if let Some(content_doc) = content_docs.get(uuid).filter(|_| !becomes_html) {
        match rewrite_outgoing_links_for_move(
            content_doc,
            &old_virtual_path,
            &new_virtual_path,
            &entries,
        ) {
            Ok(count) => total_rewritten += count,
            Err(e) => tracing::error!("Failed to rewrite outgoing links: {:?}", e),
        }
    }

    // 6c. For cross-folder moves: transfer the moved doc's backlink target entry
    //     from source folder's backlinks_v0 to target folder's backlinks_v0
    if is_cross_folder {
        // Read + remove in one transaction to avoid TOCTOU window
        let backlinker_uuids = {
            let mut txn = source_folder_doc.transact_mut_with(LINK_INDEXER_ORIGIN);
            let backlinks = txn.get_or_insert_map("backlinks_v0");
            let uuids = read_backlinks_array(&backlinks, &txn, uuid);
            backlinks.remove(&mut txn, uuid);
            uuids
        };

        // Add to target folder (merge with any existing entries)
        if !backlinker_uuids.is_empty() {
            let mut txn = target_folder_doc.transact_mut_with(LINK_INDEXER_ORIGIN);
            let backlinks = txn.get_or_insert_map("backlinks_v0");
            let existing: Vec<String> = read_backlinks_array(&backlinks, &txn, uuid);
            let mut merged = existing;
            for bl in backlinker_uuids {
                if !merged.contains(&bl) {
                    merged.push(bl);
                }
            }
            let arr: Vec<Any> = merged.into_iter().map(|s| Any::String(s.into())).collect();
            backlinks.insert(&mut txn, uuid, arr);
        }
    }

    // 7. Re-index the moved doc's own backlinks (its wikilinks may resolve differently at new location).
    //    An HTML page links nowhere (see index_document), so drop what it had.
    if let Some(content_doc) = content_docs.get(uuid) {
        if becomes_html {
            for folder_doc in all_folder_docs {
                apply_backlink_diff(folder_doc, uuid, &HashSet::new());
            }
        } else {
            // Re-index using the updated folder docs (filemeta already has new path)
            let _ = index_content_into_folders(uuid, content_doc, all_folder_docs);
        }
    }

    Ok(MoveResult {
        old_path,
        new_path: new_path.to_string(),
        old_folder_name: source_folder_name,
        new_folder_name: target_folder_name,
        links_rewritten: total_rewritten,
    })
}

/// Extract all fields from a filemeta entry value as a flat HashMap<String, Any>.
///
/// Handles both Out::YMap (from Rust/Yrs) and Out::Any(Any::Map) (from JS clients).
pub fn extract_filemeta_fields(value: &Out, txn: &impl ReadTxn) -> HashMap<String, Any> {
    let mut fields = HashMap::new();
    match value {
        Out::YMap(meta_map) => {
            for (key, val) in meta_map.iter(txn) {
                if let Out::Any(any_val) = val {
                    fields.insert(key.to_string(), any_val);
                }
            }
        }
        Out::Any(Any::Map(ref map)) => {
            for (key, val) in map.iter() {
                fields.insert(key.clone(), val.clone());
            }
        }
        _ => {}
    }
    fields
}

// ---------------------------------------------------------------------------
// Wikilink rename — apply rename edits to Y.Text
// ---------------------------------------------------------------------------

/// Read Y.Text("contents"), compute wikilink rename edits, and apply them.
///
/// This is a free function (not a method on LinkIndexer). It:
/// 1. Reads the plain text from Y.Text("contents")
/// 2. Calls `compute_wikilink_rename_edits()` to find matching wikilinks
/// 3. Applies edits in reverse order using `remove_range` / `insert`
///    (uses `transact_mut_with(LINK_INDEXER_ORIGIN)` so the observer can identify
///    indexer-originated writes via the transaction origin)
/// 4. Returns the number of edits applied
///
/// Note: yrs defaults to `OffsetKind::Bytes` (UTF-8 byte offsets), which matches
/// the byte offsets from `compute_wikilink_rename_edits()` directly — no conversion needed.
/// Update wikilinks in a Y.Doc -- matches all basename occurrences (no resolution filter).
/// Use `update_wikilinks_in_doc_resolved` for disambiguation in multi-folder setups.
pub fn update_wikilinks_in_doc(
    content_doc: &Doc,
    old_name: &str,
    new_name: &str,
) -> anyhow::Result<usize> {
    // Delegate with empty resolution context -- matches all basenames
    update_wikilinks_in_doc_resolved(content_doc, old_name, new_name, None, &[], "")
}

/// Update wikilinks in a Y.Doc with resolution-based disambiguation.
///
/// For each wikilink whose basename matches `old_name`, resolves it against
/// the virtual tree. Only edits links that resolve to `old_target_virtual_path`.
/// When `old_target_virtual_path` is empty, falls back to matching all basenames.
pub fn update_wikilinks_in_doc_resolved(
    content_doc: &Doc,
    old_name: &str,
    new_name: &str,
    source_virtual_path: Option<&str>,
    entries: &[VirtualEntry],
    old_target_virtual_path: &str,
) -> anyhow::Result<usize> {
    let plain_text = {
        let txn = content_doc.transact();
        match txn.get_text("contents") {
            Some(text) => text.get_string(&txn),
            None => return Ok(0),
        }
    };

    let edits = if old_target_virtual_path.is_empty() {
        // No resolution context -- match all basenames (legacy behavior)
        compute_wikilink_rename_edits(&plain_text, old_name, new_name)
    } else {
        // Resolution-aware -- only edit links that resolve to the renamed file
        let old_target_lower = old_target_virtual_path.to_lowercase();
        compute_wikilink_rename_edits_resolved(&plain_text, old_name, new_name, |link_name| {
            resolve_in_virtual_tree(link_name, source_virtual_path, entries)
                .map(|e| e.virtual_path.to_lowercase() == old_target_lower)
                .unwrap_or(false)
        })
    };

    if edits.is_empty() {
        return Ok(0);
    }

    let mut txn = content_doc.transact_mut_with(LINK_INDEXER_ORIGIN);
    let text = txn.get_or_insert_text("contents");

    for edit in &edits {
        text.remove_range(&mut txn, edit.offset as u32, edit.remove_len as u32);
        text.insert(&mut txn, edit.offset as u32, &edit.insert_text);
    }

    Ok(edits.len())
}

/// Rewrite wikilinks in a content doc after a document move.
///
/// For each wikilink that resolves to `old_target_virtual_path` (in the pre-move
/// virtual tree), computes the new relative path from the source to the target's
/// new location and replaces the entire page-name portion, keeping the extension
/// the link was written with (see `with_written_extension`).
fn rewrite_wikilinks_for_move(
    content_doc: &Doc,
    source_virtual_path: &str,
    old_target_virtual_path: &str,
    new_target_virtual_path: &str,
    entries: &[VirtualEntry],
) -> anyhow::Result<usize> {
    let plain_text = {
        let txn = content_doc.transact();
        match txn.get_text("contents") {
            Some(text) => text.get_string(&txn),
            None => return Ok(0),
        }
    };

    let old_target_lower = old_target_virtual_path.to_lowercase();
    let new_name = compute_relative_wikilink(source_virtual_path, new_target_virtual_path);

    let edits = compute_wikilink_move_edits(
        &plain_text,
        |link_name| {
            // Images are not moved by path here (move_document is for pages)
            resolve_in_virtual_tree(link_name, Some(source_virtual_path), entries)
                .map(|e| {
                    e.entry_type != "image" && e.virtual_path.to_lowercase() == old_target_lower
                })
                .unwrap_or(false)
        },
        |link_name| with_written_extension(new_name.clone(), link_name, new_target_virtual_path),
    );

    if edits.is_empty() {
        return Ok(0);
    }

    let mut txn = content_doc.transact_mut_with(LINK_INDEXER_ORIGIN);
    let text = txn.get_or_insert_text("contents");

    for edit in &edits {
        text.remove_range(&mut txn, edit.offset as u32, edit.remove_len as u32);
        text.insert(&mut txn, edit.offset as u32, &edit.insert_text);
    }

    Ok(edits.len())
}

/// Rewrite outgoing wikilinks in a moved document.
///
/// For each wikilink in the content doc, resolves it from the OLD source location.
/// If it resolves to a target, computes the correct relative path from the NEW
/// source location to that same target and replaces the link if it changed.
fn rewrite_outgoing_links_for_move(
    content_doc: &Doc,
    old_source_virtual_path: &str,
    new_source_virtual_path: &str,
    entries: &[VirtualEntry],
) -> anyhow::Result<usize> {
    let plain_text = {
        let txn = content_doc.transact();
        match txn.get_text("contents") {
            Some(text) => text.get_string(&txn),
            None => return Ok(0),
        }
    };

    let edits = compute_wikilink_move_edits(
        &plain_text,
        |link_name| {
            // Resolve from OLD location — does this link find a target?
            let target = resolve_in_virtual_tree(link_name, Some(old_source_virtual_path), entries);
            if let Some(t) = target {
                // An image is read from the folder's root, wherever the page is
                if t.entry_type == "image" {
                    return false;
                }
                // Compute what the link text should be from the NEW location
                let new_link = with_written_extension(
                    compute_relative_wikilink(new_source_virtual_path, &t.virtual_path),
                    link_name,
                    &t.virtual_path,
                );
                // Only edit if the link text would actually change
                new_link != link_name
            } else {
                false
            }
        },
        |link_name| {
            // Resolve from OLD location to find the target
            let target = resolve_in_virtual_tree(link_name, Some(old_source_virtual_path), entries)
                .expect("should_edit already confirmed resolution");
            with_written_extension(
                compute_relative_wikilink(new_source_virtual_path, &target.virtual_path),
                link_name,
                &target.virtual_path,
            )
        },
    );

    if edits.is_empty() {
        return Ok(0);
    }

    let mut txn = content_doc.transact_mut_with(LINK_INDEXER_ORIGIN);
    let text = txn.get_or_insert_text("contents");

    for edit in &edits {
        text.remove_range(&mut txn, edit.offset as u32, edit.remove_len as u32);
        text.insert(&mut txn, edit.offset as u32, &edit.insert_text);
    }

    Ok(edits.len())
}

// ---------------------------------------------------------------------------
// LinkIndexer — async server-side struct with debounced worker
// ---------------------------------------------------------------------------

const DEBOUNCE_DURATION: Duration = Duration::from_secs(2);
const POLL_INTERVAL: Duration = Duration::from_millis(250);
/// How often the startup reindex looks again while it waits for the worker to
/// apply a rename.
const RENAME_WAIT_POLL: Duration = Duration::from_millis(20);
/// Default for `LinkIndexer::rename_wait_stall`. A live worker keeps taking
/// steps until it reaches the rename, so this long without a single worker
/// step means it is dead or stuck.
const RENAME_WAIT_STALL: Duration = Duration::from_secs(30);

/// A rename event detected by diffing filemeta snapshots.
///
/// Emitted when the same UUID maps to a different basename across two snapshots.
#[derive(Default)]
pub(crate) struct FolderChanges {
    pub renames: Vec<RenameEvent>,
    /// Files added, removed, or moved (path changed). Metadata-only folder
    /// writes (hash/mtime) leave this false.
    pub membership_changed: bool,
}

#[derive(Clone)]
pub(crate) struct RenameEvent {
    pub uuid: String,
    pub old_name: String,
    pub new_name: String,
    /// Full filemeta path of the old file, e.g. "/Foo.md"
    pub old_path: String,
}

#[derive(Clone)]
pub struct PendingEntry {
    pub first_queued: Instant,
    pub last_updated: Instant,
    pub generation: u64,
    /// Highest generation whose suggestions scan already ran (fast lane).
    /// The heavy lane (tantivy, titles) acknowledges via `generation`; this
    /// watermark lets the cheap suggestions rescan run ahead of a deep
    /// heavy-lane backlog without redundant rescans.
    pub suggestions_scanned_generation: u64,
    // Strong lease keeps the source Y.Doc alive until this generation is
    // indexed. GC already treats awareness strong refs as active use.
    pub lease: Option<Arc<RwLock<crate::sync::awareness::Awareness>>>,
    /// Queued only because its folder's files changed, not for a change of
    /// its own: the link indexer gets to it after the docs that changed.
    pub background: bool,
}

impl PendingEntry {
    pub fn new(now: Instant) -> Self {
        Self {
            first_queued: now,
            last_updated: now,
            generation: 1,
            suggestions_scanned_generation: 0,
            lease: None,
            background: false,
        }
    }

    pub fn with_lease(now: Instant, lease: Arc<RwLock<crate::sync::awareness::Awareness>>) -> Self {
        Self {
            lease: Some(lease),
            ..Self::new(now)
        }
    }

    /// Ready when the user paused (last_updated) or the ceiling expired
    /// (first_queued), so sustained editing can't starve indexing forever.
    pub fn is_ready(&self, debounce: Duration) -> bool {
        self.last_updated.elapsed() >= debounce || self.first_queued.elapsed() >= debounce
    }
}

/// Upsert a pending entry for `doc_id`, bumping its generation and attaching
/// the lease when one is given. Returns true when the entry is new (the
/// caller should signal its worker channel). Shared by the link indexer and
/// the search worker so the generation/lease protocol lives in one place.
pub fn upsert_pending_update(
    pending: &DashMap<String, PendingEntry>,
    doc_id: &str,
    lease: Option<Arc<RwLock<crate::sync::awareness::Awareness>>>,
) -> bool {
    upsert_pending(pending, doc_id, lease, false)
}

/// `upsert_pending_update`; with `background`, a new entry is a background
/// one (see `PendingEntry::background`). Without, an existing background
/// entry stops being one: the doc changed itself.
fn upsert_pending(
    pending: &DashMap<String, PendingEntry>,
    doc_id: &str,
    lease: Option<Arc<RwLock<crate::sync::awareness::Awareness>>>,
    background: bool,
) -> bool {
    use dashmap::mapref::entry::Entry;
    let now = Instant::now();
    // Atomically check-and-insert to avoid TOCTOU race where two concurrent
    // calls both see "not pending" and double-send to the channel.
    match pending.entry(doc_id.to_string()) {
        Entry::Occupied(mut e) => {
            let entry = e.get_mut();
            entry.last_updated = now;
            entry.generation = entry.generation.wrapping_add(1);
            if lease.is_some() {
                entry.lease = lease;
            }
            entry.background &= background;
            false
        }
        Entry::Vacant(e) => {
            let mut entry = match lease {
                Some(lease) => PendingEntry::with_lease(now, lease),
                None => PendingEntry::new(now),
            };
            entry.background = background;
            e.insert(entry);
            true
        }
    }
}

/// Record that the suggestions fast lane scanned `generation` for `doc_id`.
/// Monotonic; a no-op when the entry is gone or already further along.
pub fn acknowledge_suggestions_generation(
    pending: &DashMap<String, PendingEntry>,
    doc_id: &str,
    generation: u64,
) {
    if let Some(mut entry) = pending.get_mut(doc_id) {
        entry.suggestions_scanned_generation = entry.suggestions_scanned_generation.max(generation);
    }
}

/// Acknowledge one worker pass over `doc_id`: remove the entry when its
/// generation still matches the scanned one. Otherwise a concurrent update
/// superseded the scan — keep the entry queued for another pass, but restart
/// the debounce ceiling so the doc doesn't stay permanently ready and
/// reindex on every poll tick during sustained editing. Returns true when
/// the entry was removed (or was already gone).
pub fn acknowledge_generation(
    pending: &DashMap<String, PendingEntry>,
    doc_id: &str,
    generation: u64,
) -> bool {
    use dashmap::mapref::entry::Entry;
    match pending.entry(doc_id.to_string()) {
        Entry::Occupied(e) if e.get().generation == generation => {
            e.remove();
            true
        }
        Entry::Occupied(mut e) => {
            e.get_mut().first_queued = Instant::now();
            false
        }
        Entry::Vacant(_) => true,
    }
}

pub struct LinkIndexer {
    pending: Arc<DashMap<String, PendingEntry>>,
    index_tx: mpsc::Sender<String>,
    filemeta_cache: Arc<DashMap<String, HashMap<String, (String, String)>>>, // folder_doc_id -> (uuid -> (basename, path))
    /// Serializes the startup reindex's per-doc steps with the worker's
    /// per-item steps (content index, folder rename/requeue) and with
    /// server-side moves (`lock_step`). The reindex runs while the worker is
    /// live; without this, a reindex step could interleave with a worker
    /// rename half-way through, or write a stale snapshot over the worker's
    /// fresher one. Always taken before any DashMap shard or awareness lock.
    ///
    /// It does not cover a client's own filemeta change, which is applied
    /// outside any step: for that the reindex checks, inside its step, that
    /// no rename is still waiting for the worker (`rename_unprocessed`).
    ///
    /// A tokio mutex, not a std one, for two reasons. The worker waits for it
    /// with `.await`, so a reindex step in progress never parks one of the
    /// runtime's few worker threads. And it is fair (FIFO): the reindex loop
    /// releases and re-takes it within nanoseconds, which starves a std
    /// mutex's waiter; here the release hands the lock to the waiting worker,
    /// so an edit made during the reindex waits for one reindex step at most.
    step_lock: tokio::sync::Mutex<()>,
    /// Items the worker has processed. The reindex watches it while it waits
    /// for a rename to be applied, to tell a busy worker from a dead one.
    worker_steps: std::sync::atomic::AtomicU64,
    /// Set while the worker waits for `step_lock` (someone else holds it: a
    /// server-side move, say) or is inside a step of its own. Either way it
    /// is alive, however long that takes.
    worker_at_step: std::sync::atomic::AtomicBool,
    /// How long the reindex waits for a rename without the worker
    /// processing anything before it stops waiting for the worker at all.
    rename_wait_stall: Duration,
    /// The docs a startup reindex is still to index, from `plan_reindex`
    /// until `reindex_backlinks` has been through them all. Their backlinks
    /// are only as good as what was persisted before the restart, so a
    /// rename must not rely on backlinks alone to find them. A reindex that
    /// panics leaves the rest listed: they never were indexed.
    reindex_todo: std::sync::Mutex<Option<ReindexTodo>>,
    /// Test hook: called inside each reindex step, with `step_lock` held.
    #[cfg(test)]
    reindex_step_hook: std::sync::Mutex<Option<Box<dyn Fn() + Send>>>,
    /// Test hook: called as the worker indexes a content doc.
    #[cfg(test)]
    worker_index_hook: std::sync::Mutex<Option<Box<dyn Fn() + Send>>>,
}

impl LinkIndexer {
    pub fn new() -> (Self, mpsc::Receiver<String>) {
        // The channel is only a wake-up signal for the worker; the unbounded
        // `pending` map is the actual work list. Sends are try_send and may be
        // dropped when full (the worker's POLL_INTERVAL poll covers the gap),
        // so the capacity is not load-bearing.
        let (index_tx, index_rx) = mpsc::channel(1000);
        (
            Self {
                pending: Arc::new(DashMap::new()),
                index_tx,
                filemeta_cache: Arc::new(DashMap::new()),
                step_lock: tokio::sync::Mutex::new(()),
                worker_steps: std::sync::atomic::AtomicU64::new(0),
                worker_at_step: std::sync::atomic::AtomicBool::new(false),
                rename_wait_stall: RENAME_WAIT_STALL,
                reindex_todo: std::sync::Mutex::new(None),
                #[cfg(test)]
                reindex_step_hook: std::sync::Mutex::new(None),
                #[cfg(test)]
                worker_index_hook: std::sync::Mutex::new(None),
            },
            index_rx,
        )
    }

    /// Queue work synchronously, attaching a GC lease when the caller has
    /// one. Update callbacks use this form so the pending lease exists
    /// before they release the document's awareness write lock. This is the
    /// only entry point: queueing without a lease leaves the doc evictable
    /// before the worker's pass, so pass one whenever the doc is loaded.
    pub fn queue_document_update_with_lease(
        &self,
        doc_id: &str,
        lease: Option<Arc<RwLock<crate::sync::awareness::Awareness>>>,
    ) {
        self.queue(doc_id, lease, false);
    }

    fn queue(
        &self,
        doc_id: &str,
        lease: Option<Arc<RwLock<crate::sync::awareness::Awareness>>>,
        background: bool,
    ) {
        let is_new = upsert_pending(&self.pending, doc_id, lease, background);
        // Only send to channel on the first update — subsequent updates just
        // reset the timestamp for debouncing without flooding the channel.
        //
        // The channel is purely a wake-up signal: the worker scans the full
        // `pending` map every POLL_INTERVAL regardless, so dropping a send when
        // the channel is full only delays pickup by ≤250ms. It must NOT be a
        // blocking send: the worker re-queues a folder's content docs into this
        // same queue while processing (run_worker step 4) and is the queue's
        // only consumer, so a blocking send there self-deadlocks the worker as
        // soon as one batch exceeds the channel capacity — and then every other
        // caller blocks forever too, since nothing drains the queue anymore.
        if is_new {
            match self.index_tx.try_send(doc_id.to_string()) {
                Ok(()) => {}
                Err(mpsc::error::TrySendError::Full(_)) => {
                    tracing::debug!(
                        doc_id,
                        "Link indexer channel full; doc will be picked up by the worker's poll"
                    );
                }
                Err(mpsc::error::TrySendError::Closed(_)) => {
                    tracing::error!(
                        doc_id,
                        "Link indexer channel closed (receiver dropped — worker dead?)"
                    );
                }
            }
        }
    }

    #[cfg(test)]
    fn is_ready(&self, doc_id: &str) -> bool {
        self.pending
            .get(doc_id)
            .is_some_and(|entry| entry.is_ready(DEBOUNCE_DURATION))
    }

    fn mark_indexed(&self, doc_id: &str, generation: u64) {
        acknowledge_generation(&self.pending, doc_id, generation);
    }

    pub fn has_pending(&self, doc_id: &str) -> bool {
        self.pending.contains_key(doc_id)
    }

    /// Number of queued docs (diagnostics).
    pub fn pending_len(&self) -> usize {
        self.pending.len()
    }

    /// Whether the pending entry for a doc holds a GC lease.
    pub fn pending_has_lease(&self, doc_id: &str) -> bool {
        self.pending.get(doc_id).is_some_and(|e| e.lease.is_some())
    }

    /// Clear all pending entries. Called after startup_reindex to discard stale
    /// timestamps so the worker starts clean.
    pub fn clear_pending(&self) {
        self.pending.clear();
    }

    /// Diff current filemeta_v0 state against cache, emit RenameEvent for UUIDs
    /// whose basename has changed. Updates the cache after diffing.
    /// First call (no cache entry) seeds the cache and returns empty.
    #[cfg(test)]
    pub(crate) fn detect_renames(&self, folder_doc_id: &str, folder_doc: &Doc) -> Vec<RenameEvent> {
        self.detect_changes(folder_doc_id, folder_doc).renames
    }

    pub(crate) fn detect_changes(&self, folder_doc_id: &str, folder_doc: &Doc) -> FolderChanges {
        // 1. Read filemeta_v0 and build uuid -> (basename, path) map
        let Some(current) = read_filemeta_names(folder_doc) else {
            return FolderChanges::default();
        };

        // 2. Get old snapshot from cache
        let old_opt = self.filemeta_cache.get(folder_doc_id).map(|r| r.clone());

        // 3. Update cache with current snapshot
        self.filemeta_cache
            .insert(folder_doc_id.to_string(), current.clone());

        // 4. If no old snapshot, this is the seed call — return empty
        let Some(old) = old_opt else {
            return FolderChanges::default();
        };

        // 5. Compare: for each uuid in BOTH old and new, if basename changed, emit RenameEvent
        let mut renames = Vec::new();
        for (uuid, (new_basename, new_path)) in &current {
            if let Some((old_basename, old_path)) = old.get(uuid) {
                // An image embed names the image's path from the folder's
                // root, so a rename that swaps only the file name would
                // point it into the old directory: an image moved to
                // another directory keeps its embeds as they are.
                let dir = |path: &str| path.rsplit_once('/').map(|(d, _)| d.to_string());
                let image_left_dir = is_image_name(new_path) && dir(old_path) != dir(new_path);
                if old_basename != new_basename && !image_left_dir {
                    renames.push(RenameEvent {
                        uuid: uuid.clone(),
                        old_name: old_basename.clone(),
                        new_name: new_basename.clone(),
                        old_path: old_path.clone(),
                    });
                }
            }
            // UUID not in old = new file, skip
        }
        // UUIDs in old but not in current = deleted, skip (we only iterate current)

        // Membership/path diff: adds, removes, or any path change mean link
        // resolution may have shifted for other docs. Metadata-only folder
        // churn (hash/mtime writes) leaves this false, so it no longer
        // re-queues every loaded content doc — the cascade that starved the
        // pipeline at 2k+ docs per folder.
        let membership_changed = old.len() != current.len()
            || current.iter().any(|(uuid, (_b, path))| {
                old.get(uuid)
                    .map(|(_ob, opath)| opath != path)
                    .unwrap_or(true)
            });

        FolderChanges {
            renames,
            membership_changed,
        }
    }

    /// For each of `link_names` (a file's wikilink name), the docs a startup
    /// reindex has still to index that have a wikilink ending in that file
    /// name ("[[Old]]", "[[notes/Old.md]]", any case). Empty lists when no
    /// reindex is planned or running.
    ///
    /// Such a link may still mean another file of the same name: callers
    /// check that it resolves to theirs before rewriting it. HTML pages are
    /// left out: their source is never indexed or rewritten.
    fn unindexed_docs_linking_by_name(
        &self,
        docs: &DashMap<String, DocWithSyncKv>,
        folder_doc_ids: &[String],
        link_names: &[&str],
    ) -> Vec<Vec<String>> {
        let mut found = vec![Vec::new(); link_names.len()];
        let todo: Vec<String> = match &*self.reindex_todo.lock().unwrap_or_else(|e| e.into_inner())
        {
            Some(todo) => todo.remaining(),
            None => return found,
        };
        if todo.is_empty() {
            return found;
        }
        let html_pages = html_page_uuids(docs, folder_doc_ids);
        let names: Vec<String> = link_names.iter().map(|n| wikilink_file_name(n)).collect();
        for doc_id in &todo {
            let Some((_relay_id, uuid)) = parse_doc_id(doc_id) else {
                continue;
            };
            if html_pages.contains(uuid) {
                continue;
            }
            // Clone Arc out of DashMap ref, then drop shard lock before awareness lock.
            let Some(awareness) = docs.get(doc_id).map(|doc_ref| doc_ref.awareness()) else {
                continue;
            };
            let text = {
                let guard = awareness.read().unwrap_or_else(|e| e.into_inner());
                let txn = guard.doc.transact();
                match txn.get_text("contents") {
                    Some(contents) => contents.get_string(&txn),
                    None => continue,
                }
            };
            // Most docs mention none of the names: skip the wikilink parse.
            let folded = fold_case(&text);
            if !names.iter().any(|name| folded.contains(name.as_str())) {
                continue;
            }
            let linked: HashSet<String> = extract_wikilinks(&text)
                .iter()
                .map(|link| wikilink_file_name(link))
                .collect();
            for (linkers, name) in found.iter_mut().zip(&names) {
                if linked.contains(name) {
                    linkers.push(uuid.to_string());
                }
            }
        }
        found
    }

    /// Whether a startup reindex is planned or running, i.e. some docs'
    /// backlinks may still be only what was persisted before the restart.
    pub fn reindex_in_progress(&self) -> bool {
        self.reindex_todo
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .is_some_and(|todo| !todo.is_done())
    }

    /// For each of the files `uuids`, the docs a startup reindex has still to
    /// index that link to it. Those docs' backlinks are only what was
    /// persisted before the restart (a link added or removed just before a
    /// stop is not in them), so server-side operations that go by a file's
    /// backlinks (a move finds the docs to rewrite through them, a delete
    /// refuses while they exist) go by this for the unreached docs instead.
    /// Empty at once when no reindex is under way.
    ///
    /// Read-only. An unreached doc that is listed as a backlinker of one of
    /// the files has every one of its links resolved, exactly as indexing
    /// would, so a persisted backlink is confirmed or found stale for
    /// certain. The other unreached docs are searched for links ending in
    /// one of the files' names (see `wikilink_file_name`), which are then
    /// resolved the same way. It reads every unreached doc's text, so call it
    /// off the async runtime; call it with the step lock held so the names
    /// cannot change under it.
    pub fn unreached_linkers(
        &self,
        docs: &DashMap<String, DocWithSyncKv>,
        folder_doc_ids: &[String],
        uuids: &[String],
    ) -> UnreachedLinkers {
        let mut linkers: HashMap<String, Vec<String>> = HashMap::new();
        let todo: Vec<String> = match &*self.reindex_todo.lock().unwrap_or_else(|e| e.into_inner())
        {
            Some(todo) => todo.remaining(),
            None => return UnreachedLinkers::default(),
        };
        if todo.is_empty() || uuids.is_empty() {
            return UnreachedLinkers::default();
        }
        let unreached: HashSet<String> = todo
            .iter()
            .filter_map(|doc_id| parse_doc_id(doc_id))
            .map(|(_relay_id, uuid)| uuid.to_string())
            .collect();

        let mut entries: Vec<VirtualEntry> = Vec::new();
        // Docs listed in backlinks_v0 as linking to one of the files.
        let mut listed: HashSet<String> = HashSet::new();
        for (fi, fid) in folder_doc_ids.iter().enumerate() {
            // Clone Arc out of DashMap ref, then drop shard lock before awareness lock.
            let Some(awareness) = docs.get(fid).map(|doc_ref| doc_ref.awareness()) else {
                continue;
            };
            let guard = awareness.read().unwrap_or_else(|e| e.into_inner());
            let (_name, folder_entries) = snapshot_folder_entries(&guard.doc, fid, fi);
            entries.extend(folder_entries);
            let txn = guard.doc.transact();
            if let Some(backlinks) = txn.get_map("backlinks_v0") {
                for uuid in uuids {
                    listed.extend(read_backlinks_array(&backlinks, &txn, uuid));
                }
            }
        }
        // What `resolve_in_virtual_tree` does per link, looked up instead of
        // scanned: lower-case virtual path -> the first link target there.
        let mut targets: HashMap<String, &VirtualEntry> = HashMap::new();
        let mut paths: HashMap<&str, &str> = HashMap::new();
        for entry in &entries {
            paths.insert(entry.id.as_str(), entry.virtual_path.as_str());
            if is_link_target(&entry.virtual_path, &entry.entry_type) {
                targets
                    .entry(entry.virtual_path.to_lowercase())
                    .or_insert(entry);
            }
        }
        let wanted: HashSet<&str> = uuids.iter().map(|uuid| uuid.as_str()).collect();
        // Only files a wikilink can point at have a name to look for
        // (folders and attachments in a deleted subtree do not).
        let wanted_names: HashSet<String> = entries
            .iter()
            .filter(|entry| wanted.contains(entry.id.as_str()))
            .filter(|entry| is_link_target(&entry.virtual_path, &entry.entry_type))
            .map(|entry| wikilink_file_name(&entry.virtual_path))
            .collect();
        if wanted_names.is_empty() {
            return UnreachedLinkers { linkers, unreached };
        }

        for doc_id in &todo {
            let Some((_relay_id, doc_uuid)) = parse_doc_id(doc_id) else {
                continue;
            };
            let source_path = paths.get(doc_uuid).copied();
            if source_path.is_some_and(has_terminal_html) {
                continue; // HTML pages are never indexed
            }
            // Clone Arc out of DashMap ref, then drop shard lock before awareness lock.
            let Some(awareness) = docs.get(doc_id).map(|doc_ref| doc_ref.awareness()) else {
                continue;
            };
            let text = {
                let guard = awareness.read().unwrap_or_else(|e| e.into_inner());
                let txn = guard.doc.transact();
                match txn.get_text("contents") {
                    Some(contents) => contents.get_string(&txn),
                    None => continue,
                }
            };
            // A doc listed as a backlinker has all its links resolved. For
            // the rest, most mention none of the names: skip the wikilink
            // parse, and then the links that end in another name.
            let every_link = listed.contains(doc_uuid);
            if !every_link {
                let folded = fold_case(&text);
                if !wanted_names
                    .iter()
                    .any(|name| folded.contains(name.as_str()))
                {
                    continue;
                }
            }
            for link in extract_wikilinks(&text) {
                if !every_link && !wanted_names.contains(&wikilink_file_name(&link)) {
                    continue;
                }
                let resolved = wikilink_candidate_paths(&link, source_path)
                    .iter()
                    .find_map(|candidate| targets.get(candidate));
                if let Some(target) = resolved {
                    if wanted.contains(target.id.as_str()) {
                        let sources = linkers.entry(target.id.clone()).or_default();
                        if !sources.iter().any(|source| source == doc_uuid) {
                            sources.push(doc_uuid.to_string());
                        }
                    }
                }
            }
        }
        UnreachedLinkers { linkers, unreached }
    }

    /// Detect renames in a folder doc and update wikilinks in all backlinkers.
    ///
    /// (See `FolderApplyOutcome` for what the caller does with the result.)
    ///
    /// This is the server-level glue that:
    /// 1. Calls `detect_renames()` to diff filemeta against the cache
    /// 2. Builds virtual tree from all folder docs for link resolution
    /// 3. For each rename, reads backlinks to find source docs
    /// 4. Resolves each wikilink to confirm it points to the renamed file
    /// 5. Calls `update_wikilinks_in_doc_resolved()` for disambiguation
    /// Returns `true` if renames were detected and processed.
    fn apply_rename_updates(
        &self,
        folder_doc_id: &str,
        docs: &DashMap<String, DocWithSyncKv>,
    ) -> FolderChanges {
        // 1. Get the folder doc, detect changes, read folder name
        let (changes, folder_name) = {
            // Clone Arc out of DashMap ref, then drop shard lock before awareness lock.
            let awareness = {
                let Some(doc_ref) = docs.get(folder_doc_id) else {
                    return FolderChanges::default();
                };
                doc_ref.awareness()
            };
            // Shard lock released; safe to acquire awareness lock.
            let guard = awareness.read().unwrap_or_else(|e| e.into_inner());
            let changes = self.detect_changes(folder_doc_id, &guard.doc);
            let folder_name = read_folder_name(&guard.doc, "");
            (changes, folder_name)
        };

        if changes.renames.is_empty() {
            return changes;
        }
        let renames = changes.renames.clone();

        let Some((relay_id, _)) = parse_doc_id(folder_doc_id) else {
            tracing::error!("Invalid folder_doc_id format: {}", folder_doc_id);
            return changes;
        };

        tracing::info!(
            "Detected {} rename(s) in folder doc {}",
            renames.len(),
            folder_doc_id
        );

        // 2. Build virtual entries from all folder docs
        //    Snapshot entries one folder at a time to avoid holding multiple locks.
        let folder_doc_ids = find_all_folder_docs(docs);
        let mut entries: Vec<VirtualEntry> = Vec::new();
        for (fi, fid) in folder_doc_ids.iter().enumerate() {
            // Clone Arc out of DashMap ref, then drop shard lock before awareness lock.
            let awareness = match docs.get(fid) {
                Some(doc_ref) => doc_ref.awareness(),
                None => continue,
            };
            // Shard lock released; safe to acquire awareness lock.
            let guard = awareness.read().unwrap_or_else(|e| e.into_inner());
            let (_name, folder_entries) = snapshot_folder_entries(&guard.doc, fid, fi);
            entries.extend(folder_entries);
        }

        // 3. Patch virtual entries to reflect pre-rename state.
        //    By the time we get here, filemeta already has the new paths.
        //    Resolution must be against the old paths to correctly identify
        //    which links pointed to the renamed file.
        for rename in &renames {
            let old_virtual_path = format!("/{}{}", folder_name, rename.old_path);
            for entry in entries.iter_mut() {
                if entry.id == rename.uuid {
                    entry.virtual_path = old_virtual_path.clone();
                }
            }
        }

        // While a startup reindex is under way, backlinks_v0 is only sure to
        // be complete for the docs it has reached. One it has not reached
        // may link to a renamed file without being listed (a link added just
        // before an unclean stop), so those are found by their wikilinks.
        let old_names: Vec<&str> = renames.iter().map(|r| r.old_name.as_str()).collect();
        let unindexed_linkers =
            self.unindexed_docs_linking_by_name(docs, &folder_doc_ids, &old_names);

        // 4. For each rename, read backlinks and update content docs
        for (rename, unindexed) in renames.iter().zip(unindexed_linkers) {
            let old_virtual_path = format!("/{}{}", folder_name, rename.old_path);

            let mut source_uuids = {
                // Clone Arc out of DashMap ref, then drop shard lock before awareness lock.
                let awareness = {
                    let Some(doc_ref) = docs.get(folder_doc_id) else {
                        continue;
                    };
                    doc_ref.awareness()
                };
                // Shard lock released; safe to acquire awareness lock.
                let guard = awareness.read().unwrap_or_else(|e| e.into_inner());
                let txn = guard.doc.transact();
                if let Some(backlinks) = txn.get_map("backlinks_v0") {
                    read_backlinks_array(&backlinks, &txn, &rename.uuid)
                } else {
                    Vec::new()
                }
            };
            // The rewrite below only touches links that resolve to the
            // renamed file, so a doc whose link only resembles the name is safe.
            for uuid in unindexed {
                if !source_uuids.contains(&uuid) {
                    source_uuids.push(uuid);
                }
            }

            if source_uuids.is_empty() {
                tracing::info!(
                    "Rename {} -> {}: no backlinkers for uuid {}",
                    rename.old_name,
                    rename.new_name,
                    rename.uuid
                );
                continue;
            }

            tracing::info!(
                "Rename {} -> {}: updating {} backlinker(s)",
                rename.old_name,
                rename.new_name,
                source_uuids.len()
            );

            // 5. Update wikilinks in each source doc with resolution context
            for source_uuid in &source_uuids {
                let content_doc_id = format!("{}-{}", relay_id, source_uuid);
                // Clone Arc out of DashMap ref, then drop shard lock before awareness lock.
                let awareness = {
                    let Some(content_ref) = docs.get(&content_doc_id) else {
                        tracing::warn!(
                            "Backlinker doc {} not loaded, skipping rename update",
                            content_doc_id
                        );
                        continue;
                    };
                    content_ref.awareness()
                };
                // Shard lock released; safe to acquire awareness write lock.

                let source_virtual_path = entries
                    .iter()
                    .find(|e| e.id == *source_uuid)
                    .map(|e| e.virtual_path.clone());

                let guard = awareness.write().unwrap_or_else(|e| e.into_inner());
                match update_wikilinks_in_doc_resolved(
                    &guard.doc,
                    &rename.old_name,
                    &rename.new_name,
                    source_virtual_path.as_deref(),
                    &entries,
                    &old_virtual_path,
                ) {
                    Ok(count) => {
                        tracing::info!(
                            "Updated {} wikilink(s) in {} ({} -> {})",
                            count,
                            content_doc_id,
                            rename.old_name,
                            rename.new_name
                        );
                    }
                    Err(e) => {
                        tracing::error!(
                            "Failed to update wikilinks in {}: {:?}",
                            content_doc_id,
                            e
                        );
                    }
                }
            }
        }
        changes
    }

    /// Background worker that processes the indexing queue.
    ///
    /// Folder docs skip debounce (metadata changes are discrete events, not typing)
    /// and trigger rename detection before re-queuing content docs.
    /// Content docs debounce as before (typing produces rapid updates).
    pub async fn run_worker(
        self: Arc<Self>,
        rx: &mut mpsc::Receiver<String>,
        docs: Arc<DashMap<String, DocWithSyncKv>>,
        doc_resolver: Arc<DocumentResolver>,
    ) {
        tracing::info!("Link indexer worker started");
        // A batch left for a changed doc: the next one starts at once.
        let mut cut_short = false;
        loop {
            // 1. Wait for work: either a new channel message or poll timeout
            if !std::mem::take(&mut cut_short) {
                tokio::select! {
                    msg = rx.recv() => {
                        match msg {
                            Some(_) => { /* already in pending map, nothing extra to do */ }
                            None => break, // channel closed
                        }
                    }
                    _ = tokio::time::sleep(POLL_INTERVAL) => {}
                }
            }

            // 2. Drain any remaining channel messages (non-blocking)
            while rx.try_recv().is_ok() {}

            // ⚠️ LOCK ORDERING: DashMap shard locks < awareness RwLock
            // Same fix as search_worker — see server.rs comment for full explanation.

            // 3a. Snapshot pending entries (only DashMap shard locks, no external locks)
            let snapshot: Vec<(String, PendingEntry)> = self
                .pending
                .iter()
                .map(|e| (e.key().clone(), e.value().clone()))
                .collect();
            // Iterator dropped — all shard locks released.

            // 3b. Filter to ready (safe to acquire awareness locks now)
            let mut ready: Vec<(String, PendingEntry)> = snapshot
                .into_iter()
                .filter(|(key, entry)| {
                    let is_folder = is_folder_doc(key, &docs).is_some();
                    is_folder || entry.is_ready(DEBOUNCE_DURATION)
                })
                .collect();
            // A folder change re-queues every loaded doc of the folder (10k
            // in production, minutes of work): the docs that changed go first.
            ready.sort_by_key(|(_, entry)| entry.background);

            // 4. Process each ready doc (sequentially, but NO sleeping between them)
            // One all-folders listing per batch; the content branch below
            // needed one per doc, which multiplied under backlog.
            let folder_doc_ids = find_all_folder_docs(&docs);
            let mut background_done = false;
            for (doc_id, queued) in ready {
                // And a doc that changes meanwhile goes before the rest of
                // them, after at least one, so a folder written to over and
                // over cannot hold them up for good.
                if queued.background {
                    if background_done && self.has_changed_doc_ready() {
                        cut_short = true;
                        break;
                    }
                    background_done = true;
                }
                {
                    // One step at a time against the startup reindex (see
                    // `step_lock`). No await inside this block once it is held.
                    let _at_step = WorkerAtStep::new(&self.worker_at_step);
                    let _step = self.step_lock.lock().await;
                    // Re-check folder status (need fresh content UUIDs).
                    if let Some(content_uuids) = is_folder_doc(&doc_id, &docs) {
                        // Folder doc — process immediately (no debounce)

                        // 1. Detect renames BEFORE re-queuing content docs
                        let changes = self.apply_rename_updates(&doc_id, &docs);

                        // 2. Re-queue loaded content docs — but ONLY when folder
                        //    membership actually changed (add/remove/move), and
                        //    SKIP when renames were processed. The rename system
                        //    already updated wikilinks in backlinker content docs;
                        //    re-queuing them would race the next rename (resolve
                        //    the OLD name against NEW metadata, fail, clear
                        //    backlinks). Metadata-only folder writes (hash/mtime)
                        //    re-queue nothing — the blanket re-queue used to put
                        //    every loaded content doc (2k+) back on the queue on
                        //    each folder touch and starved the whole pipeline.
                        if !changes.renames.is_empty() {
                            tracing::info!(
                                "Folder doc {}: skipping content re-queue after rename (avoids stale backlink race)",
                                doc_id
                            );
                        } else if changes.membership_changed {
                            tracing::info!(
                                "Folder doc {} has {} content docs, re-queuing loaded ones",
                                doc_id,
                                content_uuids.len()
                            );
                            let relay_id = parse_doc_id(&doc_id)
                                .map(|(r, _)| r)
                                .unwrap_or(&doc_id[..36.min(doc_id.len())]);
                            for uuid in content_uuids {
                                let content_id = format!("{}-{}", relay_id, uuid);
                                if let Some(lease) =
                                    docs.get(&content_id).map(|doc| doc.awareness())
                                {
                                    tracing::info!("Re-queuing content doc: {}", content_id);
                                    self.queue(&content_id, Some(lease), true);
                                }
                            }
                        } else {
                            tracing::debug!(
                                "Folder doc {}: metadata-only update, no content re-queue",
                                doc_id
                            );
                        }

                        // Update DocumentResolver so MCP tools see current paths
                        doc_resolver.update_folder(&doc_id, &docs);
                    } else {
                        // Content doc — index it
                        tracing::info!("Indexing content doc: {}", doc_id);
                        #[cfg(test)]
                        if let Some(hook) = self.worker_index_hook.lock().unwrap().as_ref() {
                            hook();
                        }
                        match self.index_document(&doc_id, &docs, &folder_doc_ids) {
                            Ok(()) => tracing::info!("Successfully indexed: {}", doc_id),
                            Err(e) => tracing::error!("Failed to index {}: {:?}", doc_id, e),
                        }
                    }
                    // A concurrent update increments the generation. In that case
                    // keep the entry queued so the newer state gets another pass.
                    self.mark_indexed(&doc_id, queued.generation);
                    self.worker_steps
                        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                }
                // Yield to tokio scheduler between batch items to prevent
                // monopolizing a worker thread during large batches.
                tokio::task::yield_now().await;
            }
        }
    }

    /// Whether a doc queued for a change of its own is due: a folder, or
    /// any other doc once its debounce is over.
    fn has_changed_doc_ready(&self) -> bool {
        let mut waiting: Vec<String> = Vec::new();
        for entry in self.pending.iter().filter(|entry| !entry.background) {
            if entry.is_ready(DEBOUNCE_DURATION) {
                return true;
            }
            waiting.push(entry.key().clone());
        }
        // Pending shard locks released before the cache's are taken.
        waiting
            .iter()
            .any(|doc_id| self.filemeta_cache.contains_key(doc_id))
    }

    /// Take the step lock for a change that rewrites filemeta, wikilinks
    /// and backlinks together outside the worker (a server-side move), so no
    /// reindex or worker step sees it half-applied. Take it before any
    /// DashMap shard or awareness lock.
    pub async fn lock_step(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.step_lock.lock().await
    }

    /// Whether `folder_doc` shows a file renamed that the worker has not
    /// processed yet: the folder is queued, and a file's link name differs
    /// from the one in the worker's baseline.
    ///
    /// A rename is the one folder change the reindex has to wait for: until
    /// the worker has rewritten the wikilinks, docs' text still uses the old
    /// name, which no longer resolves. Files added, removed or moved rewrite
    /// nothing, and indexing against them as they are now is simply right.
    ///
    /// Call it with the folder's awareness lock held and `step_lock` taken.
    /// Whoever changes filemeta queues the folder before the change can be
    /// read (a client through the update callback, server code itself), and
    /// the worker only clears the entry, inside its own step, once its
    /// baseline has caught up. So `false` means every name just read is one
    /// the worker has already acted on.
    fn rename_unprocessed(&self, folder_doc_id: &str, folder_doc: &Doc) -> bool {
        if !self.pending.contains_key(folder_doc_id) {
            return false;
        }
        // No baseline yet (a folder first seen after startup): the worker's
        // first pass only seeds it, so there is nothing to wait for.
        let Some(baseline) = self.filemeta_cache.get(folder_doc_id) else {
            return false;
        };
        let Some(current) = read_filemeta_names(folder_doc) else {
            return false;
        };
        current.iter().any(|(uuid, (link_name, _path))| {
            baseline
                .get(uuid)
                .is_some_and(|(baseline_name, _path)| baseline_name != link_name)
        })
    }

    /// `rename_unprocessed` for any folder, taking each folder's awareness
    /// lock itself. The reindex's cheap look before it takes the step lock;
    /// the check that counts is the one inside the step.
    fn any_rename_unprocessed(
        &self,
        docs: &DashMap<String, DocWithSyncKv>,
        folder_doc_ids: &[String],
    ) -> bool {
        folder_doc_ids.iter().any(|fid| {
            if !self.pending.contains_key(fid) {
                return false;
            }
            // Clone Arc out of DashMap ref, then drop shard lock before awareness lock.
            let Some(awareness) = docs.get(fid).map(|doc_ref| doc_ref.awareness()) else {
                return false;
            };
            let guard = awareness.read().unwrap_or_else(|e| e.into_inner());
            self.rename_unprocessed(fid, &guard.doc)
        })
    }

    /// Server glue: unwraps DocWithSyncKv, delegates to core function.
    /// Resolves links across ALL loaded folder docs (cross-folder backlinks).
    pub(crate) fn index_document(
        &self,
        doc_id: &str,
        docs: &DashMap<String, DocWithSyncKv>,
        folder_doc_ids: &[String],
    ) -> anyhow::Result<()> {
        self.index_document_step(doc_id, docs, folder_doc_ids, false)
            .map(|_| ())
    }

    /// `index_document`, optionally giving way to renames the worker has not
    /// applied (the startup reindex): with `yield_to_renames` it writes
    /// nothing and returns `RenamePending` if any folder it snapshots has one.
    fn index_document_step(
        &self,
        doc_id: &str,
        docs: &DashMap<String, DocWithSyncKv>,
        folder_doc_ids: &[String],
        yield_to_renames: bool,
    ) -> anyhow::Result<IndexStep> {
        let (_relay_id, doc_uuid) = parse_doc_id(doc_id)
            .ok_or_else(|| anyhow::anyhow!("Invalid doc_id format: {}", doc_id))?;

        if folder_doc_ids.is_empty() {
            return Err(anyhow::anyhow!("No folder docs found for indexing"));
        }

        let mut doc_path: Option<String> = None;
        for fid in folder_doc_ids {
            let awareness = match docs.get(fid) {
                Some(r) => r.awareness(),
                None => continue,
            };
            let guard = awareness.read().unwrap_or_else(|e| e.into_inner());
            let txn = guard.doc.transact();
            if let Some(filemeta) = txn.get_map("filemeta_v0") {
                if let Some(path) = find_path_for_uuid(&filemeta, &txn, doc_uuid) {
                    doc_path = Some(path);
                    break;
                }
            }
        }

        if doc_path
            .as_deref()
            .is_some_and(|path| path.ends_with(".html"))
        {
            // v1 wikilink extraction is Markdown-oriented; HTML can contain false
            // positives in attributes, scripts, and styles.
            let empty_targets = HashSet::new();
            for fid in folder_doc_ids {
                let awareness = match docs.get(fid) {
                    Some(r) => r.awareness(),
                    None => continue,
                };
                let guard = awareness.write().unwrap_or_else(|e| e.into_inner());
                apply_backlink_diff(&guard.doc, doc_uuid, &empty_targets);
            }
            return Ok(IndexStep::Done);
        }

        // Phase 1: Extract content text under a short-lived read lock.
        // Clone Arc out of DashMap ref, then drop shard lock before awareness lock.
        let markdown = {
            let awareness = docs
                .get(doc_id)
                .ok_or_else(|| anyhow::anyhow!("Content doc not found: {}", doc_id))?
                .awareness();
            // Shard lock released; safe to acquire awareness lock.
            let guard = awareness.read().unwrap_or_else(|e| e.into_inner());
            let txn = guard.doc.transact();
            if let Some(contents) = txn.get_text("contents") {
                contents.get_string(&txn)
            } else {
                return Ok(IndexStep::Done); // No content, nothing to index
            }
        };

        let link_names = extract_wikilinks(&markdown);
        tracing::debug!(
            "Doc {}: content length={}, wikilinks={:?}",
            doc_uuid,
            markdown.len(),
            link_names
        );

        // Phase 2: Snapshot folder metadata (read locks, one at a time).
        // Each lock is held only long enough to read filemeta + folder name.
        // DashMap shard lock is released before acquiring awareness lock.
        let mut entries: Vec<VirtualEntry> = Vec::new();
        for (fi, fid) in folder_doc_ids.iter().enumerate() {
            // Clone Arc out of DashMap ref, then drop shard lock before awareness lock.
            let awareness = match docs.get(fid) {
                Some(r) => r.awareness(),
                None => continue,
            };
            // Shard lock released; safe to acquire awareness lock.
            let guard = awareness.read().unwrap_or_else(|e| e.into_inner());
            // Checked under the same lock as the snapshot, so the names
            // resolved against below are ones the worker has acted on.
            if yield_to_renames && self.rename_unprocessed(fid, &guard.doc) {
                return Ok(IndexStep::RenamePending);
            }
            let (_name, folder_entries) = snapshot_folder_entries(&guard.doc, fid, fi);
            entries.extend(folder_entries);
        }

        // Phase 3: Resolve links (pure computation, no locks).
        let targets_per_folder =
            compute_backlink_targets(doc_uuid, &link_names, &entries, folder_doc_ids.len());

        tracing::debug!(
            "Doc {}: resolved {} links across {} folders",
            doc_uuid,
            link_names.len(),
            folder_doc_ids.len()
        );

        // Phase 4: Write backlinks (write locks, one at a time).
        // Each lock is held only for the duration of one folder's backlink update.
        // Note: Folder state may have changed between Phase 2 and Phase 4, making
        // snapshots stale. This is tolerable because the debounce/re-queue pipeline
        // self-corrects: any concurrent folder change triggers a new indexing pass.
        for (fi, fid) in folder_doc_ids.iter().enumerate() {
            // Clone Arc out of DashMap ref, then drop shard lock before awareness lock.
            let awareness = match docs.get(fid) {
                Some(r) => r.awareness(),
                None => continue,
            };
            // Shard lock released; safe to acquire awareness write lock.
            let guard = awareness.write().unwrap_or_else(|e| e.into_inner());
            apply_backlink_diff(&guard.doc, doc_uuid, &targets_per_folder[fi]);
        }

        Ok(IndexStep::Done)
    }

    #[cfg(test)]
    fn run_reindex_step_hook(&self) {
        if let Some(hook) = self.reindex_step_hook.lock().unwrap().as_ref() {
            hook();
        }
    }

    /// Seed the filemeta cache for all folder docs.
    ///
    /// This prevents false (or missed) renames on the first folder doc update
    /// after startup: without a cached snapshot, detect_renames has no baseline
    /// to diff against. Must run before the link indexer worker starts and
    /// before clients can edit, and must not be repeated while the worker runs
    /// (re-seeding would overwrite a baseline the worker has not diffed yet).
    pub fn seed_filemeta_cache(&self, docs: &DashMap<String, DocWithSyncKv>) {
        let folder_doc_ids = find_all_folder_docs(docs);
        for folder_doc_id in &folder_doc_ids {
            // Clone Arc out of DashMap ref, then drop shard lock before awareness lock.
            let awareness = match docs.get(folder_doc_id) {
                Some(doc_ref) => doc_ref.awareness(),
                None => continue,
            };
            // Shard lock released; safe to acquire awareness lock.
            let guard = awareness.read().unwrap_or_else(|e| e.into_inner());
            self.detect_changes(folder_doc_id, &guard.doc);
        }
        tracing::info!(
            "Seeded filemeta cache for {} folder docs",
            folder_doc_ids.len()
        );
    }

    /// Note every loaded doc as still to be reindexed. Call it before the
    /// server takes requests when the reindex itself starts later, on
    /// another thread: from here until `reindex_backlinks` has indexed a doc,
    /// a rename looks at that doc's text as well as at the backlinks.
    pub fn plan_reindex(&self, docs: &DashMap<String, DocWithSyncKv>) {
        let doc_ids: Vec<String> = docs.iter().map(|e| e.key().clone()).collect();
        self.set_reindex_todo(Some(ReindexTodo::new(Arc::new(doc_ids))));
    }

    /// The reindex is done with the doc at `next - 1` of its current list.
    fn advance_reindex_todo(&self, passed_over: Option<&str>) {
        if let Some(todo) = &mut *self.reindex_todo.lock().unwrap_or_else(|e| e.into_inner()) {
            todo.next += 1;
            if let Some(doc_id) = passed_over {
                todo.passed_over.push(doc_id.to_string());
            }
        }
    }

    fn set_reindex_todo(&self, todo: Option<ReindexTodo>) {
        *self.reindex_todo.lock().unwrap_or_else(|e| e.into_inner()) = todo;
    }

    /// Index every loaded content doc's wikilinks into backlinks_v0.
    ///
    /// Blocking and CPU-heavy (minutes at several thousand docs): call it via
    /// spawn_blocking, never on a runtime thread (taking `step_lock` panics
    /// there rather than stalling the runtime). Takes each awareness lock only for
    /// one doc/folder step (same discipline as `index_document` in the
    /// worker), so it can run while the server serves requests and while the
    /// link indexer worker runs. `progress` is updated as it goes;
    /// `cancelled` is polled between docs so shutdown does not wait for it.
    pub fn reindex_backlinks(
        &self,
        docs: &DashMap<String, DocWithSyncKv>,
        progress: &ReindexProgress,
        cancelled: impl Fn() -> bool,
    ) {
        let started = std::time::Instant::now();
        let mut indexed = 0;
        let mut skipped = 0;

        // The list `plan_reindex` made, or one made now.
        let doc_ids: Arc<Vec<String>> = {
            let mut slot = self.reindex_todo.lock().unwrap_or_else(|e| e.into_inner());
            match &mut *slot {
                Some(planned) => {
                    planned.next = 0;
                    planned.passed_over.clear();
                    planned.doc_ids.clone()
                }
                None => {
                    let doc_ids = Arc::new(docs.iter().map(|e| e.key().clone()).collect());
                    *slot = Some(ReindexTodo::new(Arc::clone(&doc_ids)));
                    doc_ids
                }
            }
        };
        progress.start(doc_ids.len());
        // Pre-compute folder doc IDs once (avoids re-scanning on every iteration).
        let folder_doc_ids = find_all_folder_docs(docs);
        tracing::info!(
            "Reindexing backlinks: {} docs against {} folder docs...",
            doc_ids.len(),
            folder_doc_ids.len()
        );

        let cancel = |done: usize| {
            tracing::info!(
                "Backlink reindexing cancelled after {} of {} docs",
                done,
                doc_ids.len()
            );
            self.set_reindex_todo(None);
            progress.finish(ReindexState::Cancelled, started.elapsed());
        };
        let left_count = |by: isize| {
            use std::sync::atomic::Ordering;
            if by > 0 {
                progress.left.fetch_add(1, Ordering::Relaxed);
            } else {
                progress.left.fetch_sub(1, Ordering::Relaxed);
            }
        };

        // Docs passed over because a rename never got applied (see
        // `WorkerStall`).
        let mut passed_over: Vec<String> = Vec::new();
        let mut stall = WorkerStall::new(self.rename_wait_stall);
        for (i, doc_id) in doc_ids.iter().enumerate() {
            match self.reindex_doc(doc_id, docs, &folder_doc_ids, &mut stall, &cancelled) {
                None => return cancel(i),
                Some(ReindexedDoc::Indexed) => {
                    indexed += 1;
                    self.advance_reindex_todo(None);
                }
                Some(ReindexedDoc::Skipped) => {
                    skipped += 1;
                    self.advance_reindex_todo(None);
                }
                Some(ReindexedDoc::PassedOver) => {
                    passed_over.push(doc_id.clone());
                    left_count(1);
                    self.advance_reindex_todo(Some(doc_id));
                }
            }
            progress.advance();
        }

        // The worker was written off while a rename waited. If it was only
        // held up, it has applied the rename by now: one more go at the docs
        // passed over, with fresh patience. All along they stay listed as
        // not indexed, until this reindex ends.
        let mut left = 0;
        if !passed_over.is_empty() {
            let passed_over = Arc::new(passed_over);
            self.set_reindex_todo(Some(ReindexTodo::new(Arc::clone(&passed_over))));
            let mut stall = WorkerStall::new(self.rename_wait_stall);
            for (i, doc_id) in passed_over.iter().enumerate() {
                match self.reindex_doc(doc_id, docs, &folder_doc_ids, &mut stall, &cancelled) {
                    None => return cancel(doc_ids.len() - passed_over.len() + i),
                    Some(ReindexedDoc::Indexed) => {
                        indexed += 1;
                        left_count(-1);
                        self.advance_reindex_todo(None);
                    }
                    Some(ReindexedDoc::Skipped) => {
                        skipped += 1;
                        left_count(-1);
                        self.advance_reindex_todo(None);
                    }
                    Some(ReindexedDoc::PassedOver) => {
                        left += 1;
                        self.advance_reindex_todo(Some(doc_id));
                    }
                }
            }
        }

        self.set_reindex_todo(None);
        progress.finish(ReindexState::Ready, started.elapsed());
        tracing::info!(
            "Backlink reindexing complete: {} content docs indexed, {} skipped, {} left as persisted, in {:.1}s",
            indexed,
            skipped,
            left,
            started.elapsed().as_secs_f64()
        );
    }

    /// One doc of the startup reindex: index it, first waiting for the
    /// worker to apply any rename it has not got to (see
    /// `rename_unprocessed`). `None` when cancelled.
    fn reindex_doc(
        &self,
        doc_id: &str,
        docs: &DashMap<String, DocWithSyncKv>,
        folder_doc_ids: &[String],
        stall: &mut WorkerStall,
        cancelled: &impl Fn() -> bool,
    ) -> Option<ReindexedDoc> {
        loop {
            if cancelled() {
                return None;
            }
            // A rename the worker has not applied yet: the doc's text still
            // has the old link while filemeta has the new name, so indexing
            // now would drop a real backlink, and the worker's rename (which
            // finds the docs to rewrite through backlinks) would then miss
            // this doc. Let the worker go first.
            if !self.any_rename_unprocessed(docs, folder_doc_ids) {
                let step = {
                    let _step = self.step_lock.blocking_lock();
                    #[cfg(test)]
                    self.run_reindex_step_hook();
                    self.index_document_step(doc_id, docs, folder_doc_ids, true)
                };
                match step {
                    Ok(IndexStep::Done) => {
                        stall.reset();
                        return Some(ReindexedDoc::Indexed);
                    }
                    // Not all docs are content docs
                    Err(_) => return Some(ReindexedDoc::Skipped),
                    // One landed during the step; wait for it too.
                    Ok(IndexStep::RenamePending) => {}
                }
            }
            let worker = WorkerActivity {
                steps: self.worker_steps.load(std::sync::atomic::Ordering::Relaxed),
                at_step: self
                    .worker_at_step
                    .load(std::sync::atomic::Ordering::Relaxed),
            };
            if stall.worker_gone(worker) {
                return Some(ReindexedDoc::PassedOver);
            }
            std::thread::sleep(RENAME_WAIT_POLL);
        }
    }
}

/// What `LinkIndexer::unreached_linkers` found.
#[derive(Debug, Default)]
pub struct UnreachedLinkers {
    /// File uuid -> the unreached docs that link to it.
    pub linkers: HashMap<String, Vec<String>>,
    /// Every doc the reindex has still to index. For one of these, a
    /// persisted backlink that is not in `linkers` is stale.
    pub unreached: HashSet<String>,
}

/// What the startup reindex did with one doc.
enum ReindexedDoc {
    Indexed,
    /// Not a content doc, or gone.
    Skipped,
    /// A rename waited and the worker was written off: backlinks left as
    /// they were.
    PassedOver,
}

/// Marks the worker as waiting for `step_lock` or inside a step for as long
/// as it lives (cleared also when the wait is dropped half-way, on shutdown,
/// or the step panics).
struct WorkerAtStep<'a>(&'a std::sync::atomic::AtomicBool);

impl<'a> WorkerAtStep<'a> {
    fn new(flag: &'a std::sync::atomic::AtomicBool) -> Self {
        flag.store(true, std::sync::atomic::Ordering::Relaxed);
        Self(flag)
    }
}

impl Drop for WorkerAtStep<'_> {
    fn drop(&mut self) {
        self.0.store(false, std::sync::atomic::Ordering::Relaxed);
    }
}

/// What the reindex can see of the worker.
#[derive(Clone, Copy)]
struct WorkerActivity {
    /// Items processed so far.
    steps: u64,
    /// It is waiting for the step lock, which someone else holds, or is
    /// inside a step of its own.
    at_step: bool,
}

/// The docs of a startup reindex, in the order it indexes them, and how far it
/// has got.
struct ReindexTodo {
    doc_ids: Arc<Vec<String>>,
    next: usize,
    /// Docs before `next` that were passed over, not indexed.
    passed_over: Vec<String>,
}

impl ReindexTodo {
    fn new(doc_ids: Arc<Vec<String>>) -> Self {
        Self {
            doc_ids,
            next: 0,
            passed_over: Vec::new(),
        }
    }

    /// Every doc not indexed yet.
    fn remaining(&self) -> Vec<String> {
        let mut remaining = self.passed_over.clone();
        remaining.extend_from_slice(&self.doc_ids[self.next.min(self.doc_ids.len())..]);
        remaining
    }

    fn is_done(&self) -> bool {
        self.passed_over.is_empty() && self.next >= self.doc_ids.len()
    }
}

/// What one `index_document_step` did.
#[derive(Debug, PartialEq, Eq)]
enum IndexStep {
    /// Indexed, or nothing to index.
    Done,
    /// Wrote nothing: a rename is waiting for the worker.
    RenamePending,
}

/// The reindex's patience while it waits for the worker to apply a rename.
/// A worker that keeps taking steps, or that is waiting for the step lock or
/// inside a step, is alive, and the reindex waits for it however long it
/// takes. One that does none of these for `limit` is dead or stuck: the reindex then passes
/// over the docs it would have to wait for, leaving their backlinks as they
/// were before the restart, until the worker moves again.
struct WorkerStall {
    limit: Duration,
    /// When the current wait began, and the worker's step count then.
    waiting: Option<(std::time::Instant, u64)>,
    /// The worker's step count when it was written off.
    gone_at: Option<u64>,
}

impl WorkerStall {
    fn new(limit: Duration) -> Self {
        Self {
            limit,
            waiting: None,
            gone_at: None,
        }
    }

    /// Called each time the reindex finds a rename still waiting.
    fn worker_gone(&mut self, worker: WorkerActivity) -> bool {
        if let Some(steps_then) = self.gone_at {
            if steps_then == worker.steps && !worker.at_step {
                return true;
            }
            // It moved after all: held up, not dead.
            self.gone_at = None;
            self.waiting = None;
        }
        match self.waiting {
            Some((since, seen)) if seen == worker.steps && !worker.at_step => {
                if since.elapsed() >= self.limit {
                    tracing::error!(
                        "Backlink reindex: a rename has waited {:?} with no link indexer worker \
                         activity; leaving the backlinks of docs that would have to wait as they \
                         were before the restart",
                        self.limit
                    );
                    self.gone_at = Some(worker.steps);
                }
            }
            _ => self.waiting = Some((std::time::Instant::now(), worker.steps)),
        }
        self.gone_at.is_some()
    }

    /// The reindex got a step in: the next wait starts from scratch.
    fn reset(&mut self) {
        self.waiting = None;
    }
}

/// State of the startup backlink reindex (see [`ReindexProgress`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReindexState {
    /// Not started yet (docs still loading).
    Pending = 0,
    /// Running: backlinks_v0 holds the state persisted before the restart,
    /// refreshed doc by doc.
    Indexing = 1,
    /// Finished.
    Ready = 2,
    /// Stopped by shutdown before finishing.
    Cancelled = 3,
    /// The reindex panicked; backlinks stay as persisted before the restart.
    Failed = 4,
}

impl ReindexState {
    pub fn as_str(self) -> &'static str {
        match self {
            ReindexState::Pending => "pending",
            ReindexState::Indexing => "indexing",
            ReindexState::Ready => "ready",
            ReindexState::Cancelled => "cancelled",
            ReindexState::Failed => "failed",
        }
    }
}

/// Lock-free progress of the startup backlink reindex, readable from request
/// handlers (/ready) while the reindex runs on a blocking thread.
#[derive(Debug, Default)]
pub struct ReindexProgress {
    state: std::sync::atomic::AtomicU8,
    done: std::sync::atomic::AtomicUsize,
    left: std::sync::atomic::AtomicUsize,
    total: std::sync::atomic::AtomicUsize,
    duration_ms: std::sync::atomic::AtomicU64,
}

impl ReindexProgress {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn state(&self) -> ReindexState {
        use std::sync::atomic::Ordering;
        match self.state.load(Ordering::Acquire) {
            1 => ReindexState::Indexing,
            2 => ReindexState::Ready,
            3 => ReindexState::Cancelled,
            4 => ReindexState::Failed,
            _ => ReindexState::Pending,
        }
    }

    /// Docs processed so far, and the total to process.
    pub fn counts(&self) -> (usize, usize) {
        use std::sync::atomic::Ordering;
        (
            self.done.load(Ordering::Relaxed),
            self.total.load(Ordering::Relaxed),
        )
    }

    /// Wall time of the finished reindex, in milliseconds (0 until finished).
    pub fn duration_ms(&self) -> u64 {
        self.duration_ms.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub fn start(&self, total: usize) {
        use std::sync::atomic::Ordering;
        self.done.store(0, Ordering::Relaxed);
        self.left.store(0, Ordering::Relaxed);
        self.total.store(total, Ordering::Relaxed);
        self.state
            .store(ReindexState::Indexing as u8, Ordering::Release);
    }

    /// Docs whose backlinks the reindex left as persisted before the restart
    /// (it stopped waiting for a worker that showed no activity).
    pub fn left(&self) -> usize {
        self.left.load(std::sync::atomic::Ordering::Relaxed)
    }

    fn advance(&self) {
        self.done.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }

    /// Mark finished. Also used when there is nothing to reindex.
    pub fn finish(&self, state: ReindexState, elapsed: std::time::Duration) {
        use std::sync::atomic::Ordering;
        self.duration_ms
            .store(elapsed.as_millis() as u64, Ordering::Relaxed);
        self.state.store(state as u8, Ordering::Release);
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use yrs::{Any, Doc, GetString, Map, Text, Transact, WriteTxn};

    // === Debounce pipeline tests ===

    #[tokio::test]
    async fn rapid_updates_send_single_channel_message() {
        let (indexer, mut rx) = LinkIndexer::new();

        // Simulate rapid updates (like typing in editor)
        indexer.queue_document_update_with_lease("doc-1", None);
        indexer.queue_document_update_with_lease("doc-1", None);
        indexer.queue_document_update_with_lease("doc-1", None);

        // Should have exactly one message in channel (not three)
        assert!(rx.try_recv().is_ok(), "should have one message");
        assert!(rx.try_recv().is_err(), "should not have more messages");
    }

    // Prevents: link-indexer worker self-deadlock — run_worker re-queues a
    // folder's content docs into its own bounded queue and is the only
    // consumer, so a blocking send froze the worker (and every later caller)
    // once one folder batch exceeded the channel capacity. Observed in prod
    // 2026-06-09: worker died mid-batch on a 1045-doc folder; every file
    // created afterwards was unrenamable ("Move failed: 400") until restart.
    #[tokio::test]
    async fn queue_document_update_does_not_block_when_channel_is_full() {
        let (indexer, _rx) = LinkIndexer::new();

        // Fill the channel to capacity (receiver never drains).
        for i in 0..1000 {
            indexer.queue_document_update_with_lease(&format!("doc-{i}"), None);
        }
        assert_eq!(
            indexer.index_tx.capacity(),
            0,
            "test setup: channel must be full to exercise the Full branch"
        );

        // The next update must return promptly, not block on the full channel
        // (try_send drops the signal; the worker's poll covers the gap).
        indexer.queue_document_update_with_lease("doc-overflow", None);

        // The doc is still tracked in pending, so the worker's poll picks it up.
        assert!(
            indexer.pending.contains_key("doc-overflow"),
            "doc must remain in the pending map despite the dropped wake-up"
        );
    }

    #[tokio::test]
    async fn pending_entry_remains_a_gc_lease_until_indexed() {
        let (indexer, _rx) = LinkIndexer::new();
        let lease = Arc::new(RwLock::new(crate::sync::awareness::Awareness::new(
            Doc::new(),
        )));
        indexer.queue_document_update_with_lease("doc-lease", Some(lease.clone()));
        assert_eq!(Arc::strong_count(&lease), 2);

        let generation = indexer.pending.get("doc-lease").unwrap().generation;
        indexer.mark_indexed("doc-lease", generation);
        assert_eq!(Arc::strong_count(&lease), 1);
    }

    #[tokio::test]
    async fn indexing_ack_does_not_remove_concurrent_update() {
        let (indexer, _rx) = LinkIndexer::new();
        indexer.queue_document_update_with_lease("doc-race", None);
        let scanned_generation = indexer.pending.get("doc-race").unwrap().generation;

        indexer.queue_document_update_with_lease("doc-race", None);
        indexer.mark_indexed("doc-race", scanned_generation);

        assert!(indexer.pending.contains_key("doc-race"));
        assert!(indexer.pending.get("doc-race").unwrap().generation > scanned_generation);
    }

    // Prevents: a page that a folder change re-queued, then edited (the
    // page an image was dropped into), still waiting behind the folder.
    #[tokio::test]
    async fn an_edit_moves_a_requeued_doc_to_the_front() {
        let (indexer, _rx) = LinkIndexer::new();
        let background = |id: &str| indexer.pending.get(id).unwrap().background;
        indexer.queue("doc-page", None, true);
        assert!(background("doc-page"));
        indexer.queue_document_update_with_lease("doc-page", None);
        assert!(!background("doc-page"));
        // A later folder change leaves it in front.
        indexer.queue("doc-page", None, true);
        assert!(!background("doc-page"));
    }

    #[tokio::test]
    async fn debounce_completes_after_updates_settle() {
        let (indexer, _rx) = LinkIndexer::new();

        // First update
        indexer.queue_document_update_with_lease("doc-1", None);

        // Simulate rapid updates over 500ms
        for _ in 0..5 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            indexer.queue_document_update_with_lease("doc-1", None);
        }

        // Not ready yet (last update was just now)
        assert!(
            !indexer.is_ready("doc-1"),
            "should not be ready during rapid updates"
        );

        // Wait for full debounce duration
        tokio::time::sleep(DEBOUNCE_DURATION + Duration::from_millis(100)).await;

        // Now should be ready (no updates during the wait)
        assert!(
            indexer.is_ready("doc-1"),
            "should be ready after debounce settles"
        );
    }

    #[tokio::test]
    async fn new_updates_after_indexing_requeue() {
        let (indexer, mut rx) = LinkIndexer::new();

        // First update cycle
        indexer.queue_document_update_with_lease("doc-1", None);
        assert!(rx.try_recv().is_ok());

        // Simulate indexing complete
        let generation = indexer.pending.get("doc-1").unwrap().generation;
        indexer.mark_indexed("doc-1", generation);

        // New update should send a new channel message (not suppressed)
        indexer.queue_document_update_with_lease("doc-1", None);
        assert!(
            rx.try_recv().is_ok(),
            "should queue new message after mark_indexed"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn failed_ack_restarts_debounce_ceiling() {
        // Without the reset, a surviving entry keeps its original
        // first_queued and stays permanently ready, reindexing on every
        // poll tick during sustained editing.
        let (indexer, _rx) = LinkIndexer::new();
        indexer.queue_document_update_with_lease("doc-1", None);
        tokio::time::advance(DEBOUNCE_DURATION + Duration::from_millis(10)).await;
        assert!(indexer.is_ready("doc-1"));

        let scanned = indexer.pending.get("doc-1").unwrap().generation;
        indexer.queue_document_update_with_lease("doc-1", None); // concurrent edit
        indexer.mark_indexed("doc-1", scanned); // ack fails: generation moved

        assert!(indexer.pending.contains_key("doc-1"));
        assert!(
            !indexer.is_ready("doc-1"),
            "failed ack must restart the debounce ceiling"
        );
    }

    #[tokio::test]
    async fn continuous_editing_hits_ceiling() {
        let (indexer, _rx) = LinkIndexer::new();

        // First update
        indexer.queue_document_update_with_lease("doc-1", None);

        // Simulate continuous typing: update every 500ms for 3 seconds.
        // Each update resets last_updated, but first_queued stays at the original time.
        for _ in 0..6 {
            tokio::time::sleep(Duration::from_millis(500)).await;
            indexer.queue_document_update_with_lease("doc-1", None);
        }

        // At this point ~3s have elapsed since first_queued.
        // last_updated was just reset, so debounce (last_updated >= 2s) would NOT fire.
        // But ceiling (first_queued >= 2s) should fire.
        assert!(
            indexer.is_ready("doc-1"),
            "should be ready via ceiling even though last_updated was just reset"
        );
    }

    // === parse_doc_id tests ===

    #[test]
    fn parses_valid_doc_id() {
        let doc_id = "cb696037-0f72-4e93-8717-4e433129d789-f7c85d0f-8bb4-4a03-80b5-408498d77c52";
        let result = parse_doc_id(doc_id);
        assert_eq!(
            result,
            Some((
                "cb696037-0f72-4e93-8717-4e433129d789",
                "f7c85d0f-8bb4-4a03-80b5-408498d77c52"
            ))
        );
    }

    #[test]
    fn returns_none_for_invalid_format() {
        assert_eq!(parse_doc_id("too-short"), None);
        assert_eq!(parse_doc_id(""), None);
    }

    // === Test Helpers ===

    /// Create a folder Y.Doc with filemeta_v0 populated.
    /// entries: &[("/path.md", "uuid")]
    ///
    /// Uses Any::Map (plain objects) to match what real Y.js clients produce.
    /// JavaScript `ymap.set(key, { id, type, version })` stores as Any::Map,
    /// not as a nested YMap.
    fn create_folder_doc(entries: &[(&str, &str)]) -> Doc {
        let doc = Doc::new();
        {
            let mut txn = doc.transact_mut();
            let filemeta = txn.get_or_insert_map("filemeta_v0");
            for (path, uuid) in entries {
                let mut map = HashMap::new();
                map.insert("id".to_string(), Any::String((*uuid).into()));
                map.insert("type".to_string(), Any::String("markdown".into()));
                map.insert("version".to_string(), Any::Number(0.0));
                filemeta.insert(&mut txn, *path, Any::Map(map.into()));
            }
        }
        doc
    }

    /// Set the folder display name in a folder doc's folder_config Y.Map.
    fn set_folder_name(doc: &Doc, name: &str) {
        let mut txn = doc.transact_mut();
        let config = txn.get_or_insert_map("folder_config");
        config.insert(&mut txn, "name", Any::String(name.into()));
    }

    /// Create a content Y.Doc with Y.Text("contents").
    fn create_content_doc(markdown: &str) -> Doc {
        let doc = Doc::new();
        {
            let mut txn = doc.transact_mut();
            let text = txn.get_or_insert_text("contents");
            text.insert(&mut txn, 0, markdown);
        }
        doc
    }

    /// Read backlinks_v0 for a given target UUID from a folder doc.
    fn read_backlinks(folder_doc: &Doc, target_uuid: &str) -> Vec<String> {
        let txn = folder_doc.transact();
        if let Some(backlinks) = txn.get_map("backlinks_v0") {
            read_backlinks_array(&backlinks, &txn, target_uuid)
        } else {
            vec![]
        }
    }

    // === snapshot_folder_entries tests ===

    #[test]
    fn snapshot_folder_entries_matches_build_virtual_entries() {
        let folder1 =
            create_folder_doc(&[("/Notes.md", "uuid-notes"), ("/Ideas.md", "uuid-ideas")]);
        set_folder_name(&folder1, "Lens");
        let folder2 = create_folder_doc(&[("/Welcome.md", "uuid-welcome")]);
        set_folder_name(&folder2, "Edu");

        // Snapshot one-at-a-time
        let mut snapshot_entries = Vec::new();
        let (name1, entries1) = snapshot_folder_entries(&folder1, "folder1", 0);
        snapshot_entries.extend(entries1);
        let (name2, entries2) = snapshot_folder_entries(&folder2, "folder2", 1);
        snapshot_entries.extend(entries2);

        // Batch (existing function)
        let folder_refs: Vec<&Doc> = vec![&folder1, &folder2];
        let names = vec![name1.as_str(), name2.as_str()];
        let batch_entries = build_virtual_entries(&folder_refs, &names);

        // Same number of entries
        assert_eq!(snapshot_entries.len(), batch_entries.len());

        // Same content (sort by id for deterministic comparison)
        let mut snap_sorted: Vec<_> = snapshot_entries
            .iter()
            .map(|e| (&e.id, &e.virtual_path, e.folder_idx))
            .collect();
        snap_sorted.sort();
        let mut batch_sorted: Vec<_> = batch_entries
            .iter()
            .map(|e| (&e.id, &e.virtual_path, e.folder_idx))
            .collect();
        batch_sorted.sort();
        assert_eq!(snap_sorted, batch_sorted);
    }

    // === Unit+1 Tests (RED — these FAIL with stub index_content_into_folder) ===

    #[test]
    fn indexes_wikilink_into_backlinks() {
        // Setup: folder with two docs, content doc links to the other
        let folder_doc =
            create_folder_doc(&[("/Notes.md", "uuid-notes"), ("/Ideas.md", "uuid-ideas")]);
        let content_doc = create_content_doc("See [[Ideas]] for more");

        // Act: index the content doc
        let result = index_content_into_folder("uuid-notes", &content_doc, &folder_doc);
        assert!(result.is_ok());

        // Assert: Ideas' backlinks contain Notes
        let backlinks = read_backlinks(&folder_doc, "uuid-ideas");
        assert_eq!(backlinks, vec!["uuid-notes"]);
    }

    #[test]
    fn reindex_after_adding_link() {
        let folder_doc = create_folder_doc(&[
            ("/Notes.md", "uuid-notes"),
            ("/Ideas.md", "uuid-ideas"),
            ("/Other.md", "uuid-other"),
        ]);
        let content_doc = create_content_doc("See [[Ideas]]");

        // First index
        index_content_into_folder("uuid-notes", &content_doc, &folder_doc).unwrap();

        // Edit: add another link
        {
            let mut txn = content_doc.transact_mut();
            let text = txn.get_or_insert_text("contents");
            let len = text.get_string(&txn).len();
            text.insert(&mut txn, len as u32, " and [[Other]]");
        }

        // Re-index
        index_content_into_folder("uuid-notes", &content_doc, &folder_doc).unwrap();

        // Assert: both targets have Notes as backlink
        assert_eq!(
            read_backlinks(&folder_doc, "uuid-ideas"),
            vec!["uuid-notes"]
        );
        assert_eq!(
            read_backlinks(&folder_doc, "uuid-other"),
            vec!["uuid-notes"]
        );
    }

    #[test]
    fn reindex_after_removing_link_cleans_stale() {
        let folder_doc = create_folder_doc(&[
            ("/Notes.md", "uuid-notes"),
            ("/Ideas.md", "uuid-ideas"),
            ("/Other.md", "uuid-other"),
        ]);
        let content_doc = create_content_doc("[[Ideas]] and [[Other]]");

        // First index: both targets have backlinks
        index_content_into_folder("uuid-notes", &content_doc, &folder_doc).unwrap();
        assert_eq!(
            read_backlinks(&folder_doc, "uuid-ideas"),
            vec!["uuid-notes"]
        );
        assert_eq!(
            read_backlinks(&folder_doc, "uuid-other"),
            vec!["uuid-notes"]
        );

        // Edit: remove the Other link
        {
            let mut txn = content_doc.transact_mut();
            let text = txn.get_or_insert_text("contents");
            // Replace entire content
            let len = text.get_string(&txn).len();
            text.remove_range(&mut txn, 0, len as u32);
            text.insert(&mut txn, 0, "[[Ideas]] only now");
        }

        // Re-index
        index_content_into_folder("uuid-notes", &content_doc, &folder_doc).unwrap();

        // Assert: Ideas still has backlink, Other's backlink is gone
        assert_eq!(
            read_backlinks(&folder_doc, "uuid-ideas"),
            vec!["uuid-notes"]
        );
        assert!(read_backlinks(&folder_doc, "uuid-other").is_empty());
    }

    #[test]
    fn multiple_sources_to_same_target() {
        let folder_doc = create_folder_doc(&[
            ("/Notes.md", "uuid-notes"),
            ("/Projects.md", "uuid-projects"),
            ("/Ideas.md", "uuid-ideas"),
        ]);
        let notes_doc = create_content_doc("See [[Ideas]]");
        let projects_doc = create_content_doc("Related: [[Ideas]]");

        // Index both source docs
        index_content_into_folder("uuid-notes", &notes_doc, &folder_doc).unwrap();
        index_content_into_folder("uuid-projects", &projects_doc, &folder_doc).unwrap();

        // Assert: Ideas has both as backlinks
        let mut backlinks = read_backlinks(&folder_doc, "uuid-ideas");
        backlinks.sort();
        assert_eq!(backlinks, vec!["uuid-notes", "uuid-projects"]);
    }

    #[test]
    fn unresolvable_link_skipped() {
        let folder_doc = create_folder_doc(&[("/Notes.md", "uuid-notes")]);
        let content_doc = create_content_doc("See [[NoSuchDoc]]");

        // Should not crash
        let result = index_content_into_folder("uuid-notes", &content_doc, &folder_doc);
        assert!(result.is_ok());

        // Assert: no backlinks created for non-existent target
        let txn = folder_doc.transact();
        let backlinks = txn.get_map("backlinks_v0");
        // backlinks_v0 should either not exist or be empty
        assert!(backlinks.is_none() || backlinks.unwrap().len(&txn) == 0);
    }

    #[test]
    fn ignores_links_in_code_blocks() {
        let folder_doc = create_folder_doc(&[
            ("/Notes.md", "uuid-notes"),
            ("/Fake.md", "uuid-fake"),
            ("/Real.md", "uuid-real"),
        ]);
        let content_doc = create_content_doc("```\n[[Fake]]\n```\n[[Real]]");

        index_content_into_folder("uuid-notes", &content_doc, &folder_doc).unwrap();

        // Assert: Real has backlink, Fake does not
        assert_eq!(read_backlinks(&folder_doc, "uuid-real"), vec!["uuid-notes"]);
        assert!(read_backlinks(&folder_doc, "uuid-fake").is_empty());
    }

    #[test]
    fn no_links_no_backlinks() {
        let folder_doc =
            create_folder_doc(&[("/Notes.md", "uuid-notes"), ("/Other.md", "uuid-other")]);
        let content_doc = create_content_doc("Just plain text, no links");

        let result = index_content_into_folder("uuid-notes", &content_doc, &folder_doc);
        assert!(result.is_ok());

        // Assert: no backlinks_v0 entries
        assert!(read_backlinks(&folder_doc, "uuid-other").is_empty());
    }

    // === Subdirectory wikilink resolution tests ===

    #[test]
    fn resolves_wikilink_to_sibling_in_subdirectory() {
        // Source is in /Notes/, so [[Ideas]] resolves relatively to /Notes/Ideas.md
        let folder_doc = create_folder_doc(&[
            ("/Notes/Source.md", "uuid-source"),
            ("/Notes/Ideas.md", "uuid-ideas"),
            ("/Projects/Todo.md", "uuid-todo"),
        ]);
        let content_doc = create_content_doc("See [[Ideas]] for details.");

        index_content_into_folder("uuid-source", &content_doc, &folder_doc).unwrap();

        let backlinks = read_backlinks(&folder_doc, "uuid-ideas");
        assert_eq!(backlinks, vec!["uuid-source"]);
    }

    #[test]
    fn resolves_wikilink_case_insensitive_in_subdirectory() {
        // Source is in /Notes/, so [[Ideas]] resolves relatively to /Notes/ideas.md (case-insensitive)
        let folder_doc = create_folder_doc(&[
            ("/Notes/Source.md", "uuid-source"),
            ("/Notes/ideas.md", "uuid-ideas"),
        ]);
        let content_doc = create_content_doc("See [[Ideas]] for details.");
        index_content_into_folder("uuid-source", &content_doc, &folder_doc).unwrap();
        assert_eq!(
            read_backlinks(&folder_doc, "uuid-ideas"),
            vec!["uuid-source"]
        );
    }

    #[test]
    fn absolute_match_when_source_not_in_filemeta() {
        // Source not in filemeta → no relative resolution, no source path.
        // [[Ideas]] absolute → /Ideas.md → doesn't match /Lens/Ideas.md in virtual tree → no match.
        let folder_doc = create_folder_doc(&[
            ("/Ideas.md", "uuid-root"),
            ("/Notes/Ideas.md", "uuid-nested"),
        ]);
        let content_doc = create_content_doc("See [[Ideas]].");
        index_content_into_folder("uuid-source", &content_doc, &folder_doc).unwrap();
        assert!(read_backlinks(&folder_doc, "uuid-root").is_empty());
        assert!(read_backlinks(&folder_doc, "uuid-nested").is_empty());
    }

    #[test]
    fn resolves_explicit_path_wikilink() {
        // Source at root, [[Notes/Ideas]] resolves via relative to /Lens/Notes/Ideas.md
        let folder_doc = create_folder_doc(&[
            ("/Source.md", "uuid-source"),
            ("/Notes/Ideas.md", "uuid-ideas"),
        ]);
        let content_doc = create_content_doc("See [[Notes/Ideas]].");
        index_content_into_folder("uuid-source", &content_doc, &folder_doc).unwrap();
        assert_eq!(
            read_backlinks(&folder_doc, "uuid-ideas"),
            vec!["uuid-source"]
        );
    }

    // === Cross-folder backlink tests ===

    #[test]
    fn cross_folder_link_creates_backlink_in_target_folder() {
        let folder_a = create_folder_doc(&[("/Welcome.md", "uuid-welcome")]);
        set_folder_name(&folder_a, "Lens");
        let folder_b = create_folder_doc(&[("/Syllabus.md", "uuid-syllabus")]);
        set_folder_name(&folder_b, "Lens Edu");
        // Cross-folder link using absolute path with folder name
        let content_doc = create_content_doc("See [[Lens Edu/Syllabus]] for the course plan.");

        index_content_into_folders("uuid-welcome", &content_doc, &[&folder_a, &folder_b]).unwrap();

        let backlinks_b = read_backlinks(&folder_b, "uuid-syllabus");
        assert_eq!(backlinks_b, vec!["uuid-welcome"]);
        let backlinks_a = read_backlinks(&folder_a, "uuid-syllabus");
        assert!(backlinks_a.is_empty());
    }

    #[test]
    fn cross_folder_link_removal_cleans_target_folder() {
        let folder_a = create_folder_doc(&[("/Welcome.md", "uuid-welcome")]);
        set_folder_name(&folder_a, "Lens");
        let folder_b = create_folder_doc(&[("/Syllabus.md", "uuid-syllabus")]);
        set_folder_name(&folder_b, "Lens Edu");

        let content_v1 = create_content_doc("See [[Lens Edu/Syllabus]].");
        index_content_into_folders("uuid-welcome", &content_v1, &[&folder_a, &folder_b]).unwrap();
        assert_eq!(
            read_backlinks(&folder_b, "uuid-syllabus"),
            vec!["uuid-welcome"]
        );

        let content_v2 = create_content_doc("No links here.");
        index_content_into_folders("uuid-welcome", &content_v2, &[&folder_a, &folder_b]).unwrap();
        assert!(read_backlinks(&folder_b, "uuid-syllabus").is_empty());
    }

    #[test]
    fn within_folder_link_still_works_with_multi_folder() {
        // Same-folder links should still work when multiple folders are passed
        let folder_a =
            create_folder_doc(&[("/Notes.md", "uuid-notes"), ("/Ideas.md", "uuid-ideas")]);
        set_folder_name(&folder_a, "Lens");
        let folder_b = create_folder_doc(&[("/Syllabus.md", "uuid-syllabus")]);
        set_folder_name(&folder_b, "Lens Edu");
        let content_doc = create_content_doc("See [[Ideas]].");

        index_content_into_folders("uuid-notes", &content_doc, &[&folder_a, &folder_b]).unwrap();

        assert_eq!(read_backlinks(&folder_a, "uuid-ideas"), vec!["uuid-notes"]);
        assert!(read_backlinks(&folder_b, "uuid-ideas").is_empty());
    }

    #[test]
    fn link_to_docs_in_multiple_folders() {
        let folder_a = create_folder_doc(&[
            ("/Welcome.md", "uuid-welcome"),
            ("/Resources.md", "uuid-resources"),
        ]);
        set_folder_name(&folder_a, "Lens");
        let folder_b = create_folder_doc(&[("/Syllabus.md", "uuid-syllabus")]);
        set_folder_name(&folder_b, "Lens Edu");
        let content_doc = create_content_doc("See [[Lens Edu/Syllabus]] and [[Resources]].");

        index_content_into_folders("uuid-welcome", &content_doc, &[&folder_a, &folder_b]).unwrap();

        assert_eq!(
            read_backlinks(&folder_b, "uuid-syllabus"),
            vec!["uuid-welcome"]
        );
        assert_eq!(
            read_backlinks(&folder_a, "uuid-resources"),
            vec!["uuid-welcome"]
        );
    }

    #[test]
    fn stale_backlink_cleaned_after_file_moves_between_folders() {
        // Setup: folder A has Welcome, folder B has Resources
        let folder_a = create_folder_doc(&[("/Welcome.md", "uuid-welcome")]);
        set_folder_name(&folder_a, "Lens");
        let folder_b = create_folder_doc(&[("/Resources.md", "uuid-resources")]);
        set_folder_name(&folder_b, "Lens Edu");

        // V1: Welcome links to Resources in folder B
        let content_v1 = create_content_doc("See [[Lens Edu/Resources]].");
        index_content_into_folders("uuid-welcome", &content_v1, &[&folder_a, &folder_b]).unwrap();
        assert_eq!(
            read_backlinks(&folder_b, "uuid-resources"),
            vec!["uuid-welcome"],
        );

        // Simulate file move via CRDT sync (Obsidian user moves file between vaults).
        // This bypasses move_document (which transfers backlinks itself) — the relay
        // sees raw filemeta_v0 changes and must clean up stale backlinks during reindex.
        {
            let mut txn = folder_a.transact_mut();
            let filemeta = txn.get_or_insert_map("filemeta_v0");
            let mut map = HashMap::new();
            map.insert("id".to_string(), Any::String("uuid-resources".into()));
            map.insert("type".to_string(), Any::String("markdown".into()));
            map.insert("version".to_string(), Any::Number(0.0));
            filemeta.insert(&mut txn, "/Resources.md", Any::Map(map.into()));
        }
        {
            let mut txn = folder_b.transact_mut();
            let filemeta = txn.get_or_insert_map("filemeta_v0");
            filemeta.remove(&mut txn, "/Resources.md");
        }

        // V2: Re-index Welcome — link now resolves to folder A
        let content_v2 = create_content_doc("See [[Resources]].");
        index_content_into_folders("uuid-welcome", &content_v2, &[&folder_a, &folder_b]).unwrap();

        // Backlink should now be in folder A
        assert_eq!(
            read_backlinks(&folder_a, "uuid-resources"),
            vec!["uuid-welcome"],
        );
        // Stale backlink in old folder B should be GONE
        assert!(
            read_backlinks(&folder_b, "uuid-resources").is_empty(),
            "stale backlink in old folder should be cleaned after file move"
        );
    }

    // === update_wikilinks_in_doc tests ===

    /// Helper: read Y.Text("contents") from a doc as a String.
    fn read_contents(doc: &Doc) -> String {
        let txn = doc.transact();
        txn.get_text("contents").unwrap().get_string(&txn)
    }

    #[test]
    fn replaces_simple_wikilink_in_ydoc() {
        let doc = create_content_doc("See [[Foo]] here");
        let count = update_wikilinks_in_doc(&doc, "Foo", "Bar").unwrap();
        assert_eq!(count, 1);
        assert_eq!(read_contents(&doc), "See [[Bar]] here");
    }

    #[test]
    fn replaces_wikilink_with_anchor_in_ydoc() {
        let doc = create_content_doc("[[Foo#Section]]");
        let count = update_wikilinks_in_doc(&doc, "Foo", "Bar").unwrap();
        assert_eq!(count, 1);
        assert_eq!(read_contents(&doc), "[[Bar#Section]]");
    }

    #[test]
    fn replaces_wikilink_with_alias_in_ydoc() {
        let doc = create_content_doc("[[Foo|Display]]");
        let count = update_wikilinks_in_doc(&doc, "Foo", "Bar").unwrap();
        assert_eq!(count, 1);
        assert_eq!(read_contents(&doc), "[[Bar|Display]]");
    }

    #[test]
    fn replaces_multiple_wikilinks_in_ydoc() {
        let doc = create_content_doc("[[Foo]] and [[Foo#Sec]]");
        let count = update_wikilinks_in_doc(&doc, "Foo", "Bar").unwrap();
        assert_eq!(count, 2);
        assert_eq!(read_contents(&doc), "[[Bar]] and [[Bar#Sec]]");
    }

    #[test]
    fn returns_zero_for_no_matches() {
        let doc = create_content_doc("[[Other]]");
        let count = update_wikilinks_in_doc(&doc, "Foo", "Bar").unwrap();
        assert_eq!(count, 0);
        assert_eq!(read_contents(&doc), "[[Other]]");
    }

    #[test]
    fn skips_code_blocks_in_ydoc() {
        let doc = create_content_doc("```\n[[Foo]]\n```\n[[Foo]]");
        let count = update_wikilinks_in_doc(&doc, "Foo", "Bar").unwrap();
        assert_eq!(count, 1);
        assert_eq!(read_contents(&doc), "```\n[[Foo]]\n```\n[[Bar]]");
    }

    #[test]
    fn handles_multibyte_chars_before_wikilink() {
        // U+00E9 (é) is 2 bytes in UTF-8 but 1 char in UTF-32
        let doc = create_content_doc("caf\u{00e9} [[Foo]] end");
        let count = update_wikilinks_in_doc(&doc, "Foo", "Bar").unwrap();
        assert_eq!(count, 1);
        assert_eq!(read_contents(&doc), "caf\u{00e9} [[Bar]] end");
    }

    // === detect_renames tests ===

    #[test]
    fn first_call_seeds_cache_returns_empty() {
        let (indexer, _rx) = LinkIndexer::new();
        let folder_doc = create_folder_doc(&[("/Foo.md", "uuid-1"), ("/Bar.md", "uuid-2")]);

        let renames = indexer.detect_renames("folder-1", &folder_doc);
        assert!(
            renames.is_empty(),
            "first call should seed cache and return empty"
        );
    }

    #[test]
    fn metadata_only_update_is_not_membership_change() {
        // The cascade fix: folder writes that don't add/remove/move files
        // (hash/mtime churn) must not re-queue every loaded content doc.
        let (indexer, _rx) = LinkIndexer::new();
        let folder_v1 = create_folder_doc(&[("/Foo.md", "uuid-1"), ("/Bar.md", "uuid-2")]);
        indexer.detect_changes("folder-1", &folder_v1);

        // Same membership, same paths — a fresh doc simulates a
        // metadata-only rewrite of filemeta_v0.
        let folder_v2 = create_folder_doc(&[("/Foo.md", "uuid-1"), ("/Bar.md", "uuid-2")]);
        let changes = indexer.detect_changes("folder-1", &folder_v2);
        assert!(changes.renames.is_empty());
        assert!(!changes.membership_changed);
    }

    #[test]
    fn added_file_is_membership_change() {
        let (indexer, _rx) = LinkIndexer::new();
        let folder_v1 = create_folder_doc(&[("/Foo.md", "uuid-1")]);
        indexer.detect_changes("folder-1", &folder_v1);

        let folder_v2 = create_folder_doc(&[("/Foo.md", "uuid-1"), ("/New.md", "uuid-2")]);
        let changes = indexer.detect_changes("folder-1", &folder_v2);
        assert!(changes.renames.is_empty());
        assert!(changes.membership_changed);
    }

    #[test]
    fn removed_file_is_membership_change() {
        let (indexer, _rx) = LinkIndexer::new();
        let folder_v1 = create_folder_doc(&[("/Foo.md", "uuid-1"), ("/Bar.md", "uuid-2")]);
        indexer.detect_changes("folder-1", &folder_v1);

        let folder_v2 = create_folder_doc(&[("/Foo.md", "uuid-1")]);
        let changes = indexer.detect_changes("folder-1", &folder_v2);
        assert!(changes.renames.is_empty());
        assert!(changes.membership_changed);
    }

    #[test]
    fn folder_move_same_basename_is_membership_change_not_rename() {
        let (indexer, _rx) = LinkIndexer::new();
        let folder_v1 = create_folder_doc(&[("/Notes/Foo.md", "uuid-1")]);
        indexer.detect_changes("folder-1", &folder_v1);

        let folder_v2 = create_folder_doc(&[("/Archive/Foo.md", "uuid-1")]);
        let changes = indexer.detect_changes("folder-1", &folder_v2);
        assert!(changes.renames.is_empty());
        assert!(
            changes.membership_changed,
            "path change must re-queue for link re-resolution"
        );
    }

    #[test]
    fn detects_basename_rename() {
        let (indexer, _rx) = LinkIndexer::new();

        // Seed cache with initial state
        let folder_v1 = create_folder_doc(&[("/Foo.md", "uuid-1")]);
        let renames = indexer.detect_renames("folder-1", &folder_v1);
        assert!(renames.is_empty(), "seed call should return empty");

        // Now rename: /Foo.md -> /Bar.md (same uuid)
        let folder_v2 = create_folder_doc(&[("/Bar.md", "uuid-1")]);
        let renames = indexer.detect_renames("folder-1", &folder_v2);
        assert_eq!(renames.len(), 1);
        assert_eq!(renames[0].uuid, "uuid-1");
        assert_eq!(renames[0].old_name, "Foo");
        assert_eq!(renames[0].new_name, "Bar");
    }

    #[test]
    fn ignores_folder_move_same_basename() {
        let (indexer, _rx) = LinkIndexer::new();

        // Seed: file in /Notes/Foo.md
        let folder_v1 = create_folder_doc(&[("/Notes/Foo.md", "uuid-1")]);
        indexer.detect_renames("folder-1", &folder_v1);

        // Move to /Archive/Foo.md — same basename "Foo"
        let folder_v2 = create_folder_doc(&[("/Archive/Foo.md", "uuid-1")]);
        let renames = indexer.detect_renames("folder-1", &folder_v2);
        assert!(
            renames.is_empty(),
            "folder move with same basename should not be a rename"
        );
    }

    #[test]
    fn detects_multiple_renames() {
        let (indexer, _rx) = LinkIndexer::new();

        // Seed
        let folder_v1 = create_folder_doc(&[("/Foo.md", "uuid-1"), ("/Bar.md", "uuid-2")]);
        indexer.detect_renames("folder-1", &folder_v1);

        // Rename both
        let folder_v2 = create_folder_doc(&[("/Baz.md", "uuid-1"), ("/Qux.md", "uuid-2")]);
        let mut renames = indexer.detect_renames("folder-1", &folder_v2);
        renames.sort_by(|a, b| a.uuid.cmp(&b.uuid));
        assert_eq!(renames.len(), 2);
        assert_eq!(renames[0].uuid, "uuid-1");
        assert_eq!(renames[0].old_name, "Foo");
        assert_eq!(renames[0].new_name, "Baz");
        assert_eq!(renames[1].uuid, "uuid-2");
        assert_eq!(renames[1].old_name, "Bar");
        assert_eq!(renames[1].new_name, "Qux");
    }

    #[test]
    fn ignores_new_files() {
        let (indexer, _rx) = LinkIndexer::new();

        // Seed with one file
        let folder_v1 = create_folder_doc(&[("/Foo.md", "uuid-1")]);
        indexer.detect_renames("folder-1", &folder_v1);

        // Add a new file (new UUID)
        let folder_v2 = create_folder_doc(&[("/Foo.md", "uuid-1"), ("/NewFile.md", "uuid-2")]);
        let renames = indexer.detect_renames("folder-1", &folder_v2);
        assert!(
            renames.is_empty(),
            "new files should not produce rename events"
        );
    }

    #[test]
    fn ignores_deleted_files() {
        let (indexer, _rx) = LinkIndexer::new();

        // Seed with two files
        let folder_v1 = create_folder_doc(&[("/Foo.md", "uuid-1"), ("/Bar.md", "uuid-2")]);
        indexer.detect_renames("folder-1", &folder_v1);

        // Remove uuid-2
        let folder_v2 = create_folder_doc(&[("/Foo.md", "uuid-1")]);
        let renames = indexer.detect_renames("folder-1", &folder_v2);
        assert!(
            renames.is_empty(),
            "deleted files should not produce rename events"
        );
    }

    // === Rename pipeline integration tests ===
    // These test the full pipeline: detect_renames + read backlinks + update_wikilinks_in_doc

    #[test]
    fn rename_updates_wikilinks_in_backlinkers() {
        // 1. Create folder with Foo.md (uuid-foo) and Notes.md (uuid-notes)
        let folder_doc = create_folder_doc(&[("/Foo.md", "uuid-foo"), ("/Notes.md", "uuid-notes")]);

        // 2. Create content doc for Notes with a link to Foo
        let notes_doc = create_content_doc("See [[Foo]] for details");

        // 3. Index Notes -> backlinks_v0[uuid-foo] = [uuid-notes]
        index_content_into_folder("uuid-notes", &notes_doc, &folder_doc).unwrap();
        assert_eq!(read_backlinks(&folder_doc, "uuid-foo"), vec!["uuid-notes"]);

        // 4. Seed the indexer's filemeta cache
        let (indexer, _rx) = LinkIndexer::new();
        let renames = indexer.detect_renames("folder-1", &folder_doc);
        assert!(renames.is_empty(), "seed call should return empty");

        // 5. Rename Foo -> Bar in filemeta (delete /Foo.md, add /Bar.md with same uuid)
        {
            let mut txn = folder_doc.transact_mut();
            let filemeta = txn.get_or_insert_map("filemeta_v0");
            filemeta.remove(&mut txn, "/Foo.md");
            let mut map = HashMap::new();
            map.insert("id".to_string(), Any::String("uuid-foo".into()));
            map.insert("type".to_string(), Any::String("markdown".into()));
            map.insert("version".to_string(), Any::Number(0.0));
            filemeta.insert(&mut txn, "/Bar.md", Any::Map(map.into()));
        }

        // 6. Detect renames
        let renames = indexer.detect_renames("folder-1", &folder_doc);
        assert_eq!(renames.len(), 1);
        assert_eq!(renames[0].uuid, "uuid-foo");
        assert_eq!(renames[0].old_name, "Foo");
        assert_eq!(renames[0].new_name, "Bar");

        // 7. For each rename, read backlinks and update wikilinks
        for rename in &renames {
            let txn = folder_doc.transact();
            let backlinks = txn.get_map("backlinks_v0").unwrap();
            let source_uuids = read_backlinks_array(&backlinks, &txn, &rename.uuid);
            drop(txn);

            // In a real scenario we'd look up the content doc by doc_id;
            // here we just match uuid-notes to notes_doc directly
            for source_uuid in &source_uuids {
                if source_uuid == "uuid-notes" {
                    update_wikilinks_in_doc(&notes_doc, &rename.old_name, &rename.new_name)
                        .unwrap();
                }
            }
        }

        // 8. Assert: Notes content now has [[Bar]] instead of [[Foo]]
        assert_eq!(read_contents(&notes_doc), "See [[Bar]] for details");
    }

    #[test]
    fn rename_preserves_anchors_and_aliases_in_backlinkers() {
        let folder_doc = create_folder_doc(&[("/Foo.md", "uuid-foo"), ("/Notes.md", "uuid-notes")]);

        // Notes has both anchor and alias links to Foo
        let notes_doc = create_content_doc("See [[Foo#Section]] and [[Foo|Display]]");
        index_content_into_folder("uuid-notes", &notes_doc, &folder_doc).unwrap();

        // Seed cache
        let (indexer, _rx) = LinkIndexer::new();
        indexer.detect_renames("folder-1", &folder_doc);

        // Rename Foo -> Bar
        {
            let mut txn = folder_doc.transact_mut();
            let filemeta = txn.get_or_insert_map("filemeta_v0");
            filemeta.remove(&mut txn, "/Foo.md");
            let mut map = HashMap::new();
            map.insert("id".to_string(), Any::String("uuid-foo".into()));
            map.insert("type".to_string(), Any::String("markdown".into()));
            map.insert("version".to_string(), Any::Number(0.0));
            filemeta.insert(&mut txn, "/Bar.md", Any::Map(map.into()));
        }

        let renames = indexer.detect_renames("folder-1", &folder_doc);
        assert_eq!(renames.len(), 1);

        for rename in &renames {
            let txn = folder_doc.transact();
            let backlinks = txn.get_map("backlinks_v0").unwrap();
            let source_uuids = read_backlinks_array(&backlinks, &txn, &rename.uuid);
            drop(txn);

            for source_uuid in &source_uuids {
                if source_uuid == "uuid-notes" {
                    update_wikilinks_in_doc(&notes_doc, &rename.old_name, &rename.new_name)
                        .unwrap();
                }
            }
        }

        // Assert anchors and aliases preserved
        assert_eq!(
            read_contents(&notes_doc),
            "See [[Bar#Section]] and [[Bar|Display]]"
        );
    }

    #[test]
    fn rename_with_no_backlinkers_is_noop() {
        let folder_doc = create_folder_doc(&[("/Foo.md", "uuid-foo"), ("/Notes.md", "uuid-notes")]);

        // Notes has NO link to Foo, so Foo has no backlinks
        let notes_doc = create_content_doc("Just some text");
        index_content_into_folder("uuid-notes", &notes_doc, &folder_doc).unwrap();
        assert!(read_backlinks(&folder_doc, "uuid-foo").is_empty());

        // Seed cache and rename Foo -> Bar
        let (indexer, _rx) = LinkIndexer::new();
        indexer.detect_renames("folder-1", &folder_doc);

        {
            let mut txn = folder_doc.transact_mut();
            let filemeta = txn.get_or_insert_map("filemeta_v0");
            filemeta.remove(&mut txn, "/Foo.md");
            let mut map = HashMap::new();
            map.insert("id".to_string(), Any::String("uuid-foo".into()));
            map.insert("type".to_string(), Any::String("markdown".into()));
            map.insert("version".to_string(), Any::Number(0.0));
            filemeta.insert(&mut txn, "/Bar.md", Any::Map(map.into()));
        }

        let renames = indexer.detect_renames("folder-1", &folder_doc);
        assert_eq!(renames.len(), 1);

        // Read backlinks for the renamed UUID — empty, so no content docs to update
        let txn = folder_doc.transact();
        let backlinks = txn.get_map("backlinks_v0");
        let source_uuids = if let Some(bl) = backlinks {
            read_backlinks_array(&bl, &txn, &renames[0].uuid)
        } else {
            vec![]
        };
        drop(txn);

        assert!(
            source_uuids.is_empty(),
            "no backlinkers means nothing to update"
        );
        // Notes content unchanged
        assert_eq!(read_contents(&notes_doc), "Just some text");
    }

    #[test]
    fn rename_leaves_unrelated_links_untouched() {
        let folder_doc = create_folder_doc(&[
            ("/Foo.md", "uuid-foo"),
            ("/Other.md", "uuid-other"),
            ("/Notes.md", "uuid-notes"),
        ]);

        // Notes links to both Foo and Other
        let notes_doc = create_content_doc("See [[Foo]] and [[Other]]");
        index_content_into_folder("uuid-notes", &notes_doc, &folder_doc).unwrap();
        assert_eq!(read_backlinks(&folder_doc, "uuid-foo"), vec!["uuid-notes"]);
        assert_eq!(
            read_backlinks(&folder_doc, "uuid-other"),
            vec!["uuid-notes"]
        );

        // Seed cache and rename only Foo -> Bar
        let (indexer, _rx) = LinkIndexer::new();
        indexer.detect_renames("folder-1", &folder_doc);

        {
            let mut txn = folder_doc.transact_mut();
            let filemeta = txn.get_or_insert_map("filemeta_v0");
            filemeta.remove(&mut txn, "/Foo.md");
            let mut map = HashMap::new();
            map.insert("id".to_string(), Any::String("uuid-foo".into()));
            map.insert("type".to_string(), Any::String("markdown".into()));
            map.insert("version".to_string(), Any::Number(0.0));
            filemeta.insert(&mut txn, "/Bar.md", Any::Map(map.into()));
        }

        let renames = indexer.detect_renames("folder-1", &folder_doc);
        assert_eq!(renames.len(), 1);

        for rename in &renames {
            let txn = folder_doc.transact();
            let backlinks = txn.get_map("backlinks_v0").unwrap();
            let source_uuids = read_backlinks_array(&backlinks, &txn, &rename.uuid);
            drop(txn);

            for source_uuid in &source_uuids {
                if source_uuid == "uuid-notes" {
                    update_wikilinks_in_doc(&notes_doc, &rename.old_name, &rename.new_name)
                        .unwrap();
                }
            }
        }

        // Assert: [[Foo]] became [[Bar]], but [[Other]] is untouched
        assert_eq!(read_contents(&notes_doc), "See [[Bar]] and [[Other]]");
    }

    // === resolve_relative unit tests ===

    #[test]
    fn resolve_relative_sibling() {
        // Source at /Notes/Source.md, link "Ideas" → /Notes/Ideas.md
        assert_eq!(
            resolve_relative("/Notes/Source.md", "Ideas"),
            "/Notes/Ideas.md"
        );
    }

    #[test]
    fn resolve_relative_parent() {
        // Source at /Notes/Source.md, link "../Welcome" → /Welcome.md
        assert_eq!(
            resolve_relative("/Notes/Source.md", "../Welcome"),
            "/Welcome.md"
        );
    }

    #[test]
    fn resolve_relative_cousin() {
        // Source at /Notes/Source.md, link "../Projects/Todo" → /Projects/Todo.md
        assert_eq!(
            resolve_relative("/Notes/Source.md", "../Projects/Todo"),
            "/Projects/Todo.md"
        );
    }

    #[test]
    fn resolve_relative_root_clamping() {
        // Source at /Source.md, link "../../Deep" → can't go above root → /Deep.md
        assert_eq!(resolve_relative("/Source.md", "../../Deep"), "/Deep.md");
    }

    #[test]
    fn resolve_relative_dot_segment() {
        // Source at /Notes/Source.md, link "./Ideas" → /Notes/Ideas.md
        assert_eq!(
            resolve_relative("/Notes/Source.md", "./Ideas"),
            "/Notes/Ideas.md"
        );
    }

    #[test]
    fn resolve_relative_root_level_file() {
        // Source at /Source.md, link "Ideas" → /Ideas.md
        assert_eq!(resolve_relative("/Source.md", "Ideas"), "/Ideas.md");
    }

    #[test]
    fn resolve_relative_deep_nesting() {
        // Source at /A/B/C/Source.md, link "../../X/Y" → /A/X/Y.md
        assert_eq!(
            resolve_relative("/A/B/C/Source.md", "../../X/Y"),
            "/A/X/Y.md"
        );
    }

    // === New link resolution behavior tests ===

    #[test]
    fn resolves_relative_sibling_link() {
        // Source at /Notes/Source.md, link [[Ideas]], target /Notes/Ideas.md → backlink
        let folder_doc = create_folder_doc(&[
            ("/Notes/Source.md", "uuid-source"),
            ("/Notes/Ideas.md", "uuid-ideas"),
        ]);
        let content_doc = create_content_doc("See [[Ideas]].");
        index_content_into_folder("uuid-source", &content_doc, &folder_doc).unwrap();
        assert_eq!(
            read_backlinks(&folder_doc, "uuid-ideas"),
            vec!["uuid-source"]
        );
    }

    #[test]
    fn resolves_relative_parent_link() {
        // Source at /Notes/Source.md, link [[../Welcome]], target /Welcome.md → backlink
        let folder_doc = create_folder_doc(&[
            ("/Notes/Source.md", "uuid-source"),
            ("/Welcome.md", "uuid-welcome"),
        ]);
        let content_doc = create_content_doc("See [[../Welcome]].");
        index_content_into_folder("uuid-source", &content_doc, &folder_doc).unwrap();
        assert_eq!(
            read_backlinks(&folder_doc, "uuid-welcome"),
            vec!["uuid-source"]
        );
    }

    #[test]
    fn relative_match_beats_absolute() {
        // Source at /Notes/Source.md, [[Ideas]]
        // Both /Ideas.md and /Notes/Ideas.md exist
        // → relative match /Notes/Ideas.md should win
        let folder_doc = create_folder_doc(&[
            ("/Notes/Source.md", "uuid-source"),
            ("/Ideas.md", "uuid-root"),
            ("/Notes/Ideas.md", "uuid-nested"),
        ]);
        let content_doc = create_content_doc("See [[Ideas]].");
        index_content_into_folder("uuid-source", &content_doc, &folder_doc).unwrap();
        assert_eq!(
            read_backlinks(&folder_doc, "uuid-nested"),
            vec!["uuid-source"]
        );
        assert!(read_backlinks(&folder_doc, "uuid-root").is_empty());
    }

    #[test]
    fn bare_name_no_basename_matching() {
        // Source not in filemeta, link [[Ideas]], only /Notes/Ideas.md exists
        // → absolute "/Ideas.md" doesn't match /Notes/Ideas.md, no basename fallback
        let folder_doc = create_folder_doc(&[("/Notes/Ideas.md", "uuid-ideas")]);
        let content_doc = create_content_doc("See [[Ideas]].");
        index_content_into_folder("uuid-source", &content_doc, &folder_doc).unwrap();
        assert!(read_backlinks(&folder_doc, "uuid-ideas").is_empty());
    }

    #[test]
    fn type_filter_skips_folders() {
        // A folder-type entry with matching path should not resolve
        let doc = Doc::new();
        {
            let mut txn = doc.transact_mut();
            let filemeta = txn.get_or_insert_map("filemeta_v0");
            // Add a "folder" type entry at /Ideas.md
            let mut map = HashMap::new();
            map.insert("id".to_string(), Any::String("uuid-folder".into()));
            map.insert("type".to_string(), Any::String("folder".into()));
            map.insert("version".to_string(), Any::Number(0.0));
            filemeta.insert(&mut txn, "/Ideas.md", Any::Map(map.into()));
        }
        let content_doc = create_content_doc("See [[Ideas]].");
        index_content_into_folder("uuid-source", &content_doc, &doc).unwrap();
        assert!(read_backlinks(&doc, "uuid-folder").is_empty());
    }

    #[test]
    fn resolves_link_with_spaces_in_path() {
        let folder_doc = create_folder_doc(&[
            ("/Source.md", "uuid-source"),
            ("/Course YAML examples.md", "uuid-yaml"),
        ]);
        let content_doc = create_content_doc("See [[Course YAML examples]].");
        index_content_into_folder("uuid-source", &content_doc, &folder_doc).unwrap();
        assert_eq!(
            read_backlinks(&folder_doc, "uuid-yaml"),
            vec!["uuid-source"]
        );
    }

    #[test]
    fn cross_folder_uses_absolute_only() {
        // Source in folder_a, target in folder_b.
        // [[Lens Edu/Ideas]] should resolve via absolute path in virtual tree.
        let folder_a = create_folder_doc(&[("/Notes/Source.md", "uuid-source")]);
        set_folder_name(&folder_a, "Lens");
        let folder_b = create_folder_doc(&[
            ("/Notes/Ideas.md", "uuid-nested"),
            ("/Ideas.md", "uuid-root"),
        ]);
        set_folder_name(&folder_b, "Lens Edu");
        let content_doc = create_content_doc("See [[Lens Edu/Ideas]].");
        index_content_into_folders("uuid-source", &content_doc, &[&folder_a, &folder_b]).unwrap();
        // Absolute /Lens Edu/Ideas.md matches /Ideas.md in folder_b
        assert_eq!(read_backlinks(&folder_b, "uuid-root"), vec!["uuid-source"]);
        assert!(read_backlinks(&folder_b, "uuid-nested").is_empty());
    }

    // === Cross-folder relative link with UI-visible folder name ===
    //
    // The folder name is stored in the Y.Doc's folder_config map and read by
    // read_folder_name(). This ensures virtual tree paths match what users see.
    #[test]
    fn cross_folder_relative_link_with_visible_folder_name() {
        let folder_a = create_folder_doc(&[("/Welcome.md", "uuid-welcome")]);
        let folder_b = create_folder_doc(&[("/Resources/Links.md", "uuid-links")]);

        // Set the folder names the user sees in the UI/sidebar.
        set_folder_name(&folder_a, "Relay Folder 1");
        set_folder_name(&folder_b, "Relay Folder 2");
        let content_doc =
            create_content_doc("Check [[../Relay Folder 2/Resources/Links]] for resources.");

        index_content_into_folders("uuid-welcome", &content_doc, &[&folder_a, &folder_b]).unwrap();

        // This SHOULD create a backlink in folder_b for Links.md
        assert_eq!(
            read_backlinks(&folder_b, "uuid-links"),
            vec!["uuid-welcome"],
            "cross-folder relative link using visible folder name should resolve"
        );
    }

    #[test]
    fn relative_link_with_md_extension_creates_backlink_without_rewriting_source() {
        let folder = create_folder_doc(&[
            ("/modules/source.md", "uuid-source"),
            ("/prompts/target.md", "uuid-target"),
        ]);
        set_folder_name(&folder, "Lens Edu");
        let markdown = "Reflect on [[../prompts/target.md]] next.";
        let content = create_content_doc(markdown);

        index_content_into_folders("uuid-source", &content, &[&folder]).unwrap();

        assert_eq!(read_backlinks(&folder, "uuid-target"), vec!["uuid-source"]);
        assert_eq!(read_contents(&content), markdown);
    }

    // === HTML pages as link targets (widgets are widgets/<name>.html) ===

    /// Folder doc whose .html entries have type "file", as the editor and MCP
    /// `create` store them.
    fn create_folder_doc_with_html(entries: &[(&str, &str)]) -> Doc {
        let doc = Doc::new();
        {
            let mut txn = doc.transact_mut();
            let filemeta = txn.get_or_insert_map("filemeta_v0");
            for (path, uuid) in entries {
                let entry_type = if path.ends_with(".md") {
                    "markdown"
                } else {
                    "file"
                };
                let mut map = HashMap::new();
                map.insert("id".to_string(), Any::String((*uuid).into()));
                map.insert("type".to_string(), Any::String(entry_type.into()));
                map.insert("version".to_string(), Any::Number(0.0));
                filemeta.insert(&mut txn, *path, Any::Map(map.into()));
            }
        }
        doc
    }

    fn html_entries() -> Vec<VirtualEntry> {
        let entry = |path: &str, id: &str| VirtualEntry {
            virtual_path: path.into(),
            entry_type: if path.ends_with(".md") {
                "markdown"
            } else {
                "file"
            }
            .into(),
            id: id.into(),
            folder_idx: 0,
        };
        vec![
            entry("/Lens Edu/lenses/Intro.md", "intro"),
            entry("/Lens Edu/widgets/rings.html", "rings"),
            entry("/Lens Edu/widgets/twin.md", "twin-md"),
            entry("/Lens Edu/widgets/twin.html", "twin-html"),
            entry("/Lens Edu/sub/a.md", "rel-md"),
            entry("/a.html", "abs-html"),
            entry("/Lens Edu/sub/b.html", "rel-html"),
            entry("/b.md", "abs-md"),
            entry("/Lens Edu/data.json", "json"),
        ]
    }

    #[test]
    fn extensionless_link_resolves_to_html_page_after_md() {
        let entries = html_entries();
        let intro = Some("/Lens Edu/lenses/Intro.md");
        let id = |link: &str, from: Option<&str>| {
            resolve_in_virtual_tree(link, from, &entries).map(|e| e.id.clone())
        };
        assert_eq!(id("../widgets/rings", intro).as_deref(), Some("rings"));
        assert_eq!(id("../widgets/RINGS", intro).as_deref(), Some("rings"));
        assert_eq!(id("../widgets/twin", intro).as_deref(), Some("twin-md"));
        assert_eq!(id("../widgets/twin.md", intro).as_deref(), Some("twin-md"));
        assert_eq!(id("../widgets/rings.md", intro), None);
        assert_eq!(
            id("../widgets/twin.html", intro).as_deref(),
            Some("twin-html")
        );
        assert_eq!(
            id("Lens Edu/widgets/rings.html", None).as_deref(),
            Some("rings")
        );
        // Each step tries .md, then .html, before the next step
        let sub = Some("/Lens Edu/sub/x.md");
        assert_eq!(id("a", sub).as_deref(), Some("rel-md"));
        assert_eq!(id("b", sub).as_deref(), Some("rel-html"));
        // Other non-Markdown files are still not link targets
        assert_eq!(id("../data", intro), None);
        assert_eq!(id("../data.json", intro), None);
    }

    #[test]
    fn image_embed_resolves_where_the_course_site_finds_it() {
        let entry = |path: &str, entry_type: &str| VirtualEntry {
            virtual_path: path.into(),
            entry_type: entry_type.into(),
            id: path.into(),
            folder_idx: 0,
        };
        let entries = vec![
            entry("/Lens Edu/attachments/Pic.png", "image"),
            entry("/Lens Edu/diagrams/d.svg", "image"),
            entry("/Lens Edu/lenses/x.png", "image"),
            entry("/Lens Edu/lenses/Pic.md", "markdown"),
            entry("/Other/attachments/o.png", "image"),
        ];
        let index = VirtualTreeIndex::new(&entries);
        let intro = Some("/Lens Edu/lenses/Intro.md");
        for (link, found) in [
            ("pic.png", Some("/Lens Edu/attachments/Pic.png")),
            (
                "../attachments/Pic.png",
                Some("/Lens Edu/attachments/Pic.png"),
            ),
            (
                "./attachments/Pic.png",
                Some("/Lens Edu/attachments/Pic.png"),
            ),
            ("/diagrams/d.svg", Some("/Lens Edu/diagrams/d.svg")),
            // The site reads a bare name in attachments/, never beside the page
            ("x.png", None),
            // nor in another shared folder
            ("o.png", None),
            ("Pic", Some("/Lens Edu/lenses/Pic.md")),
        ] {
            assert_eq!(
                resolve_in_virtual_tree(link, intro, &entries).map(|e| e.id.as_str()),
                found,
                "{link}"
            );
            assert_eq!(
                index.resolve(link, intro).map(|e| e.id.as_str()),
                found,
                "{link}"
            );
        }
    }

    #[test]
    fn virtual_tree_index_resolves_like_resolve_in_virtual_tree() {
        let mut entries = html_entries();
        // Two entries with one lower-case path: the first wins in both.
        entries.push(VirtualEntry {
            virtual_path: "/Lens Edu/sub/A.md".into(),
            entry_type: "markdown".into(),
            id: "rel-md-upper".into(),
            folder_idx: 0,
        });
        let index = VirtualTreeIndex::new(&entries);
        let froms = [
            None,
            Some("/Lens Edu/lenses/Intro.md"),
            Some("/Lens Edu/sub/x.md"),
        ];
        let links = [
            "../widgets/rings",
            "../widgets/RINGS",
            "../widgets/twin",
            "../widgets/twin.md",
            "../widgets/rings.md",
            "../widgets/twin.html",
            "Lens Edu/widgets/rings.html",
            "a",
            "A",
            "b",
            "../data",
            "../data.json",
            "missing",
            "../sub/a",
            "/b",
        ];
        for from in froms {
            for link in links {
                assert_eq!(
                    index.resolve(link, from).map(|e| e.id.as_str()),
                    resolve_in_virtual_tree(link, from, &entries).map(|e| e.id.as_str()),
                    "link {link:?} from {from:?}"
                );
            }
        }
    }

    #[test]
    fn resolve_relative_keeps_an_html_extension() {
        assert_eq!(
            resolve_relative("/Lens Edu/lenses/Intro.md", "../widgets/rings.html"),
            "/Lens Edu/widgets/rings.html"
        );
        assert_eq!(
            resolve_relative("/Lens Edu/lenses/Intro.md", "../widgets/rings"),
            "/Lens Edu/widgets/rings.md"
        );
    }

    #[test]
    fn relative_wikilink_to_html_page_leaves_out_the_extension() {
        assert_eq!(
            compute_relative_wikilink("/Lens Edu/lenses/Intro.md", "/Lens Edu/widgets/rings.html"),
            "../widgets/rings"
        );
    }

    #[test]
    fn link_to_html_widget_creates_backlink() {
        let folder = create_folder_doc_with_html(&[
            ("/lenses/Intro.md", "uuid-intro"),
            ("/widgets/rings.html", "uuid-rings"),
        ]);
        set_folder_name(&folder, "Lens Edu");
        let content =
            create_content_doc("#### Widget\nsource:: [[../widgets/rings]]\n![[../widgets/rings]]");

        index_content_into_folders("uuid-intro", &content, &[&folder]).unwrap();

        assert_eq!(read_backlinks(&folder, "uuid-rings"), vec!["uuid-intro"]);
    }

    #[test]
    fn converting_a_widget_from_md_to_html_is_not_a_rename() {
        let (indexer, _rx) = LinkIndexer::new();
        indexer.detect_changes(
            "folder-1",
            &create_folder_doc_with_html(&[("/widgets/x.md", "uuid-1")]),
        );

        let changes = indexer.detect_changes(
            "folder-1",
            &create_folder_doc_with_html(&[("/widgets/x.html", "uuid-1")]),
        );
        assert!(
            changes.renames.is_empty(),
            "[[../widgets/x]] already finds x.html; a rename would rewrite it to [[../widgets/x.html]]"
        );
        assert!(
            changes.membership_changed,
            "links must be re-resolved to the .html file"
        );
    }

    #[test]
    fn renaming_an_html_page_renames_extensionless_links() {
        let (indexer, _rx) = LinkIndexer::new();
        indexer.detect_changes(
            "folder-1",
            &create_folder_doc_with_html(&[("/widgets/x.html", "uuid-1")]),
        );

        let renames = indexer.detect_renames(
            "folder-1",
            &create_folder_doc_with_html(&[("/widgets/y.html", "uuid-1")]),
        );
        assert_eq!(renames.len(), 1);
        assert_eq!(renames[0].old_name, "x");
        assert_eq!(renames[0].new_name, "y");

        let entries = vec![
            VirtualEntry {
                virtual_path: "/Lens Edu/lenses/Intro.md".into(),
                entry_type: "markdown".into(),
                id: "uuid-intro".into(),
                folder_idx: 0,
            },
            VirtualEntry {
                virtual_path: "/Lens Edu/widgets/x.html".into(),
                entry_type: "file".into(),
                id: "uuid-1".into(),
                folder_idx: 0,
            },
        ];
        let content = create_content_doc("source:: [[../widgets/x]]");
        let count = update_wikilinks_in_doc_resolved(
            &content,
            "x",
            "y",
            Some("/Lens Edu/lenses/Intro.md"),
            &entries,
            "/Lens Edu/widgets/x.html",
        )
        .unwrap();
        assert_eq!(count, 1);
        assert_eq!(read_contents(&content), "source:: [[../widgets/y]]");
    }

    mod virtual_tree_tests {
        use super::super::*;

        fn spec_entries() -> Vec<VirtualEntry> {
            vec![
                VirtualEntry {
                    virtual_path: "/Relay Folder 1/Welcome.md".into(),
                    entry_type: "markdown".into(),
                    id: "W".into(),
                    folder_idx: 0,
                },
                VirtualEntry {
                    virtual_path: "/Relay Folder 1/Getting Started.md".into(),
                    entry_type: "markdown".into(),
                    id: "GS".into(),
                    folder_idx: 0,
                },
                VirtualEntry {
                    virtual_path: "/Relay Folder 1/Notes".into(),
                    entry_type: "folder".into(),
                    id: "f-notes".into(),
                    folder_idx: 0,
                },
                VirtualEntry {
                    virtual_path: "/Relay Folder 1/Notes/Ideas.md".into(),
                    entry_type: "markdown".into(),
                    id: "I".into(),
                    folder_idx: 0,
                },
                VirtualEntry {
                    virtual_path: "/Relay Folder 1/Projects".into(),
                    entry_type: "folder".into(),
                    id: "f-proj".into(),
                    folder_idx: 0,
                },
                VirtualEntry {
                    virtual_path: "/Relay Folder 1/Projects/Roadmap.md".into(),
                    entry_type: "markdown".into(),
                    id: "R".into(),
                    folder_idx: 0,
                },
                VirtualEntry {
                    virtual_path: "/Relay Folder 2/Course Notes.md".into(),
                    entry_type: "markdown".into(),
                    id: "CN".into(),
                    folder_idx: 1,
                },
                VirtualEntry {
                    virtual_path: "/Relay Folder 2/Syllabus.md".into(),
                    entry_type: "markdown".into(),
                    id: "S".into(),
                    folder_idx: 1,
                },
                VirtualEntry {
                    virtual_path: "/Relay Folder 2/Resources".into(),
                    entry_type: "folder".into(),
                    id: "f-res".into(),
                    folder_idx: 1,
                },
                VirtualEntry {
                    virtual_path: "/Relay Folder 2/Resources/Links.md".into(),
                    entry_type: "markdown".into(),
                    id: "L".into(),
                    folder_idx: 1,
                },
            ]
        }

        // === From [W] — /Relay Folder 1/Welcome.md ===
        const W: &str = "/Relay Folder 1/Welcome.md";

        #[test]
        fn w_getting_started() {
            let e = spec_entries();
            assert_eq!(
                resolve_in_virtual_tree("Getting Started", Some(W), &e).map(|e| e.id.as_str()),
                Some("GS")
            );
        }
        #[test]
        fn w_notes_ideas() {
            let e = spec_entries();
            assert_eq!(
                resolve_in_virtual_tree("Notes/Ideas", Some(W), &e).map(|e| e.id.as_str()),
                Some("I")
            );
        }
        #[test]
        fn w_ideas_no_match() {
            let e = spec_entries();
            assert!(resolve_in_virtual_tree("Ideas", Some(W), &e).is_none());
        }
        #[test]
        fn w_nonexistent() {
            let e = spec_entries();
            assert!(resolve_in_virtual_tree("Nonexistent", Some(W), &e).is_none());
        }
        #[test]
        fn w_cross_folder_absolute() {
            let e = spec_entries();
            assert_eq!(
                resolve_in_virtual_tree("Relay Folder 2/Syllabus", Some(W), &e)
                    .map(|e| e.id.as_str()),
                Some("S")
            );
        }
        #[test]
        fn w_cross_folder_relative() {
            let e = spec_entries();
            assert_eq!(
                resolve_in_virtual_tree("../Relay Folder 2/Syllabus", Some(W), &e)
                    .map(|e| e.id.as_str()),
                Some("S")
            );
        }

        // === From [I] — /Relay Folder 1/Notes/Ideas.md ===
        const I_PATH: &str = "/Relay Folder 1/Notes/Ideas.md";

        #[test]
        fn i_parent_welcome() {
            let e = spec_entries();
            assert_eq!(
                resolve_in_virtual_tree("../Welcome", Some(I_PATH), &e).map(|e| e.id.as_str()),
                Some("W")
            );
        }
        #[test]
        fn i_parent_welcome_with_md_extension() {
            let e = spec_entries();
            assert_eq!(
                resolve_in_virtual_tree("../Welcome.md", Some(I_PATH), &e).map(|e| e.id.as_str()),
                Some("W")
            );
        }
        #[test]
        fn i_cousin_roadmap() {
            let e = spec_entries();
            assert_eq!(
                resolve_in_virtual_tree("../Projects/Roadmap", Some(I_PATH), &e)
                    .map(|e| e.id.as_str()),
                Some("R")
            );
        }
        #[test]
        fn i_parent_getting_started() {
            let e = spec_entries();
            assert_eq!(
                resolve_in_virtual_tree("../Getting Started", Some(I_PATH), &e)
                    .map(|e| e.id.as_str()),
                Some("GS")
            );
        }
        #[test]
        fn i_welcome_no_match() {
            let e = spec_entries();
            assert!(resolve_in_virtual_tree("Welcome", Some(I_PATH), &e).is_none());
        }
        #[test]
        fn i_getting_started_no_match() {
            let e = spec_entries();
            assert!(resolve_in_virtual_tree("Getting Started", Some(I_PATH), &e).is_none());
        }
        #[test]
        fn i_self_link() {
            let e = spec_entries();
            assert_eq!(
                resolve_in_virtual_tree("Ideas", Some(I_PATH), &e).map(|e| e.id.as_str()),
                Some("I")
            );
        }
        #[test]
        fn i_absolute_cross_folder() {
            let e = spec_entries();
            assert_eq!(
                resolve_in_virtual_tree("Relay Folder 1/Welcome", Some(I_PATH), &e)
                    .map(|e| e.id.as_str()),
                Some("W")
            );
        }

        // === From [R] — /Relay Folder 1/Projects/Roadmap.md ===
        const R_PATH: &str = "/Relay Folder 1/Projects/Roadmap.md";

        #[test]
        fn r_cousin_ideas() {
            let e = spec_entries();
            assert_eq!(
                resolve_in_virtual_tree("../Notes/Ideas", Some(R_PATH), &e).map(|e| e.id.as_str()),
                Some("I")
            );
        }
        #[test]
        fn r_parent_welcome() {
            let e = spec_entries();
            assert_eq!(
                resolve_in_virtual_tree("../Welcome", Some(R_PATH), &e).map(|e| e.id.as_str()),
                Some("W")
            );
        }
        #[test]
        fn r_notes_ideas_no_match() {
            let e = spec_entries();
            assert!(resolve_in_virtual_tree("Notes/Ideas", Some(R_PATH), &e).is_none());
        }
        #[test]
        fn r_welcome_no_match() {
            let e = spec_entries();
            assert!(resolve_in_virtual_tree("Welcome", Some(R_PATH), &e).is_none());
        }

        // === From [L] — /Relay Folder 2/Resources/Links.md ===
        const L_PATH: &str = "/Relay Folder 2/Resources/Links.md";

        #[test]
        fn l_parent_syllabus() {
            let e = spec_entries();
            assert_eq!(
                resolve_in_virtual_tree("../Syllabus", Some(L_PATH), &e).map(|e| e.id.as_str()),
                Some("S")
            );
        }
        #[test]
        fn l_parent_course_notes() {
            let e = spec_entries();
            assert_eq!(
                resolve_in_virtual_tree("../Course Notes", Some(L_PATH), &e).map(|e| e.id.as_str()),
                Some("CN")
            );
        }
        #[test]
        fn l_syllabus_no_match() {
            let e = spec_entries();
            assert!(resolve_in_virtual_tree("Syllabus", Some(L_PATH), &e).is_none());
        }
        #[test]
        fn l_cross_folder_relative() {
            let e = spec_entries();
            assert_eq!(
                resolve_in_virtual_tree("../../Relay Folder 1/Notes/Ideas", Some(L_PATH), &e)
                    .map(|e| e.id.as_str()),
                Some("I")
            );
        }
        #[test]
        fn l_cross_folder_relative_welcome() {
            let e = spec_entries();
            assert_eq!(
                resolve_in_virtual_tree("../../Relay Folder 1/Welcome", Some(L_PATH), &e)
                    .map(|e| e.id.as_str()),
                Some("W")
            );
        }
        #[test]
        fn l_cross_folder_absolute() {
            let e = spec_entries();
            assert_eq!(
                resolve_in_virtual_tree("Relay Folder 1/Notes/Ideas", Some(L_PATH), &e)
                    .map(|e| e.id.as_str()),
                Some("I")
            );
        }
        #[test]
        fn l_nonexistent_folder() {
            let e = spec_entries();
            assert!(
                resolve_in_virtual_tree("../../Nonexistent Folder/File", Some(L_PATH), &e)
                    .is_none()
            );
        }

        // === From [CN] — /Relay Folder 2/Course Notes.md ===
        const CN_PATH: &str = "/Relay Folder 2/Course Notes.md";

        #[test]
        fn cn_syllabus() {
            let e = spec_entries();
            assert_eq!(
                resolve_in_virtual_tree("Syllabus", Some(CN_PATH), &e).map(|e| e.id.as_str()),
                Some("S")
            );
        }
        #[test]
        fn cn_resources_links() {
            let e = spec_entries();
            assert_eq!(
                resolve_in_virtual_tree("Resources/Links", Some(CN_PATH), &e)
                    .map(|e| e.id.as_str()),
                Some("L")
            );
        }
        #[test]
        fn cn_cross_folder_relative() {
            let e = spec_entries();
            assert_eq!(
                resolve_in_virtual_tree("../Relay Folder 1/Welcome", Some(CN_PATH), &e)
                    .map(|e| e.id.as_str()),
                Some("W")
            );
        }
        #[test]
        fn cn_cross_folder_absolute() {
            let e = spec_entries();
            assert_eq!(
                resolve_in_virtual_tree("Relay Folder 1/Welcome", Some(CN_PATH), &e)
                    .map(|e| e.id.as_str()),
                Some("W")
            );
        }

        // === Type filtering ===
        #[test]
        fn folder_entries_never_resolve() {
            let e = spec_entries();
            assert!(resolve_in_virtual_tree("Notes", Some(W), &e).is_none());
        }

        // === No source path (absolute only) ===
        #[test]
        fn no_source_absolute_works() {
            let e = spec_entries();
            assert_eq!(
                resolve_in_virtual_tree("Relay Folder 1/Welcome", None, &e).map(|e| e.id.as_str()),
                Some("W")
            );
        }
        #[test]
        fn no_source_bare_name_fails() {
            let e = spec_entries();
            assert!(resolve_in_virtual_tree("Welcome", None, &e).is_none());
        }
    }

    mod cross_folder_rename_tests {
        use super::*;

        /// Shared fixture: two folders, each with a file named "Foo"
        fn two_folder_fixture() -> (Doc, Doc) {
            let folder_a =
                create_folder_doc(&[("/Foo.md", "uuid-foo-a"), ("/Notes.md", "uuid-notes-a")]);
            set_folder_name(&folder_a, "Relay Folder 1");

            let folder_b =
                create_folder_doc(&[("/Foo.md", "uuid-foo-b"), ("/Journal.md", "uuid-journal-b")]);
            set_folder_name(&folder_b, "Relay Folder 2");

            (folder_a, folder_b)
        }

        /// Helper: seed indexer cache, rename a file in filemeta, detect renames.
        fn rename_in_folder(
            indexer: &LinkIndexer,
            folder_doc: &Doc,
            folder_cache_key: &str,
            old_path: &str,
            new_path: &str,
            uuid: &str,
        ) -> Vec<RenameEvent> {
            // Seed cache on first call
            indexer.detect_renames(folder_cache_key, folder_doc);

            // Rename: remove old path, add new path with same UUID
            {
                let mut txn = folder_doc.transact_mut();
                let filemeta = txn.get_or_insert_map("filemeta_v0");
                filemeta.remove(&mut txn, old_path);
                let mut map = HashMap::new();
                map.insert("id".to_string(), Any::String(uuid.into()));
                map.insert("type".to_string(), Any::String("markdown".into()));
                map.insert("version".to_string(), Any::Number(0.0));
                filemeta.insert(&mut txn, new_path, Any::Map(map.into()));
            }

            indexer.detect_renames(folder_cache_key, folder_doc)
        }

        /// Helper: apply renames to a content doc using backlinks from a folder doc,
        /// with resolution-aware disambiguation.
        fn apply_renames_to_doc(
            renames: &[RenameEvent],
            folder_docs: &[&Doc],
            folder_names: &[&str],
            rename_folder_doc: &Doc,
            rename_folder_name: &str,
            source_uuid: &str,
            content_doc: &Doc,
        ) {
            let mut entries = build_virtual_entries(folder_docs, folder_names);

            // Patch virtual entries: restore old paths for renamed files so that
            // link resolution works against the pre-rename state.
            for rename in renames {
                let old_virtual_path = format!("/{}{}", rename_folder_name, rename.old_path);
                for entry in entries.iter_mut() {
                    if entry.id == rename.uuid {
                        entry.virtual_path = old_virtual_path.clone();
                    }
                }
            }

            let source_virtual_path: Option<String> = entries
                .iter()
                .find(|e| e.id == source_uuid)
                .map(|e| e.virtual_path.clone());

            for rename in renames {
                let txn = rename_folder_doc.transact();
                if let Some(backlinks) = txn.get_map("backlinks_v0") {
                    let source_uuids = read_backlinks_array(&backlinks, &txn, &rename.uuid);
                    drop(txn);

                    if source_uuids.contains(&source_uuid.to_string()) {
                        let old_virtual_path =
                            format!("/{}{}", rename_folder_name, rename.old_path);
                        update_wikilinks_in_doc_resolved(
                            content_doc,
                            &rename.old_name,
                            &rename.new_name,
                            source_virtual_path.as_deref(),
                            &entries,
                            &old_virtual_path,
                        )
                        .unwrap();
                    }
                }
            }
        }

        // --- Backlink indexing with same-name disambiguation ---

        #[test]
        fn same_name_bare_link_resolves_within_own_folder() {
            let (folder_a, folder_b) = two_folder_fixture();
            // Notes in folder A links to [[Foo]] — should resolve to folder A's Foo (relative)
            let notes_doc = create_content_doc("See [[Foo]]");

            index_content_into_folders("uuid-notes-a", &notes_doc, &[&folder_a, &folder_b])
                .unwrap();

            // Backlink on folder A's Foo (correct — same-folder relative resolution)
            assert_eq!(
                read_backlinks(&folder_a, "uuid-foo-a"),
                vec!["uuid-notes-a"]
            );
            // No backlink on folder B's Foo
            assert!(read_backlinks(&folder_b, "uuid-foo-b").is_empty());
        }

        #[test]
        fn same_name_cross_folder_explicit_link() {
            let (folder_a, folder_b) = two_folder_fixture();
            // Notes in folder A links to [[Relay Folder 2/Foo]] — explicit cross-folder
            let notes_doc = create_content_doc("See [[Relay Folder 2/Foo]]");

            index_content_into_folders("uuid-notes-a", &notes_doc, &[&folder_a, &folder_b])
                .unwrap();

            // Backlink on folder B's Foo
            assert_eq!(
                read_backlinks(&folder_b, "uuid-foo-b"),
                vec!["uuid-notes-a"]
            );
            // No backlink on folder A's Foo
            assert!(read_backlinks(&folder_a, "uuid-foo-a").is_empty());
        }

        #[test]
        fn same_name_both_bare_and_cross_folder_links() {
            let (folder_a, folder_b) = two_folder_fixture();
            // Notes links to BOTH Foos: bare resolves to own folder, explicit to other
            let notes_doc = create_content_doc("[[Foo]] and [[Relay Folder 2/Foo]]");

            index_content_into_folders("uuid-notes-a", &notes_doc, &[&folder_a, &folder_b])
                .unwrap();

            // folder A's Foo: backlinked by notes-a (bare [[Foo]])
            assert_eq!(
                read_backlinks(&folder_a, "uuid-foo-a"),
                vec!["uuid-notes-a"]
            );
            // folder B's Foo: backlinked by notes-a ([[Relay Folder 2/Foo]])
            assert_eq!(
                read_backlinks(&folder_b, "uuid-foo-b"),
                vec!["uuid-notes-a"]
            );
        }

        #[test]
        fn same_name_other_folder_bare_link() {
            let (folder_a, folder_b) = two_folder_fixture();
            // Journal in folder B links to [[Foo]] — resolves to folder B's Foo
            let journal_doc = create_content_doc("See [[Foo]]");

            index_content_into_folders("uuid-journal-b", &journal_doc, &[&folder_a, &folder_b])
                .unwrap();

            assert_eq!(
                read_backlinks(&folder_b, "uuid-foo-b"),
                vec!["uuid-journal-b"]
            );
            assert!(read_backlinks(&folder_a, "uuid-foo-a").is_empty());
        }

        // --- Cross-folder rename: path-qualified links (Bug 1) ---

        #[test]
        fn cross_folder_rename_updates_path_qualified_link() {
            let (folder_a, folder_b) = two_folder_fixture();
            let notes_doc = create_content_doc("See [[Relay Folder 2/Foo]] for details");

            // Index: notes-a links to folder B's Foo
            index_content_into_folders("uuid-notes-a", &notes_doc, &[&folder_a, &folder_b])
                .unwrap();
            assert_eq!(
                read_backlinks(&folder_b, "uuid-foo-b"),
                vec!["uuid-notes-a"]
            );

            // Rename folder B's Foo -> Qux
            let (indexer, _rx) = LinkIndexer::new();
            let renames = rename_in_folder(
                &indexer,
                &folder_b,
                "folder-b",
                "/Foo.md",
                "/Qux.md",
                "uuid-foo-b",
            );
            assert_eq!(renames.len(), 1);
            assert_eq!(renames[0].old_name, "Foo");
            assert_eq!(renames[0].new_name, "Qux");

            // Apply rename to backlinkers
            apply_renames_to_doc(
                &renames,
                &[&folder_a, &folder_b],
                &["Relay Folder 1", "Relay Folder 2"],
                &folder_b,
                "Relay Folder 2",
                "uuid-notes-a",
                &notes_doc,
            );

            // BUG 1: [[Relay Folder 2/Foo]] should become [[Relay Folder 2/Qux]]
            assert_eq!(
                read_contents(&notes_doc),
                "See [[Relay Folder 2/Qux]] for details",
            );
        }

        #[test]
        fn cross_folder_rename_preserves_anchor() {
            let (folder_a, folder_b) = two_folder_fixture();
            let notes_doc = create_content_doc("See [[Relay Folder 2/Foo#Section]]");

            index_content_into_folders("uuid-notes-a", &notes_doc, &[&folder_a, &folder_b])
                .unwrap();

            let (indexer, _rx) = LinkIndexer::new();
            let renames = rename_in_folder(
                &indexer,
                &folder_b,
                "folder-b",
                "/Foo.md",
                "/Qux.md",
                "uuid-foo-b",
            );

            apply_renames_to_doc(
                &renames,
                &[&folder_a, &folder_b],
                &["Relay Folder 1", "Relay Folder 2"],
                &folder_b,
                "Relay Folder 2",
                "uuid-notes-a",
                &notes_doc,
            );

            assert_eq!(
                read_contents(&notes_doc),
                "See [[Relay Folder 2/Qux#Section]]",
            );
        }

        #[test]
        fn cross_folder_rename_preserves_alias() {
            let (folder_a, folder_b) = two_folder_fixture();
            let notes_doc = create_content_doc("See [[Relay Folder 2/Foo|Display]]");

            index_content_into_folders("uuid-notes-a", &notes_doc, &[&folder_a, &folder_b])
                .unwrap();

            let (indexer, _rx) = LinkIndexer::new();
            let renames = rename_in_folder(
                &indexer,
                &folder_b,
                "folder-b",
                "/Foo.md",
                "/Qux.md",
                "uuid-foo-b",
            );

            apply_renames_to_doc(
                &renames,
                &[&folder_a, &folder_b],
                &["Relay Folder 1", "Relay Folder 2"],
                &folder_b,
                "Relay Folder 2",
                "uuid-notes-a",
                &notes_doc,
            );

            assert_eq!(
                read_contents(&notes_doc),
                "See [[Relay Folder 2/Qux|Display]]",
            );
        }

        // --- Same-name disambiguation on rename (Bug 2) ---

        #[test]
        fn rename_same_name_only_updates_correct_links() {
            // notes-a links to BOTH Foos: [[Foo]] (-> foo-a) and [[Relay Folder 2/Foo]] (-> foo-b)
            let (folder_a, folder_b) = two_folder_fixture();
            let notes_doc = create_content_doc("[[Foo]] and [[Relay Folder 2/Foo]]");

            index_content_into_folders("uuid-notes-a", &notes_doc, &[&folder_a, &folder_b])
                .unwrap();

            // Verify both backlinks exist
            assert_eq!(
                read_backlinks(&folder_a, "uuid-foo-a"),
                vec!["uuid-notes-a"]
            );
            assert_eq!(
                read_backlinks(&folder_b, "uuid-foo-b"),
                vec!["uuid-notes-a"]
            );

            // Rename folder B's Foo -> Qux
            let (indexer, _rx) = LinkIndexer::new();
            let renames = rename_in_folder(
                &indexer,
                &folder_b,
                "folder-b",
                "/Foo.md",
                "/Qux.md",
                "uuid-foo-b",
            );
            assert_eq!(renames.len(), 1);

            // Apply rename: only folder B's backlinkers should be updated
            apply_renames_to_doc(
                &renames,
                &[&folder_a, &folder_b],
                &["Relay Folder 1", "Relay Folder 2"],
                &folder_b,
                "Relay Folder 2",
                "uuid-notes-a",
                &notes_doc,
            );

            // Expected: [[Foo]] UNCHANGED (points to folder A's Foo),
            //           [[Relay Folder 2/Foo]] -> [[Relay Folder 2/Qux]]
            assert_eq!(
                read_contents(&notes_doc),
                "[[Foo]] and [[Relay Folder 2/Qux]]",
            );
        }

        #[test]
        fn rename_same_name_from_other_folder_perspective() {
            // journal-b links to [[Foo]] (-> foo-b) and [[Relay Folder 1/Foo]] (-> foo-a)
            let (folder_a, folder_b) = two_folder_fixture();
            let journal_doc = create_content_doc("[[Foo]] and [[Relay Folder 1/Foo]]");

            index_content_into_folders("uuid-journal-b", &journal_doc, &[&folder_a, &folder_b])
                .unwrap();

            assert_eq!(
                read_backlinks(&folder_b, "uuid-foo-b"),
                vec!["uuid-journal-b"]
            );
            assert_eq!(
                read_backlinks(&folder_a, "uuid-foo-a"),
                vec!["uuid-journal-b"]
            );

            // Rename folder A's Foo -> Baz
            let (indexer, _rx) = LinkIndexer::new();
            let renames = rename_in_folder(
                &indexer,
                &folder_a,
                "folder-a",
                "/Foo.md",
                "/Baz.md",
                "uuid-foo-a",
            );
            assert_eq!(renames.len(), 1);

            apply_renames_to_doc(
                &renames,
                &[&folder_a, &folder_b],
                &["Relay Folder 1", "Relay Folder 2"],
                &folder_a,
                "Relay Folder 1",
                "uuid-journal-b",
                &journal_doc,
            );

            // Expected: [[Foo]] UNCHANGED (points to folder B's Foo),
            //           [[Relay Folder 1/Foo]] -> [[Relay Folder 1/Baz]]
            assert_eq!(
                read_contents(&journal_doc),
                "[[Foo]] and [[Relay Folder 1/Baz]]",
            );
        }

        #[test]
        fn rename_same_name_bare_link_updated_in_own_folder() {
            // journal-b links to [[Foo]] which resolves to folder B's Foo (same-folder)
            let (folder_a, folder_b) = two_folder_fixture();
            let journal_doc = create_content_doc("See [[Foo]]");

            index_content_into_folders("uuid-journal-b", &journal_doc, &[&folder_a, &folder_b])
                .unwrap();

            assert_eq!(
                read_backlinks(&folder_b, "uuid-foo-b"),
                vec!["uuid-journal-b"]
            );

            // Rename folder B's Foo -> Qux
            let (indexer, _rx) = LinkIndexer::new();
            let renames = rename_in_folder(
                &indexer,
                &folder_b,
                "folder-b",
                "/Foo.md",
                "/Qux.md",
                "uuid-foo-b",
            );

            apply_renames_to_doc(
                &renames,
                &[&folder_a, &folder_b],
                &["Relay Folder 1", "Relay Folder 2"],
                &folder_b,
                "Relay Folder 2",
                "uuid-journal-b",
                &journal_doc,
            );

            // Bare [[Foo]] in folder B's own doc SHOULD be updated (same-folder rename)
            assert_eq!(read_contents(&journal_doc), "See [[Qux]]");
        }

        // --- Cross-folder rename: relative path links ---

        #[test]
        fn cross_folder_rename_updates_relative_path_link() {
            let (folder_a, folder_b) = two_folder_fixture();
            // Relative cross-folder link: ../Relay Folder 2/Foo
            let notes_doc = create_content_doc("See [[../Relay Folder 2/Foo]]");

            index_content_into_folders("uuid-notes-a", &notes_doc, &[&folder_a, &folder_b])
                .unwrap();
            assert_eq!(
                read_backlinks(&folder_b, "uuid-foo-b"),
                vec!["uuid-notes-a"]
            );

            let (indexer, _rx) = LinkIndexer::new();
            let renames = rename_in_folder(
                &indexer,
                &folder_b,
                "folder-b",
                "/Foo.md",
                "/Qux.md",
                "uuid-foo-b",
            );

            apply_renames_to_doc(
                &renames,
                &[&folder_a, &folder_b],
                &["Relay Folder 1", "Relay Folder 2"],
                &folder_b,
                "Relay Folder 2",
                "uuid-notes-a",
                &notes_doc,
            );

            assert_eq!(read_contents(&notes_doc), "See [[../Relay Folder 2/Qux]]",);
        }
    }

    // === remove_doc_from_backlinks tests ===

    #[test]
    fn remove_doc_from_backlinks_clears_source() {
        // Setup: folder with target_A having backlinks [source_X, source_Y]
        let folder_doc = create_folder_doc(&[
            ("/TargetA.md", "uuid-target-a"),
            ("/SourceX.md", "uuid-source-x"),
            ("/SourceY.md", "uuid-source-y"),
        ]);

        // Manually populate backlinks_v0
        {
            let mut txn = folder_doc.transact_mut_with(LINK_INDEXER_ORIGIN);
            let backlinks = txn.get_or_insert_map("backlinks_v0");
            let arr = vec![
                Any::String("uuid-source-x".into()),
                Any::String("uuid-source-y".into()),
            ];
            backlinks.insert(&mut txn, "uuid-target-a", arr);
        }

        // Verify precondition
        assert_eq!(
            read_backlinks(&folder_doc, "uuid-target-a"),
            vec!["uuid-source-x", "uuid-source-y"]
        );

        // Act: remove source_X from all backlinks
        let modified = remove_doc_from_backlinks("uuid-source-x", &[&folder_doc]).unwrap();

        // Assert: target_A's backlinks are now just [source_Y]
        assert_eq!(modified, 1);
        assert_eq!(
            read_backlinks(&folder_doc, "uuid-target-a"),
            vec!["uuid-source-y"]
        );
    }

    #[test]
    fn remove_doc_from_backlinks_removes_empty_arrays() {
        // Setup: target_B's backlinks are just [source_X]
        let folder_doc = create_folder_doc(&[
            ("/TargetB.md", "uuid-target-b"),
            ("/SourceX.md", "uuid-source-x"),
        ]);
        {
            let mut txn = folder_doc.transact_mut_with(LINK_INDEXER_ORIGIN);
            let backlinks = txn.get_or_insert_map("backlinks_v0");
            let arr = vec![Any::String("uuid-source-x".into())];
            backlinks.insert(&mut txn, "uuid-target-b", arr);
        }

        // Act
        let modified = remove_doc_from_backlinks("uuid-source-x", &[&folder_doc]).unwrap();

        // Assert: key removed entirely from backlinks_v0
        assert_eq!(modified, 1);
        assert!(
            read_backlinks(&folder_doc, "uuid-target-b").is_empty(),
            "empty backlinks should be removed entirely"
        );
        // Verify the key itself is gone
        let txn = folder_doc.transact();
        let backlinks = txn.get_map("backlinks_v0").unwrap();
        assert!(
            backlinks.get(&txn, "uuid-target-b").is_none(),
            "key should be removed from backlinks_v0, not just empty"
        );
    }

    #[test]
    fn remove_doc_from_backlinks_idempotent() {
        let folder_doc = create_folder_doc(&[("/TargetA.md", "uuid-target-a")]);
        {
            let mut txn = folder_doc.transact_mut_with(LINK_INDEXER_ORIGIN);
            let backlinks = txn.get_or_insert_map("backlinks_v0");
            let arr = vec![Any::String("uuid-other".into())];
            backlinks.insert(&mut txn, "uuid-target-a", arr);
        }

        // Removing a UUID that is not in any backlinks array
        let modified = remove_doc_from_backlinks("uuid-nonexistent", &[&folder_doc]).unwrap();
        assert_eq!(modified, 0, "should return 0 when source not found");

        // Backlinks unchanged
        assert_eq!(
            read_backlinks(&folder_doc, "uuid-target-a"),
            vec!["uuid-other"]
        );
    }

    #[test]
    fn remove_doc_from_backlinks_multi_folder() {
        // Source appears in backlinks across 2 folder docs
        let folder_a = create_folder_doc(&[
            ("/TargetA.md", "uuid-target-a"),
            ("/SourceX.md", "uuid-source-x"),
        ]);
        let folder_b = create_folder_doc(&[
            ("/TargetB.md", "uuid-target-b"),
            ("/SourceX.md", "uuid-source-x"),
        ]);

        // Populate backlinks in both folders
        {
            let mut txn = folder_a.transact_mut_with(LINK_INDEXER_ORIGIN);
            let backlinks = txn.get_or_insert_map("backlinks_v0");
            backlinks.insert(
                &mut txn,
                "uuid-target-a",
                vec![Any::String("uuid-source-x".into())],
            );
        }
        {
            let mut txn = folder_b.transact_mut_with(LINK_INDEXER_ORIGIN);
            let backlinks = txn.get_or_insert_map("backlinks_v0");
            backlinks.insert(
                &mut txn,
                "uuid-target-b",
                vec![
                    Any::String("uuid-source-x".into()),
                    Any::String("uuid-other".into()),
                ],
            );
        }

        // Act: remove source_X from both folders
        let modified = remove_doc_from_backlinks("uuid-source-x", &[&folder_a, &folder_b]).unwrap();

        // Assert: both folders cleaned
        assert_eq!(modified, 2, "should modify arrays in both folders");
        assert!(read_backlinks(&folder_a, "uuid-target-a").is_empty());
        assert_eq!(
            read_backlinks(&folder_b, "uuid-target-b"),
            vec!["uuid-other"]
        );
    }

    // === move_document tests ===

    mod move_document_tests {
        use super::*;
        use crate::doc_resolver::DocumentResolver;

        const RELAY_ID: &str = "cb696037-0f72-4e93-8717-4e433129d789";

        fn folder0_id() -> String {
            format!("{}-aaaa0000-0000-0000-0000-000000000000", RELAY_ID)
        }

        fn folder1_id() -> String {
            format!("{}-bbbb0000-0000-0000-0000-000000000000", RELAY_ID)
        }

        /// Build a DocumentResolver from bare Y.Docs using the public update_folder_from_doc.
        fn build_resolver(folder_specs: &[(&str, &Doc)]) -> DocumentResolver {
            let resolver = DocumentResolver::new();
            for (doc_id, doc) in folder_specs {
                resolver.update_folder_from_doc(doc_id, doc);
            }
            resolver
        }

        #[test]
        fn move_within_folder_updates_filemeta_path() {
            // Move /Photosynthesis.md -> /Biology/Photosynthesis.md within same folder
            let folder = create_folder_doc(&[
                ("/Photosynthesis.md", "uuid-photo"),
                ("/Other.md", "uuid-other"),
            ]);
            set_folder_name(&folder, "Lens");
            let f0id = folder0_id();

            let resolver = build_resolver(&[(&f0id, &folder)]);
            let content_docs = HashMap::new();

            let result = move_document(
                "uuid-photo",
                "/Biology/Photosynthesis.md",
                &folder,
                &folder, // same folder
                &[&folder],
                &["Lens"],
                &resolver,
                &content_docs,
            )
            .expect("move should succeed");

            assert_eq!(result.old_path, "/Photosynthesis.md");
            assert_eq!(result.new_path, "/Biology/Photosynthesis.md");
            assert_eq!(result.old_folder_name, "Lens");
            assert_eq!(result.new_folder_name, "Lens");

            // Old path removed from filemeta
            let txn = folder.transact();
            let filemeta = txn.get_map("filemeta_v0").unwrap();
            assert!(
                filemeta.get(&txn, "/Photosynthesis.md").is_none(),
                "old path should be removed from filemeta"
            );
            // New path present in filemeta
            let new_entry = filemeta.get(&txn, "/Biology/Photosynthesis.md");
            assert!(new_entry.is_some(), "new path should be in filemeta");
            let new_id = extract_id_from_filemeta_entry(&new_entry.unwrap(), &txn);
            assert_eq!(
                new_id,
                Some("uuid-photo".to_string()),
                "UUID should be preserved"
            );
        }

        // Converting a widget: widgets/x.md -> widgets/x.html keeps the id,
        // becomes an HTML page, and touches no lens link ([[../widgets/x]]
        // already finds x.html).
        #[test]
        fn move_md_to_html_converts_the_entry_and_keeps_links() {
            let folder = create_folder_doc(&[
                ("/widgets/rings.md", "uuid-rings"),
                ("/lenses/Intro.md", "uuid-intro"),
            ]);
            set_folder_name(&folder, "Lens Edu");
            let f0id = folder0_id();
            let lens_text = "source:: [[../widgets/rings]]\n![[../widgets/rings|Rings]]";
            let lens = create_content_doc(lens_text);
            let widget =
                create_content_doc("---\ntitle: Rings\n---\n<script>let a = [[1, 2]];</script>");
            index_content_into_folder("uuid-intro", &lens, &folder).unwrap();
            index_content_into_folder("uuid-rings", &widget, &folder).unwrap();

            let resolver = build_resolver(&[(&f0id, &folder)]);
            let mut content_docs = HashMap::new();
            content_docs.insert("uuid-intro".to_string(), &lens as &Doc);
            content_docs.insert("uuid-rings".to_string(), &widget as &Doc);

            let result = move_document(
                "uuid-rings",
                "/widgets/rings.html",
                &folder,
                &folder,
                &[&folder],
                &["Lens Edu"],
                &resolver,
                &content_docs,
            )
            .expect("move should succeed");

            assert_eq!(result.links_rewritten, 0);
            assert_eq!(read_contents(&lens), lens_text);
            assert_eq!(
                read_contents(&widget),
                "---\ntitle: Rings\n---\n<script>let a = [[1, 2]];</script>"
            );
            let txn = folder.transact();
            let filemeta = txn.get_map("filemeta_v0").unwrap();
            let entry = filemeta.get(&txn, "/widgets/rings.html").expect("moved");
            assert_eq!(
                extract_id_from_filemeta_entry(&entry, &txn).as_deref(),
                Some("uuid-rings")
            );
            assert_eq!(
                extract_type_from_filemeta_entry(&entry, &txn).as_deref(),
                Some("file")
            );
            let docs_map = txn.get_map("docs").unwrap();
            assert!(docs_map.get(&txn, "/widgets/rings.html").is_none());
            assert!(docs_map.get(&txn, "/widgets/rings.md").is_none());
            drop(txn);
            assert_eq!(read_backlinks(&folder, "uuid-rings"), vec!["uuid-intro"]);
        }

        #[test]
        fn move_md_to_html_in_another_directory_rewrites_links() {
            let folder = create_folder_doc(&[
                ("/drafts/rings.md", "uuid-rings"),
                ("/lenses/Intro.md", "uuid-intro"),
            ]);
            set_folder_name(&folder, "Lens Edu");
            let f0id = folder0_id();
            let lens = create_content_doc("source:: [[../drafts/rings]]");
            index_content_into_folder("uuid-intro", &lens, &folder).unwrap();

            let resolver = build_resolver(&[(&f0id, &folder)]);
            let mut content_docs = HashMap::new();
            content_docs.insert("uuid-intro".to_string(), &lens as &Doc);

            let result = move_document(
                "uuid-rings",
                "/widgets/rings.html",
                &folder,
                &folder,
                &[&folder],
                &["Lens Edu"],
                &resolver,
                &content_docs,
            )
            .expect("move should succeed");

            assert_eq!(result.links_rewritten, 1);
            assert_eq!(read_contents(&lens), "source:: [[../widgets/rings]]");
        }

        #[test]
        fn move_within_folder_rename_rewrites_backlinks() {
            // Rename /Photosynthesis.md -> /Photosynthesis_v2.md
            // Notes.md has [[Photosynthesis]] -> should become [[Photosynthesis_v2]]
            let folder = create_folder_doc(&[
                ("/Photosynthesis.md", "uuid-photo"),
                ("/Notes.md", "uuid-notes"),
            ]);
            set_folder_name(&folder, "Lens");
            let f0id = folder0_id();

            // Create content doc for Notes that links to Photosynthesis
            let notes_doc = create_content_doc("See [[Photosynthesis]] for details");

            // Index Notes -> creates backlinks
            index_content_into_folder("uuid-notes", &notes_doc, &folder).unwrap();
            assert_eq!(read_backlinks(&folder, "uuid-photo"), vec!["uuid-notes"]);

            let resolver = build_resolver(&[(&f0id, &folder)]);
            let mut content_docs = HashMap::new();
            content_docs.insert("uuid-notes".to_string(), &notes_doc as &Doc);

            let result = move_document(
                "uuid-photo",
                "/Photosynthesis_v2.md",
                &folder,
                &folder,
                &[&folder],
                &["Lens"],
                &resolver,
                &content_docs,
            )
            .expect("move should succeed");

            assert_eq!(result.links_rewritten, 1);
            assert_eq!(
                read_contents(&notes_doc),
                "See [[Photosynthesis_v2]] for details"
            );
        }

        #[test]
        fn move_cross_folder_updates_filemeta_in_both() {
            // Move from Lens /Photosynthesis.md -> Lens Edu /Photosynthesis.md
            let folder_a = create_folder_doc(&[("/Photosynthesis.md", "uuid-photo")]);
            set_folder_name(&folder_a, "Lens");
            let folder_b = create_folder_doc(&[("/Welcome.md", "uuid-welcome")]);
            set_folder_name(&folder_b, "Lens Edu");
            let f0id = folder0_id();
            let f1id = folder1_id();

            let resolver = build_resolver(&[(&f0id, &folder_a), (&f1id, &folder_b)]);
            let content_docs = HashMap::new();

            let result = move_document(
                "uuid-photo",
                "/Photosynthesis.md",
                &folder_a,
                &folder_b, // different folder
                &[&folder_a, &folder_b],
                &["Lens", "Lens Edu"],
                &resolver,
                &content_docs,
            )
            .expect("move should succeed");

            assert_eq!(result.old_folder_name, "Lens");
            assert_eq!(result.new_folder_name, "Lens Edu");

            // Source filemeta: no entry
            let txn_a = folder_a.transact();
            let filemeta_a = txn_a.get_map("filemeta_v0").unwrap();
            assert!(
                filemeta_a.get(&txn_a, "/Photosynthesis.md").is_none(),
                "source filemeta should not have entry after cross-folder move"
            );

            // Target filemeta: has entry
            let txn_b = folder_b.transact();
            let filemeta_b = txn_b.get_map("filemeta_v0").unwrap();
            let entry = filemeta_b.get(&txn_b, "/Photosynthesis.md");
            assert!(entry.is_some(), "target filemeta should have the entry");
            let id = extract_id_from_filemeta_entry(&entry.unwrap(), &txn_b);
            assert_eq!(
                id,
                Some("uuid-photo".to_string()),
                "UUID should be preserved"
            );

            // DocumentResolver updated
            let new_resolved = resolver.resolve_path("Lens Edu/Photosynthesis.md");
            assert!(new_resolved.is_some(), "new path should be resolvable");
            assert_eq!(new_resolved.unwrap().uuid, "uuid-photo");
            assert!(
                resolver.resolve_path("Lens/Photosynthesis.md").is_none(),
                "old path should not be resolvable"
            );
        }

        #[test]
        fn move_with_no_backlinkers_succeeds() {
            // Move a document that nobody links to
            let folder =
                create_folder_doc(&[("/Lonely.md", "uuid-lonely"), ("/Other.md", "uuid-other")]);
            set_folder_name(&folder, "Lens");
            let f0id = folder0_id();

            let resolver = build_resolver(&[(&f0id, &folder)]);
            let content_docs = HashMap::new();

            let result = move_document(
                "uuid-lonely",
                "/Archive/Lonely.md",
                &folder,
                &folder,
                &[&folder],
                &["Lens"],
                &resolver,
                &content_docs,
            )
            .expect("move should succeed even with no backlinkers");

            assert_eq!(result.links_rewritten, 0);
        }

        #[test]
        fn move_preserves_uuid_in_resolver() {
            // After move, uuid_to_path returns the new path
            let folder = create_folder_doc(&[("/Photosynthesis.md", "uuid-photo")]);
            set_folder_name(&folder, "Lens");
            let f0id = folder0_id();

            let resolver = build_resolver(&[(&f0id, &folder)]);
            assert_eq!(
                resolver.path_for_uuid("uuid-photo"),
                Some("Lens/Photosynthesis.md".to_string())
            );

            let content_docs = HashMap::new();
            move_document(
                "uuid-photo",
                "/Biology/Photosynthesis.md",
                &folder,
                &folder,
                &[&folder],
                &["Lens"],
                &resolver,
                &content_docs,
            )
            .expect("move should succeed");

            // UUID still maps to a path, but the NEW path
            assert_eq!(
                resolver.path_for_uuid("uuid-photo"),
                Some("Lens/Biology/Photosynthesis.md".to_string())
            );
            // Old path gone
            assert!(resolver.resolve_path("Lens/Photosynthesis.md").is_none());
            // New path resolves
            let info = resolver
                .resolve_path("Lens/Biology/Photosynthesis.md")
                .unwrap();
            assert_eq!(info.uuid, "uuid-photo");
        }

        #[test]
        fn move_rename_preserves_anchors_and_aliases() {
            // [[Photosynthesis#Section]] -> [[NewName#Section]]
            // [[Photosynthesis|Display]] -> [[NewName|Display]]
            let folder = create_folder_doc(&[
                ("/Photosynthesis.md", "uuid-photo"),
                ("/Notes.md", "uuid-notes"),
            ]);
            set_folder_name(&folder, "Lens");
            let f0id = folder0_id();

            let notes_doc =
                create_content_doc("See [[Photosynthesis#Section]] and [[Photosynthesis|Display]]");
            index_content_into_folder("uuid-notes", &notes_doc, &folder).unwrap();
            assert_eq!(read_backlinks(&folder, "uuid-photo"), vec!["uuid-notes"]);

            let resolver = build_resolver(&[(&f0id, &folder)]);
            let mut content_docs = HashMap::new();
            content_docs.insert("uuid-notes".to_string(), &notes_doc as &Doc);

            let result = move_document(
                "uuid-photo",
                "/NewName.md",
                &folder,
                &folder,
                &[&folder],
                &["Lens"],
                &resolver,
                &content_docs,
            )
            .expect("move should succeed");

            assert_eq!(result.links_rewritten, 2);
            assert_eq!(
                read_contents(&notes_doc),
                "See [[NewName#Section]] and [[NewName|Display]]"
            );
        }

        // === Directory move tests (same basename, different path) ===
        // These test the bug: moving a file to a different directory without
        // changing the basename should still rewrite backlinks, because
        // relative wikilinks from sibling docs break.

        #[test]
        fn move_to_subfolder_rewrites_sibling_backlinks() {
            // Move /Welcome.md -> /Archive/Welcome.md (same basename, different dir)
            // /Getting Started.md has [[Welcome]] -> should become [[Archive/Welcome]]
            let folder = create_folder_doc(&[
                ("/Welcome.md", "uuid-welcome"),
                ("/Getting Started.md", "uuid-gs"),
            ]);
            set_folder_name(&folder, "Lens");
            let f0id = folder0_id();

            let gs_doc = create_content_doc("See [[Welcome]] for details");
            index_content_into_folder("uuid-gs", &gs_doc, &folder).unwrap();
            assert_eq!(read_backlinks(&folder, "uuid-welcome"), vec!["uuid-gs"]);

            let resolver = build_resolver(&[(&f0id, &folder)]);
            let mut content_docs = HashMap::new();
            content_docs.insert("uuid-gs".to_string(), &gs_doc as &Doc);

            let result = move_document(
                "uuid-welcome",
                "/Archive/Welcome.md",
                &folder,
                &folder,
                &[&folder],
                &["Lens"],
                &resolver,
                &content_docs,
            )
            .expect("move should succeed");

            assert_eq!(
                result.links_rewritten, 1,
                "sibling backlink should be rewritten when file moves to subfolder"
            );
            assert_eq!(
                read_contents(&gs_doc),
                "See [[Archive/Welcome]] for details",
                "wikilink should be updated with relative path to new location"
            );
        }

        #[test]
        fn move_to_subfolder_rewrites_nested_backlinks() {
            // Move /Welcome.md -> /Archive/Welcome.md
            // /Notes/Ideas.md has [[../Welcome]] -> should become [[../Archive/Welcome]]
            let folder = create_folder_doc(&[
                ("/Welcome.md", "uuid-welcome"),
                ("/Notes/Ideas.md", "uuid-ideas"),
                ("/Notes", "uuid-notes-folder"),
            ]);
            set_folder_name(&folder, "Lens");
            let f0id = folder0_id();

            let ideas_doc = create_content_doc("Check [[../Welcome]] for info");
            index_content_into_folder("uuid-ideas", &ideas_doc, &folder).unwrap();
            assert_eq!(read_backlinks(&folder, "uuid-welcome"), vec!["uuid-ideas"]);

            let resolver = build_resolver(&[(&f0id, &folder)]);
            let mut content_docs = HashMap::new();
            content_docs.insert("uuid-ideas".to_string(), &ideas_doc as &Doc);

            let result = move_document(
                "uuid-welcome",
                "/Archive/Welcome.md",
                &folder,
                &folder,
                &[&folder],
                &["Lens"],
                &resolver,
                &content_docs,
            )
            .expect("move should succeed");

            assert_eq!(
                result.links_rewritten, 1,
                "nested backlink should be rewritten when target moves to subfolder"
            );
            assert_eq!(
                read_contents(&ideas_doc),
                "Check [[../Archive/Welcome]] for info",
                "wikilink should use correct relative path from nested location"
            );
        }

        #[test]
        fn move_from_subfolder_to_root_rewrites_backlinks() {
            // Move /Archive/Welcome.md -> /Welcome.md
            // /Getting Started.md has [[Archive/Welcome]] -> should become [[Welcome]]
            let folder = create_folder_doc(&[
                ("/Archive/Welcome.md", "uuid-welcome"),
                ("/Archive", "uuid-archive-folder"),
                ("/Getting Started.md", "uuid-gs"),
            ]);
            set_folder_name(&folder, "Lens");
            let f0id = folder0_id();

            let gs_doc = create_content_doc("See [[Archive/Welcome]] for details");
            index_content_into_folder("uuid-gs", &gs_doc, &folder).unwrap();
            assert_eq!(read_backlinks(&folder, "uuid-welcome"), vec!["uuid-gs"]);

            let resolver = build_resolver(&[(&f0id, &folder)]);
            let mut content_docs = HashMap::new();
            content_docs.insert("uuid-gs".to_string(), &gs_doc as &Doc);

            let result = move_document(
                "uuid-welcome",
                "/Welcome.md",
                &folder,
                &folder,
                &[&folder],
                &["Lens"],
                &resolver,
                &content_docs,
            )
            .expect("move should succeed");

            assert_eq!(
                result.links_rewritten, 1,
                "backlink should be rewritten when file moves from subfolder to root"
            );
            assert_eq!(
                read_contents(&gs_doc),
                "See [[Welcome]] for details",
                "wikilink should simplify to basename when file moves to same level"
            );
        }

        #[test]
        fn cross_folder_move_same_basename_rewrites_backlinks() {
            // Move /Welcome.md from Lens -> Lens Edu (same basename, different folder)
            // /Getting Started.md in Lens has [[Welcome]] -> should become [[../Lens Edu/Welcome]]
            let folder_a = create_folder_doc(&[
                ("/Welcome.md", "uuid-welcome"),
                ("/Getting Started.md", "uuid-gs"),
            ]);
            set_folder_name(&folder_a, "Lens");
            let folder_b = create_folder_doc(&[("/Course Notes.md", "uuid-cn")]);
            set_folder_name(&folder_b, "Lens Edu");
            let f0id = folder0_id();
            let f1id = folder1_id();

            let gs_doc = create_content_doc("See [[Welcome]] for details");
            index_content_into_folders("uuid-gs", &gs_doc, &[&folder_a, &folder_b]).unwrap();
            assert_eq!(read_backlinks(&folder_a, "uuid-welcome"), vec!["uuid-gs"]);

            let resolver = build_resolver(&[(&f0id, &folder_a), (&f1id, &folder_b)]);
            let mut content_docs = HashMap::new();
            content_docs.insert("uuid-gs".to_string(), &gs_doc as &Doc);

            let result = move_document(
                "uuid-welcome",
                "/Welcome.md",
                &folder_a,
                &folder_b, // cross-folder
                &[&folder_a, &folder_b],
                &["Lens", "Lens Edu"],
                &resolver,
                &content_docs,
            )
            .expect("move should succeed");

            assert_eq!(
                result.links_rewritten, 1,
                "backlink should be rewritten for cross-folder move even with same basename"
            );
            // From /Lens/Getting Started.md, [[../Lens Edu/Welcome]] resolves to /Lens Edu/Welcome.md
            assert_eq!(
                read_contents(&gs_doc),
                "See [[../Lens Edu/Welcome]] for details",
                "wikilink should use cross-folder relative path"
            );
        }

        #[test]
        fn cross_folder_move_transfers_backlink_target_entry() {
            // uuid-gs links to uuid-welcome, creating backlinks_v0[uuid-welcome] = [uuid-gs] on folder_a.
            // Move uuid-welcome from folder_a to folder_b.
            // After: folder_a's backlinks_v0 should NOT have uuid-welcome key.
            //        folder_b's backlinks_v0 SHOULD have uuid-welcome with [uuid-gs].
            let folder_a = create_folder_doc(&[
                ("/Welcome.md", "uuid-welcome"),
                ("/Getting Started.md", "uuid-gs"),
            ]);
            set_folder_name(&folder_a, "Lens");
            let folder_b = create_folder_doc(&[("/Course Notes.md", "uuid-cn")]);
            set_folder_name(&folder_b, "Lens Edu");
            let f0id = folder0_id();
            let f1id = folder1_id();

            let gs_doc = create_content_doc("See [[Welcome]] for details");
            index_content_into_folders("uuid-gs", &gs_doc, &[&folder_a, &folder_b]).unwrap();
            assert_eq!(read_backlinks(&folder_a, "uuid-welcome"), vec!["uuid-gs"]);
            assert!(read_backlinks(&folder_b, "uuid-welcome").is_empty());

            let resolver = build_resolver(&[(&f0id, &folder_a), (&f1id, &folder_b)]);
            let mut content_docs = HashMap::new();
            content_docs.insert("uuid-gs".to_string(), &gs_doc as &Doc);

            let _result = move_document(
                "uuid-welcome",
                "/Welcome.md",
                &folder_a,
                &folder_b,
                &[&folder_a, &folder_b],
                &["Lens", "Lens Edu"],
                &resolver,
                &content_docs,
            )
            .expect("move should succeed");

            // Source folder's backlinks_v0 must NOT have the moved doc's key
            assert!(
                read_backlinks(&folder_a, "uuid-welcome").is_empty(),
                "source folder's backlinks_v0 should not have entry for moved doc"
            );
            // Target folder should have the transferred entry
            assert_eq!(
                read_backlinks(&folder_b, "uuid-welcome"),
                vec!["uuid-gs"],
                "target folder's backlinks_v0 should have the transferred entry"
            );
        }

        #[test]
        fn directory_move_preserves_anchors_and_aliases() {
            // Move /Welcome.md -> /Archive/Welcome.md
            // Notes.md has [[Welcome#Features]] and [[Welcome|Home]] ->
            //   should become [[Archive/Welcome#Features]] and [[Archive/Welcome|Home]]
            let folder =
                create_folder_doc(&[("/Welcome.md", "uuid-welcome"), ("/Notes.md", "uuid-notes")]);
            set_folder_name(&folder, "Lens");
            let f0id = folder0_id();

            let notes_doc = create_content_doc("See [[Welcome#Features]] and [[Welcome|Home]]");
            index_content_into_folder("uuid-notes", &notes_doc, &folder).unwrap();
            assert_eq!(read_backlinks(&folder, "uuid-welcome"), vec!["uuid-notes"]);

            let resolver = build_resolver(&[(&f0id, &folder)]);
            let mut content_docs = HashMap::new();
            content_docs.insert("uuid-notes".to_string(), &notes_doc as &Doc);

            let result = move_document(
                "uuid-welcome",
                "/Archive/Welcome.md",
                &folder,
                &folder,
                &[&folder],
                &["Lens"],
                &resolver,
                &content_docs,
            )
            .expect("move should succeed");

            assert_eq!(
                result.links_rewritten, 2,
                "both anchor and alias links should be rewritten"
            );
            assert_eq!(
                read_contents(&notes_doc),
                "See [[Archive/Welcome#Features]] and [[Archive/Welcome|Home]]",
                "anchors and aliases should be preserved with updated path"
            );
        }

        #[test]
        fn directory_move_only_rewrites_links_to_moved_file() {
            // Two files with same basename: /Welcome.md and /Notes/Welcome.md
            // /Getting Started.md has [[Welcome]] pointing to /Welcome.md (relative sibling)
            // /Notes/Ideas.md has [[Welcome]] pointing to /Notes/Welcome.md (relative sibling)
            // Move /Welcome.md -> /Archive/Welcome.md
            // Only /Getting Started.md should be rewritten (its link breaks)
            // /Notes/Ideas.md should NOT be rewritten (its link still points to /Notes/Welcome.md)
            let folder = create_folder_doc(&[
                ("/Welcome.md", "uuid-welcome"),
                ("/Notes/Welcome.md", "uuid-notes-welcome"),
                ("/Getting Started.md", "uuid-gs"),
                ("/Notes/Ideas.md", "uuid-ideas"),
                ("/Notes", "uuid-notes-folder"),
            ]);
            set_folder_name(&folder, "Lens");
            let f0id = folder0_id();

            let gs_doc = create_content_doc("See [[Welcome]] for details");
            let ideas_doc = create_content_doc("Check [[Welcome]] for info");
            index_content_into_folder("uuid-gs", &gs_doc, &folder).unwrap();
            index_content_into_folder("uuid-ideas", &ideas_doc, &folder).unwrap();

            // uuid-welcome should have uuid-gs as backlinker (relative sibling)
            assert_eq!(read_backlinks(&folder, "uuid-welcome"), vec!["uuid-gs"]);
            // uuid-notes-welcome should have uuid-ideas as backlinker (relative sibling)
            assert_eq!(
                read_backlinks(&folder, "uuid-notes-welcome"),
                vec!["uuid-ideas"]
            );

            let resolver = build_resolver(&[(&f0id, &folder)]);
            let mut content_docs = HashMap::new();
            content_docs.insert("uuid-gs".to_string(), &gs_doc as &Doc);
            content_docs.insert("uuid-ideas".to_string(), &ideas_doc as &Doc);

            let result = move_document(
                "uuid-welcome",
                "/Archive/Welcome.md",
                &folder,
                &folder,
                &[&folder],
                &["Lens"],
                &resolver,
                &content_docs,
            )
            .expect("move should succeed");

            // Only Getting Started.md's link should be rewritten
            assert_eq!(
                result.links_rewritten, 1,
                "only the link that pointed to the moved file should be rewritten"
            );
            assert_eq!(
                read_contents(&gs_doc),
                "See [[Archive/Welcome]] for details",
                "link to moved file should be updated"
            );
            // Ideas.md's link points to /Notes/Welcome.md (unchanged)
            assert_eq!(
                read_contents(&ideas_doc),
                "Check [[Welcome]] for info",
                "link to unmoved file should be unchanged"
            );
        }

        // === Outgoing link rewriting tests ===
        // When a document is moved, its own wikilinks (outgoing) that use
        // path-qualified names may break because they resolve relative to
        // the source's directory. These tests verify that move_document()
        // rewrites outgoing links in the moved document itself.

        #[test]
        fn move_rewrites_outgoing_path_qualified_link() {
            // /Welcome.md has [[Notes/Ideas]] (resolves to /Notes/Ideas.md from /)
            // Move /Welcome.md -> /Archive/Welcome.md
            // From /Archive/, [[Notes/Ideas]] resolves to /Archive/Notes/Ideas.md (wrong)
            // Should become [[../Notes/Ideas]] (resolves to /Notes/Ideas.md from /Archive/)
            let folder = create_folder_doc(&[
                ("/Welcome.md", "uuid-welcome"),
                ("/Notes/Ideas.md", "uuid-ideas"),
                ("/Notes", "uuid-notes-folder"),
                ("/Archive", "uuid-archive-folder"),
            ]);
            set_folder_name(&folder, "Lens");
            let f0id = folder0_id();

            let welcome_doc = create_content_doc("Check out [[Notes/Ideas]] for inspiration");
            index_content_into_folder("uuid-welcome", &welcome_doc, &folder).unwrap();
            assert_eq!(read_backlinks(&folder, "uuid-ideas"), vec!["uuid-welcome"]);

            let resolver = build_resolver(&[(&f0id, &folder)]);
            let mut content_docs = HashMap::new();
            content_docs.insert("uuid-welcome".to_string(), &welcome_doc as &Doc);

            let result = move_document(
                "uuid-welcome",
                "/Archive/Welcome.md",
                &folder,
                &folder,
                &[&folder],
                &["Lens"],
                &resolver,
                &content_docs,
            )
            .expect("move should succeed");

            assert!(
                result.links_rewritten > 0,
                "outgoing path-qualified link should be rewritten"
            );
            assert_eq!(
                read_contents(&welcome_doc),
                "Check out [[../Notes/Ideas]] for inspiration",
                "path-qualified outgoing link should be updated for new location"
            );
        }

        #[test]
        fn move_does_not_rewrite_unresolvable_outgoing_link() {
            // /Welcome.md has [[Nonexistent Page]] (doesn't resolve to any entry)
            // Move /Welcome.md -> /Archive/Welcome.md
            // Since the link doesn't resolve, it should be left unchanged
            let folder = create_folder_doc(&[
                ("/Welcome.md", "uuid-welcome"),
                ("/Archive", "uuid-archive-folder"),
            ]);
            set_folder_name(&folder, "Lens");
            let f0id = folder0_id();

            let welcome_doc = create_content_doc("See [[Nonexistent Page]] first");
            index_content_into_folder("uuid-welcome", &welcome_doc, &folder).unwrap();

            let resolver = build_resolver(&[(&f0id, &folder)]);
            let mut content_docs = HashMap::new();
            content_docs.insert("uuid-welcome".to_string(), &welcome_doc as &Doc);

            let _result = move_document(
                "uuid-welcome",
                "/Archive/Welcome.md",
                &folder,
                &folder,
                &[&folder],
                &["Lens"],
                &resolver,
                &content_docs,
            )
            .expect("move should succeed");

            assert_eq!(
                read_contents(&welcome_doc),
                "See [[Nonexistent Page]] first",
                "unresolvable link should not be rewritten"
            );
        }

        #[test]
        fn move_rewrites_outgoing_relative_parent_link() {
            // /Notes/Ideas.md has [[../Welcome]] (resolves to /Welcome.md)
            // Move /Notes/Ideas.md -> /Ideas.md (to root)
            // From /, [[../Welcome]] would resolve to /../Welcome.md (broken)
            // Should become [[Welcome]] (resolves to /Welcome.md from /)
            let folder = create_folder_doc(&[
                ("/Notes/Ideas.md", "uuid-ideas"),
                ("/Notes", "uuid-notes-folder"),
                ("/Welcome.md", "uuid-welcome"),
            ]);
            set_folder_name(&folder, "Lens");
            let f0id = folder0_id();

            let ideas_doc = create_content_doc("Return to [[../Welcome]]");
            index_content_into_folder("uuid-ideas", &ideas_doc, &folder).unwrap();
            assert_eq!(read_backlinks(&folder, "uuid-welcome"), vec!["uuid-ideas"]);

            let resolver = build_resolver(&[(&f0id, &folder)]);
            let mut content_docs = HashMap::new();
            content_docs.insert("uuid-ideas".to_string(), &ideas_doc as &Doc);

            let result = move_document(
                "uuid-ideas",
                "/Ideas.md",
                &folder,
                &folder,
                &[&folder],
                &["Lens"],
                &resolver,
                &content_docs,
            )
            .expect("move should succeed");

            assert!(
                result.links_rewritten > 0,
                "outgoing relative parent link should be rewritten"
            );
            assert_eq!(
                read_contents(&ideas_doc),
                "Return to [[Welcome]]",
                "relative parent link should simplify when moved to same level as target"
            );
        }

        #[test]
        fn move_rewrites_outgoing_and_incoming_links() {
            // Setup: /Welcome.md links to [[Notes/Ideas]] (outgoing)
            //        /Getting Started.md links to [[Welcome]] (incoming backlink)
            // Move /Welcome.md -> /Archive/Welcome.md
            // Both should be rewritten:
            //   Welcome's [[Notes/Ideas]] -> [[../Notes/Ideas]] (outgoing)
            //   Getting Started's [[Welcome]] -> [[Archive/Welcome]] (incoming)
            let folder = create_folder_doc(&[
                ("/Welcome.md", "uuid-welcome"),
                ("/Notes/Ideas.md", "uuid-ideas"),
                ("/Notes", "uuid-notes-folder"),
                ("/Getting Started.md", "uuid-gs"),
                ("/Archive", "uuid-archive-folder"),
            ]);
            set_folder_name(&folder, "Lens");
            let f0id = folder0_id();

            let welcome_doc = create_content_doc("Check [[Notes/Ideas]]");
            let gs_doc = create_content_doc("See [[Welcome]] for details");
            index_content_into_folder("uuid-welcome", &welcome_doc, &folder).unwrap();
            index_content_into_folder("uuid-gs", &gs_doc, &folder).unwrap();
            assert_eq!(read_backlinks(&folder, "uuid-ideas"), vec!["uuid-welcome"]);
            assert_eq!(read_backlinks(&folder, "uuid-welcome"), vec!["uuid-gs"]);

            let resolver = build_resolver(&[(&f0id, &folder)]);
            let mut content_docs = HashMap::new();
            content_docs.insert("uuid-welcome".to_string(), &welcome_doc as &Doc);
            content_docs.insert("uuid-gs".to_string(), &gs_doc as &Doc);

            let result = move_document(
                "uuid-welcome",
                "/Archive/Welcome.md",
                &folder,
                &folder,
                &[&folder],
                &["Lens"],
                &resolver,
                &content_docs,
            )
            .expect("move should succeed");

            // 1 incoming (Getting Started) + 1 outgoing (Welcome's own link)
            assert_eq!(
                result.links_rewritten, 2,
                "should rewrite both incoming backlinks and outgoing links"
            );
            assert_eq!(
                read_contents(&welcome_doc),
                "Check [[../Notes/Ideas]]",
                "outgoing link should be updated for new location"
            );
            assert_eq!(
                read_contents(&gs_doc),
                "See [[Archive/Welcome]] for details",
                "incoming backlink should be updated"
            );
        }

        // A move changes where a link points, not how it is written: a link
        // written with ".md" keeps it, one without stays without.
        #[test]
        fn move_keeps_the_extension_a_link_is_written_with() {
            let folder =
                create_folder_doc(&[("/notes/Old.md", "uuid-old"), ("/Index.md", "uuid-index")]);
            set_folder_name(&folder, "Lens");
            let f0id = folder0_id();
            let index = create_content_doc("[[notes/Old]], [[notes/Old.md|Old]], [[notes/Old.MD]]");
            index_content_into_folder("uuid-index", &index, &folder).unwrap();

            let resolver = build_resolver(&[(&f0id, &folder)]);
            let mut content_docs = HashMap::new();
            content_docs.insert("uuid-index".to_string(), &index as &Doc);

            let result = move_document(
                "uuid-old",
                "/archive/New.md",
                &folder,
                &folder,
                &[&folder],
                &["Lens"],
                &resolver,
                &content_docs,
            )
            .expect("move should succeed");

            assert_eq!(result.links_rewritten, 3);
            assert_eq!(
                read_contents(&index),
                "[[archive/New]], [[archive/New.md|Old]], [[archive/New.MD]]"
            );
        }

        // [[x.md]] never finds an HTML page, so turning x.md into x.html
        // drops the ".md" a link was written with.
        #[test]
        fn move_md_to_html_drops_a_written_md_extension() {
            let folder = create_folder_doc(&[
                ("/widgets/rings.md", "uuid-rings"),
                ("/lenses/Intro.md", "uuid-intro"),
            ]);
            set_folder_name(&folder, "Lens Edu");
            let f0id = folder0_id();
            let lens = create_content_doc("source:: [[../widgets/rings.md]]");
            index_content_into_folder("uuid-intro", &lens, &folder).unwrap();

            let resolver = build_resolver(&[(&f0id, &folder)]);
            let mut content_docs = HashMap::new();
            content_docs.insert("uuid-intro".to_string(), &lens as &Doc);

            let result = move_document(
                "uuid-rings",
                "/widgets/rings.html",
                &folder,
                &folder,
                &[&folder],
                &["Lens Edu"],
                &resolver,
                &content_docs,
            )
            .expect("move should succeed");

            assert_eq!(result.links_rewritten, 1);
            assert_eq!(read_contents(&lens), "source:: [[../widgets/rings]]");
        }

        // A moved document's own links keep their ".html" too, and a rename
        // that leaves them pointing at the same place leaves them alone.
        #[test]
        fn move_keeps_html_extension_in_outgoing_links() {
            let folder = create_folder_doc_with_html(&[
                ("/lenses/Intro.md", "uuid-intro"),
                ("/widgets/rings.html", "uuid-rings"),
            ]);
            set_folder_name(&folder, "Lens Edu");
            let f0id = folder0_id();
            let text = "[[../widgets/rings.html]] and [[../widgets/rings|Rings]]";
            let lens = create_content_doc(text);
            index_content_into_folder("uuid-intro", &lens, &folder).unwrap();
            assert_eq!(read_backlinks(&folder, "uuid-rings"), vec!["uuid-intro"]);

            let resolver = build_resolver(&[(&f0id, &folder)]);
            let mut content_docs = HashMap::new();
            content_docs.insert("uuid-intro".to_string(), &lens as &Doc);
            let move_lens = |new_path: &str| {
                move_document(
                    "uuid-intro",
                    new_path,
                    &folder,
                    &folder,
                    &[&folder],
                    &["Lens Edu"],
                    &resolver,
                    &content_docs,
                )
                .expect("move should succeed")
            };

            assert_eq!(move_lens("/lenses/Renamed.md").links_rewritten, 0);
            assert_eq!(read_contents(&lens), text);

            assert_eq!(move_lens("/lenses/sub/Renamed.md").links_rewritten, 2);
            assert_eq!(
                read_contents(&lens),
                "[[../../widgets/rings.html]] and [[../../widgets/rings|Rings]]"
            );
        }
    }

    #[test]
    fn compute_backlink_targets_groups_by_folder() {
        // Two folders: Lens has Notes and Ideas, Edu has Welcome
        let entries = vec![
            VirtualEntry {
                virtual_path: "/Lens/Notes.md".to_string(),
                entry_type: "markdown".to_string(),
                id: "uuid-notes".to_string(),
                folder_idx: 0,
            },
            VirtualEntry {
                virtual_path: "/Lens/Ideas.md".to_string(),
                entry_type: "markdown".to_string(),
                id: "uuid-ideas".to_string(),
                folder_idx: 0,
            },
            VirtualEntry {
                virtual_path: "/Edu/Welcome.md".to_string(),
                entry_type: "markdown".to_string(),
                id: "uuid-welcome".to_string(),
                folder_idx: 1,
            },
        ];

        let link_names = vec!["Ideas".to_string(), "../Edu/Welcome".to_string()];
        let targets = compute_backlink_targets(
            "uuid-notes",
            &link_names,
            &entries,
            2, // 2 folders
        );

        assert_eq!(targets.len(), 2);
        // Folder 0 (Lens): Ideas resolved (relative match within same folder)
        assert!(targets[0].contains("uuid-ideas"));
        assert_eq!(targets[0].len(), 1);
        // Folder 1 (Edu): Welcome resolved (relative path crosses folders)
        assert!(targets[1].contains("uuid-welcome"));
        assert_eq!(targets[1].len(), 1);
    }

    #[test]
    fn compute_backlink_targets_empty_links() {
        let entries = vec![VirtualEntry {
            virtual_path: "/Lens/Notes.md".to_string(),
            entry_type: "markdown".to_string(),
            id: "uuid-notes".to_string(),
            folder_idx: 0,
        }];

        let targets = compute_backlink_targets("uuid-notes", &[], &entries, 1);
        assert_eq!(targets.len(), 1);
        assert!(targets[0].is_empty());
    }

    // === apply_backlink_diff tests ===

    #[test]
    fn apply_backlink_diff_adds_new_targets() {
        let folder_doc =
            create_folder_doc(&[("/Notes.md", "uuid-notes"), ("/Ideas.md", "uuid-ideas")]);

        let mut targets = HashSet::new();
        targets.insert("uuid-ideas".to_string());

        apply_backlink_diff(&folder_doc, "uuid-notes", &targets);

        let backlinks = read_backlinks(&folder_doc, "uuid-ideas");
        assert_eq!(backlinks, vec!["uuid-notes"]);
    }

    #[test]
    fn apply_backlink_diff_removes_stale_targets() {
        let folder_doc = create_folder_doc(&[
            ("/Notes.md", "uuid-notes"),
            ("/Ideas.md", "uuid-ideas"),
            ("/Other.md", "uuid-other"),
        ]);

        // First: add backlinks to both Ideas and Other
        let mut targets1 = HashSet::new();
        targets1.insert("uuid-ideas".to_string());
        targets1.insert("uuid-other".to_string());
        apply_backlink_diff(&folder_doc, "uuid-notes", &targets1);

        assert_eq!(
            read_backlinks(&folder_doc, "uuid-ideas"),
            vec!["uuid-notes"]
        );
        assert_eq!(
            read_backlinks(&folder_doc, "uuid-other"),
            vec!["uuid-notes"]
        );

        // Second: remove Other, keep Ideas
        let mut targets2 = HashSet::new();
        targets2.insert("uuid-ideas".to_string());
        apply_backlink_diff(&folder_doc, "uuid-notes", &targets2);

        assert_eq!(
            read_backlinks(&folder_doc, "uuid-ideas"),
            vec!["uuid-notes"]
        );
        assert!(read_backlinks(&folder_doc, "uuid-other").is_empty());
    }

    #[test]
    fn apply_backlink_diff_preserves_other_sources() {
        let folder_doc = create_folder_doc(&[
            ("/Notes.md", "uuid-notes"),
            ("/Projects.md", "uuid-projects"),
            ("/Ideas.md", "uuid-ideas"),
        ]);

        // Two sources link to Ideas
        let mut targets_notes = HashSet::new();
        targets_notes.insert("uuid-ideas".to_string());
        apply_backlink_diff(&folder_doc, "uuid-notes", &targets_notes);

        let mut targets_projects = HashSet::new();
        targets_projects.insert("uuid-ideas".to_string());
        apply_backlink_diff(&folder_doc, "uuid-projects", &targets_projects);

        let mut backlinks = read_backlinks(&folder_doc, "uuid-ideas");
        backlinks.sort();
        assert_eq!(backlinks, vec!["uuid-notes", "uuid-projects"]);

        // Remove Notes' link — Projects should remain
        apply_backlink_diff(&folder_doc, "uuid-notes", &HashSet::new());

        let backlinks = read_backlinks(&folder_doc, "uuid-ideas");
        assert_eq!(backlinks, vec!["uuid-projects"]);
    }

    #[tokio::test]
    async fn index_document_with_dashmap_and_awareness() {
        use crate::doc_sync::DocWithSyncKv;

        let relay_id = "cb696037-0f72-4e93-8717-4e433129d789";
        let folder_uuid = "b0000001-0000-4000-8000-000000000001";
        let notes_uuid = "a0000001-0000-4000-8000-000000000001";
        let ideas_uuid = "a0000002-0000-4000-8000-000000000002";

        let folder_id = format!("{}-{}", relay_id, folder_uuid);
        let content_id = format!("{}-{}", relay_id, notes_uuid);

        // Create DocWithSyncKv instances (store: None = in-memory only)
        let folder_dswk = DocWithSyncKv::new(&folder_id, None, || {}, None)
            .await
            .unwrap();
        let content_dswk = DocWithSyncKv::new(&content_id, None, || {}, None)
            .await
            .unwrap();

        // Populate folder doc with filemeta
        {
            let awareness = folder_dswk.awareness();
            let guard = awareness.write().unwrap();
            let mut txn = guard.doc.transact_mut();
            let filemeta = txn.get_or_insert_map("filemeta_v0");
            let mut notes_meta = HashMap::new();
            notes_meta.insert("id".to_string(), Any::String(notes_uuid.into()));
            notes_meta.insert("type".to_string(), Any::String("markdown".into()));
            filemeta.insert(&mut txn, "/Notes.md", Any::Map(notes_meta.into()));
            let mut ideas_meta = HashMap::new();
            ideas_meta.insert("id".to_string(), Any::String(ideas_uuid.into()));
            ideas_meta.insert("type".to_string(), Any::String("markdown".into()));
            filemeta.insert(&mut txn, "/Ideas.md", Any::Map(ideas_meta.into()));
            let config = txn.get_or_insert_map("folder_config");
            config.insert(&mut txn, "name", Any::String("Lens".into()));
        }

        // Populate content doc with wikilinks
        {
            let awareness = content_dswk.awareness();
            let guard = awareness.write().unwrap();
            let mut txn = guard.doc.transact_mut();
            let text = txn.get_or_insert_text("contents");
            text.insert(&mut txn, 0, "See [[Ideas]] for more");
        }

        // Insert into DashMap
        let docs: DashMap<String, DocWithSyncKv> = DashMap::new();
        docs.insert(folder_id.clone(), folder_dswk);
        docs.insert(content_id.clone(), content_dswk);

        // Call index_document
        let (indexer, _rx) = LinkIndexer::new();
        let folder_doc_ids = vec![folder_id.clone()];
        let result = indexer.index_document(&content_id, &docs, &folder_doc_ids);
        assert!(result.is_ok(), "index_document failed: {:?}", result.err());

        // Verify backlinks written through awareness lock path
        let folder_ref = docs.get(&folder_id).unwrap();
        let awareness = folder_ref.awareness();
        let guard = awareness.read().unwrap();
        let txn = guard.doc.transact();
        let backlinks = txn
            .get_map("backlinks_v0")
            .expect("backlinks_v0 should exist");
        let ideas_backlinks = read_backlinks_array(&backlinks, &txn, ideas_uuid);
        assert_eq!(ideas_backlinks, vec![notes_uuid]);
    }

    // Prevents: an edit waiting behind a whole folder. Adding a file (an
    // image dropped into a page) re-queues every loaded doc of the folder,
    // 10k in production at ~0.1 s each, and the page that embeds the image
    // came after all of them: for many minutes it was missing from the
    // image's backlinks, so a rename left its embed and a delete did not
    // name it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_edit_goes_before_the_docs_a_folder_change_requeued() {
        use crate::doc_resolver::DocumentResolver;
        use crate::doc_sync::DocWithSyncKv;

        const OTHERS: usize = 80;
        const STEP: Duration = Duration::from_millis(100);
        let relay_id = "cb696037-0f72-4e93-8717-4e433129d789";
        let folder_id = format!("{relay_id}-b0000002-0000-4000-8000-000000000002");
        let page_uuid = "a0000002-0000-4000-8000-000000000000";
        let page_id = format!("{relay_id}-{page_uuid}");
        let pic_uuid = "c0000002-0000-4000-8000-000000000000";
        let other_uuid = |i: usize| format!("a0000002-0000-4000-8000-{:012}", i + 1);

        type Awareness = Arc<RwLock<crate::sync::awareness::Awareness>>;
        fn put(awareness: &Awareness, path: &str, id: &str, kind: &str) {
            let guard = awareness.write().unwrap();
            let mut txn = guard.doc.transact_mut();
            let filemeta = txn.get_or_insert_map("filemeta_v0");
            let mut meta = HashMap::new();
            meta.insert("id".to_string(), Any::String(id.into()));
            meta.insert("type".to_string(), Any::String(kind.into()));
            filemeta.insert(&mut txn, path, Any::Map(meta.into()));
        }
        async fn content(doc_id: &str, text: &str) -> DocWithSyncKv {
            let doc = DocWithSyncKv::new(doc_id, None, || {}, None).await.unwrap();
            {
                let awareness = doc.awareness();
                let guard = awareness.write().unwrap();
                let mut txn = guard.doc.transact_mut();
                txn.get_or_insert_text("contents").insert(&mut txn, 0, text);
            }
            doc
        }

        let folder = DocWithSyncKv::new(&folder_id, None, || {}, None)
            .await
            .unwrap();
        let folder_awareness = folder.awareness();
        set_folder_name(&folder_awareness.read().unwrap().doc, "Lens Edu");
        put(&folder_awareness, "/scratch/page.md", page_uuid, "markdown");
        let docs: Arc<DashMap<String, DocWithSyncKv>> = Arc::new(DashMap::new());
        for i in 0..OTHERS {
            let uuid = other_uuid(i);
            put(
                &folder_awareness,
                &format!("/Lenses/L{i}.md"),
                &uuid,
                "markdown",
            );
            let doc_id = format!("{relay_id}-{uuid}");
            docs.insert(doc_id.clone(), content(&doc_id, "No links.").await);
        }
        docs.insert(folder_id.clone(), folder);

        let (indexer, mut rx) = LinkIndexer::new();
        let indexer = Arc::new(indexer);
        indexer.seed_filemeta_cache(&docs);
        *indexer.worker_index_hook.lock().unwrap() = Some(Box::new(|| std::thread::sleep(STEP)));
        let worker = {
            let (indexer, docs) = (indexer.clone(), docs.clone());
            tokio::spawn(async move {
                indexer
                    .run_worker(&mut rx, docs, Arc::new(DocumentResolver::new()))
                    .await
            })
        };

        // The image lands in the folder: the worker re-queues every loaded doc.
        put(&folder_awareness, "/attachments/pic.png", pic_uuid, "image");
        indexer.queue_document_update_with_lease(&folder_id, None);
        // Their debounce over, the worker is part-way through them.
        tokio::time::sleep(DEBOUNCE_DURATION + Duration::from_millis(500)).await;
        assert!(indexer.pending_len() > OTHERS / 2);

        // The page is opened and embeds the image.
        docs.insert(
            page_id.clone(),
            content(&page_id, "![[attachments/pic.png]]").await,
        );
        let lease = docs.get(&page_id).map(|doc| doc.awareness());
        indexer.queue_document_update_with_lease(&page_id, lease);
        let edited = Instant::now();

        let pic_backlinks = || {
            let awareness = docs.get(&folder_id).unwrap().awareness();
            let guard = awareness.read().unwrap();
            read_backlinks(&guard.doc, pic_uuid)
        };
        while pic_backlinks().is_empty() {
            assert!(
                edited.elapsed() < DEBOUNCE_DURATION + Duration::from_secs(2),
                "the page's backlink should not wait for the {} re-queued docs ({} left)",
                OTHERS,
                indexer.pending_len()
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(pic_backlinks(), vec![page_uuid]);
        assert!(indexer.pending_len() > 0, "the re-queued docs come after");

        // They are all still indexed.
        tokio::time::timeout(Duration::from_secs(60), async {
            while indexer.pending_len() > 0 {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("the worker should get through the re-queued docs");
        worker.abort();
    }

    // Prevents: the startup reindex, which runs while the worker is live,
    // stalling it. With a std mutex as `step_lock` the worker parked its
    // runtime thread (prod has two) for as long as a reindex step ran, and
    // the reindex loop re-took the lock before the woken worker could, so an
    // edit made during the reindex could wait out the whole of it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn worker_waits_for_a_reindex_step_without_blocking_the_runtime_and_goes_next() {
        use crate::doc_resolver::DocumentResolver;
        use crate::doc_sync::DocWithSyncKv;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        let relay_id = "cb696037-0f72-4e93-8717-4e433129d789";
        let folder_id = format!("{relay_id}-b0000001-0000-4000-8000-000000000001");
        let content_uuid = "a0000001-0000-4000-8000-000000000001";
        let content_id = format!("{relay_id}-{content_uuid}");

        let folder = DocWithSyncKv::new(&folder_id, None, || {}, None)
            .await
            .unwrap();
        {
            let awareness = folder.awareness();
            let guard = awareness.write().unwrap();
            let mut txn = guard.doc.transact_mut();
            let filemeta = txn.get_or_insert_map("filemeta_v0");
            let mut meta = HashMap::new();
            meta.insert("id".to_string(), Any::String(content_uuid.into()));
            meta.insert("type".to_string(), Any::String("markdown".into()));
            filemeta.insert(&mut txn, "/Notes.md", Any::Map(meta.into()));
        }
        let content = DocWithSyncKv::new(&content_id, None, || {}, None)
            .await
            .unwrap();
        {
            let awareness = content.awareness();
            let guard = awareness.write().unwrap();
            let mut txn = guard.doc.transact_mut();
            let text = txn.get_or_insert_text("contents");
            text.insert(&mut txn, 0, "No links.");
        }
        let docs: Arc<DashMap<String, DocWithSyncKv>> = Arc::new(DashMap::new());
        docs.insert(folder_id.clone(), folder);
        docs.insert(content_id, content);

        let (indexer, mut rx) = LinkIndexer::new();
        let indexer = Arc::new(indexer);
        indexer.seed_filemeta_cache(&docs);

        // The reindex stops inside its first step, holding `step_lock`, until
        // told to go on. At its second step it notes whether the worker's
        // item is still queued.
        let (in_step_tx, mut in_step_rx) = tokio::sync::mpsc::unbounded_channel();
        let (go_tx, go_rx) = std::sync::mpsc::channel::<()>();
        let pending_at_second_step = Arc::new(AtomicBool::new(true));
        {
            let steps = AtomicUsize::new(0);
            let pending = indexer.pending.clone();
            let folder_id = folder_id.clone();
            let pending_at_second_step = pending_at_second_step.clone();
            *indexer.reindex_step_hook.lock().unwrap() = Some(Box::new(move || {
                match steps.fetch_add(1, Ordering::SeqCst) {
                    0 => {
                        in_step_tx.send(()).unwrap();
                        go_rx.recv().unwrap();
                    }
                    1 => pending_at_second_step
                        .store(pending.contains_key(&folder_id), Ordering::SeqCst),
                    _ => {}
                }
            }));
        }
        let reindex = {
            let (indexer, docs) = (indexer.clone(), docs.clone());
            tokio::task::spawn_blocking(move || {
                indexer.reindex_backlinks(&docs, &ReindexProgress::new(), || false)
            })
        };
        tokio::time::timeout(Duration::from_secs(5), in_step_rx.recv())
            .await
            .expect("the reindex should reach its first step");

        // A folder update arrives mid-step (folder docs skip the debounce).
        indexer.queue_document_update_with_lease(&folder_id, None);
        let worker = {
            let (indexer, docs) = (indexer.clone(), docs.clone());
            tokio::spawn(async move {
                indexer
                    .run_worker(&mut rx, docs, Arc::new(DocumentResolver::new()))
                    .await
            })
        };
        // The runtime's only worker thread ran the worker up to the lock and
        // must be free again: a task spawned after it still runs. Waited for
        // with a std timeout on this (non-runtime) thread, because a blocked
        // worker thread stops the runtime's timers too.
        let (ran_tx, ran_rx) = std::sync::mpsc::channel::<()>();
        tokio::spawn(async move {
            let _ = ran_tx.send(());
        });
        ran_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("the worker must not block the runtime while a reindex step runs");
        assert!(
            indexer.has_pending(&folder_id),
            "the worker cannot have run: the reindex step still holds the lock"
        );

        go_tx.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(5), reindex)
            .await
            .expect("the reindex should finish")
            .unwrap();
        assert!(
            !pending_at_second_step.load(Ordering::SeqCst),
            "the waiting worker goes before the reindex's next step"
        );
        worker.abort();
    }

    // --- The startup reindex against renames the worker has not applied yet ---

    const RX_RELAY: &str = "cb696037-0f72-4e93-8717-4e433129d789";
    const RX_TARGET: &str = "a0000001-0000-4000-8000-000000000001";
    const RX_SOURCE: &str = "a0000002-0000-4000-8000-000000000002";

    /// A folder "Lens" with `/Old.md` (the target) and `/X.md`, whose text is
    /// "See [[Old]].", with the backlink Old <- X already indexed and the
    /// filemeta baseline seeded: the state right after a restart.
    /// Returns (docs, indexer, worker receiver, folder id, X's doc id).
    async fn reindex_fixture() -> (
        Arc<DashMap<String, DocWithSyncKv>>,
        LinkIndexer,
        mpsc::Receiver<String>,
        String,
        String,
    ) {
        let folder_id = format!("{RX_RELAY}-b0000001-0000-4000-8000-000000000001");
        let source_id = format!("{RX_RELAY}-{RX_SOURCE}");
        let docs: Arc<DashMap<String, DocWithSyncKv>> = Arc::new(DashMap::new());

        let folder = DocWithSyncKv::new(&folder_id, None, || {}, None)
            .await
            .unwrap();
        {
            let awareness = folder.awareness();
            let guard = awareness.write().unwrap();
            let mut txn = guard.doc.transact_mut();
            let filemeta = txn.get_or_insert_map("filemeta_v0");
            for (path, uuid) in [("/Old.md", RX_TARGET), ("/X.md", RX_SOURCE)] {
                let mut meta = HashMap::new();
                meta.insert("id".to_string(), Any::String(uuid.into()));
                meta.insert("type".to_string(), Any::String("markdown".into()));
                filemeta.insert(&mut txn, path, Any::Map(meta.into()));
            }
            let config = txn.get_or_insert_map("folder_config");
            config.insert(&mut txn, "name", Any::String("Lens".into()));
        }
        docs.insert(folder_id.clone(), folder);
        for (uuid, text) in [(RX_TARGET, "The target."), (RX_SOURCE, "See [[Old]].")] {
            let id = format!("{RX_RELAY}-{uuid}");
            let doc = DocWithSyncKv::new(&id, None, || {}, None).await.unwrap();
            {
                let awareness = doc.awareness();
                let guard = awareness.write().unwrap();
                let mut txn = guard.doc.transact_mut();
                let contents = txn.get_or_insert_text("contents");
                contents.insert(&mut txn, 0, text);
            }
            docs.insert(id, doc);
        }

        let (indexer, rx) = LinkIndexer::new();
        indexer.seed_filemeta_cache(&docs);
        indexer
            .index_document(&source_id, &docs, &find_all_folder_docs(&docs))
            .unwrap();
        (docs, indexer, rx, folder_id, source_id)
    }

    /// What a client's rename of the target syncs: same uuid, new path. The
    /// update callback queues the folder under the same write lock.
    fn rename_target(
        docs: &DashMap<String, DocWithSyncKv>,
        indexer: &LinkIndexer,
        folder_id: &str,
        to: &str,
    ) {
        let awareness = docs.get(folder_id).unwrap().awareness();
        let guard = awareness.write().unwrap();
        let mut txn = guard.doc.transact_mut();
        let filemeta = txn.get_or_insert_map("filemeta_v0");
        let from = filemeta
            .iter(&txn)
            .find(|(_, value)| {
                extract_id_from_filemeta_entry(value, &txn).as_deref() == Some(RX_TARGET)
            })
            .map(|(path, _)| path.to_string())
            .unwrap();
        filemeta.remove(&mut txn, &from);
        let mut meta = HashMap::new();
        meta.insert("id".to_string(), Any::String(RX_TARGET.into()));
        meta.insert("type".to_string(), Any::String("markdown".into()));
        filemeta.insert(&mut txn, to, Any::Map(meta.into()));
        drop(txn);
        indexer.queue_document_update_with_lease(folder_id, None);
    }

    /// (X's text, the target's backlinks)
    fn source_text_and_target_backlinks(
        docs: &DashMap<String, DocWithSyncKv>,
        folder_id: &str,
        source_id: &str,
    ) -> (String, Vec<String>) {
        let text = {
            let awareness = docs.get(source_id).unwrap().awareness();
            let guard = awareness.read().unwrap();
            read_contents(&guard.doc)
        };
        let awareness = docs.get(folder_id).unwrap().awareness();
        let guard = awareness.read().unwrap();
        (text, read_backlinks(&guard.doc, RX_TARGET))
    }

    // Prevents: a rename that lands while the startup reindex runs losing a
    // backlink for good. The reindex read X's text ("[[Old]]") against
    // filemeta that already said "New", found no target and removed X from
    // the target's backlinks; the worker's rename then looked up the docs to
    // rewrite in those backlinks, missed X, and X kept a dead link.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn rename_landing_during_the_reindex_keeps_the_backlink_and_rewrites_the_link() {
        use crate::doc_resolver::DocumentResolver;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let (docs, indexer, mut rx, folder_id, source_id) = reindex_fixture().await;
        let indexer = Arc::new(indexer);
        let worker = {
            let (indexer, docs) = (indexer.clone(), docs.clone());
            tokio::spawn(async move {
                indexer
                    .run_worker(&mut rx, docs, Arc::new(DocumentResolver::new()))
                    .await
            })
        };

        // The rename lands inside the reindex's step for X (the reindex walks
        // the docs in map order): after the step lock is taken, before X's
        // text is read.
        let source_step = docs.iter().position(|e| e.key() == &source_id).unwrap();
        {
            let steps = AtomicUsize::new(0);
            let (docs, folder_id) = (docs.clone(), folder_id.clone());
            let weak = Arc::downgrade(&indexer);
            *indexer.reindex_step_hook.lock().unwrap() = Some(Box::new(move || {
                if steps.fetch_add(1, Ordering::SeqCst) == source_step {
                    rename_target(&docs, &weak.upgrade().unwrap(), &folder_id, "/New.md");
                }
            }));
        }
        let reindex = {
            let (indexer, docs) = (indexer.clone(), docs.clone());
            tokio::task::spawn_blocking(move || {
                indexer.reindex_backlinks(&docs, &ReindexProgress::new(), || false)
            })
        };
        tokio::time::timeout(Duration::from_secs(10), reindex)
            .await
            .expect("the reindex should finish once the worker has applied the rename")
            .unwrap();
        worker.abort();

        let (text, backlinks) = source_text_and_target_backlinks(&docs, &folder_id, &source_id);
        assert_eq!(text, "See [[New]].", "the worker rewrote the link");
        assert_eq!(
            backlinks,
            vec![RX_SOURCE],
            "the backlink survived the reindex"
        );
    }

    // Prevents: a rename during the startup reindex missing a backlinker the
    // reindex has not reached, when its backlink was never persisted (a link
    // added just before an unclean stop). The worker found the docs to
    // rewrite through backlinks alone, so X kept "[[Old]]" for good.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn rename_during_the_reindex_rewrites_a_backlinker_whose_backlink_was_never_persisted() {
        use crate::doc_resolver::DocumentResolver;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let (docs, indexer, mut rx, folder_id, source_id) = reindex_fixture().await;
        let indexer = Arc::new(indexer);
        // The state after an unclean stop: X links to the target, but the
        // backlink never made it into the folder doc.
        {
            let awareness = docs.get(&folder_id).unwrap().awareness();
            let guard = awareness.write().unwrap();
            apply_backlink_diff(&guard.doc, RX_SOURCE, &HashSet::new());
        }
        indexer.plan_reindex(&docs);
        let worker = {
            let (indexer, docs) = (indexer.clone(), docs.clone());
            tokio::spawn(async move {
                indexer
                    .run_worker(&mut rx, docs, Arc::new(DocumentResolver::new()))
                    .await
            })
        };

        // The rename lands at the reindex's step for X, before X is indexed.
        let source_step = docs.iter().position(|e| e.key() == &source_id).unwrap();
        {
            let steps = AtomicUsize::new(0);
            let (docs, folder_id) = (docs.clone(), folder_id.clone());
            let weak = Arc::downgrade(&indexer);
            *indexer.reindex_step_hook.lock().unwrap() = Some(Box::new(move || {
                if steps.fetch_add(1, Ordering::SeqCst) == source_step {
                    rename_target(&docs, &weak.upgrade().unwrap(), &folder_id, "/New.md");
                }
            }));
        }
        let reindex = {
            let (indexer, docs) = (indexer.clone(), docs.clone());
            tokio::task::spawn_blocking(move || {
                indexer.reindex_backlinks(&docs, &ReindexProgress::new(), || false)
            })
        };
        tokio::time::timeout(Duration::from_secs(10), reindex)
            .await
            .expect("the reindex should finish")
            .unwrap();
        worker.abort();

        let (text, backlinks) = source_text_and_target_backlinks(&docs, &folder_id, &source_id);
        assert_eq!(text, "See [[New]].", "the worker found X by its text");
        assert_eq!(
            backlinks,
            vec![RX_SOURCE],
            "and the reindex then built the backlink"
        );
        assert!(
            indexer.reindex_todo.lock().unwrap().is_none(),
            "nothing is left to reindex once it has finished"
        );
    }

    // If the worker is dead, nothing will ever apply the rename. The reindex
    // must neither wait forever nor index against the half-applied state: it
    // leaves the backlinks as they were before the restart.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn reindex_stops_waiting_for_a_dead_worker_and_leaves_backlinks_alone() {
        let (docs, mut indexer, _rx, folder_id, source_id) = reindex_fixture().await;
        indexer.rename_wait_stall = Duration::from_millis(100);
        let indexer = Arc::new(indexer);
        rename_target(&docs, &indexer, &folder_id, "/New.md");

        let progress = Arc::new(ReindexProgress::new());
        let reindex = {
            let (indexer, docs, progress) = (indexer.clone(), docs.clone(), progress.clone());
            tokio::task::spawn_blocking(move || {
                indexer.reindex_backlinks(&docs, &progress, || false)
            })
        };
        tokio::time::timeout(Duration::from_secs(10), reindex)
            .await
            .expect("the reindex must not wait forever for a worker that is gone")
            .unwrap();

        assert_eq!(progress.state(), ReindexState::Ready);
        let (text, backlinks) = source_text_and_target_backlinks(&docs, &folder_id, &source_id);
        assert_eq!(text, "See [[Old]].");
        assert_eq!(backlinks, vec![RX_SOURCE], "the backlink was not dropped");
    }

    // A queued folder whose file names have not changed (the hash/mtime
    // writes every save makes) is nothing to wait for, worker or no worker.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn reindex_does_not_wait_for_a_folder_update_that_changed_no_names() {
        let (docs, indexer, _rx, folder_id, source_id) = reindex_fixture().await;
        let indexer = Arc::new(indexer);
        // Undo the fixture's indexing so the reindex has something to build.
        {
            let awareness = docs.get(&folder_id).unwrap().awareness();
            let guard = awareness.write().unwrap();
            apply_backlink_diff(&guard.doc, RX_SOURCE, &HashSet::new());
        }
        indexer.queue_document_update_with_lease(&folder_id, None);

        let started = std::time::Instant::now();
        let reindex = {
            let (indexer, docs) = (indexer.clone(), docs.clone());
            tokio::task::spawn_blocking(move || {
                indexer.reindex_backlinks(&docs, &ReindexProgress::new(), || false)
            })
        };
        tokio::time::timeout(Duration::from_secs(10), reindex)
            .await
            .expect("the reindex should finish")
            .unwrap();
        assert!(
            started.elapsed() < RENAME_WAIT_STALL,
            "it did not sit out the stall limit"
        );
        let (_, backlinks) = source_text_and_target_backlinks(&docs, &folder_id, &source_id);
        assert_eq!(backlinks, vec![RX_SOURCE], "the backlink was built");
    }

    // A file added to a folder rewrites nothing, so the reindex has no reason
    // to wait for the worker to get to it. (It used to wait for any change to
    // the names, and steady file creation kept it from ever taking a step.)
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn reindex_does_not_wait_for_a_file_added_to_a_folder() {
        let (docs, indexer, _rx, folder_id, source_id) = reindex_fixture().await;
        let indexer = Arc::new(indexer);
        {
            let awareness = docs.get(&folder_id).unwrap().awareness();
            let guard = awareness.write().unwrap();
            apply_backlink_diff(&guard.doc, RX_SOURCE, &HashSet::new());
            let mut txn = guard.doc.transact_mut();
            let filemeta = txn.get_or_insert_map("filemeta_v0");
            let mut meta = HashMap::new();
            meta.insert(
                "id".to_string(),
                Any::String("a0000009-0000-4000-8000-000000000009".into()),
            );
            meta.insert("type".to_string(), Any::String("markdown".into()));
            filemeta.insert(&mut txn, "/Added.md", Any::Map(meta.into()));
        }
        indexer.queue_document_update_with_lease(&folder_id, None);

        let progress = Arc::new(ReindexProgress::new());
        let started = std::time::Instant::now();
        let reindex = {
            let (indexer, docs, progress) = (indexer.clone(), docs.clone(), progress.clone());
            tokio::task::spawn_blocking(move || {
                indexer.reindex_backlinks(&docs, &progress, || false)
            })
        };
        tokio::time::timeout(Duration::from_secs(10), reindex)
            .await
            .expect("the reindex should finish")
            .unwrap();
        assert!(started.elapsed() < RENAME_WAIT_STALL);
        assert_eq!(progress.left(), 0, "no doc was passed over");
        let (_, backlinks) = source_text_and_target_backlinks(&docs, &folder_id, &source_id);
        assert_eq!(backlinks, vec![RX_SOURCE], "the backlink was built");
    }

    // Prevents: a rename during the startup reindex rewriting "[[Old]]" in
    // the source of an HTML page. Pages are never indexed or rewritten; the
    // rename's look through not-yet-reindexed docs must leave them alone too.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn rename_during_the_reindex_leaves_html_pages_alone() {
        use crate::doc_resolver::DocumentResolver;

        let (docs, indexer, mut rx, folder_id, source_id) = reindex_fixture().await;
        let indexer = Arc::new(indexer);
        let page_uuid = "a0000003-0000-4000-8000-000000000003";
        let page_id = format!("{RX_RELAY}-{page_uuid}");
        let page_source = r#"<script>const label = "[[Old]]";</script>"#;
        {
            let awareness = docs.get(&folder_id).unwrap().awareness();
            let guard = awareness.write().unwrap();
            let mut txn = guard.doc.transact_mut();
            let filemeta = txn.get_or_insert_map("filemeta_v0");
            let mut meta = HashMap::new();
            meta.insert("id".to_string(), Any::String(page_uuid.into()));
            meta.insert("type".to_string(), Any::String("file".into()));
            filemeta.insert(&mut txn, "/Page.html", Any::Map(meta.into()));
        }
        let page = DocWithSyncKv::new(&page_id, None, || {}, None)
            .await
            .unwrap();
        {
            let awareness = page.awareness();
            let guard = awareness.write().unwrap();
            let mut txn = guard.doc.transact_mut();
            let contents = txn.get_or_insert_text("contents");
            contents.insert(&mut txn, 0, page_source);
        }
        docs.insert(page_id.clone(), page);
        indexer.seed_filemeta_cache(&docs);

        // Every doc is still to be reindexed when the rename arrives.
        indexer.plan_reindex(&docs);
        let worker = {
            let (indexer, docs) = (indexer.clone(), docs.clone());
            tokio::spawn(async move {
                indexer
                    .run_worker(&mut rx, docs, Arc::new(DocumentResolver::new()))
                    .await
            })
        };
        rename_target(&docs, &indexer, &folder_id, "/New.md");
        tokio::time::timeout(Duration::from_secs(10), async {
            while indexer.has_pending(&folder_id) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the worker should apply the rename");
        worker.abort();

        let (text, _) = source_text_and_target_backlinks(&docs, &folder_id, &source_id);
        assert_eq!(text, "See [[New]].", "the Markdown backlinker is rewritten");
        let page_text = {
            let awareness = docs.get(&page_id).unwrap().awareness();
            let guard = awareness.read().unwrap();
            read_contents(&guard.doc)
        };
        assert_eq!(page_text, page_source, "the HTML page is not");
    }

    // For server-side moves and deletes, which go by a file's backlinks:
    // while a reindex is under way they also need the docs it has not
    // reached that link to the file, resolved as indexing would.
    #[tokio::test]
    async fn unreached_linkers_finds_the_docs_a_reindex_has_not_reached() {
        let (docs, indexer, _rx, folder_id, _source_id) = reindex_fixture().await;
        let folders = vec![folder_id.clone()];
        let target = vec![RX_TARGET.to_string()];
        // Two more notes: "Older" (a name that contains the target's), and
        // one that links to it and only mentions "Old" in passing.
        let older_uuid = "a0000004-0000-4000-8000-000000000004";
        let other_uuid = "a0000005-0000-4000-8000-000000000005";
        {
            let awareness = docs.get(&folder_id).unwrap().awareness();
            let guard = awareness.write().unwrap();
            // X's backlink was never persisted.
            apply_backlink_diff(&guard.doc, RX_SOURCE, &HashSet::new());
            let mut txn = guard.doc.transact_mut();
            let filemeta = txn.get_or_insert_map("filemeta_v0");
            for (path, uuid) in [("/Older.md", older_uuid), ("/Other.md", other_uuid)] {
                let mut meta = HashMap::new();
                meta.insert("id".to_string(), Any::String(uuid.into()));
                meta.insert("type".to_string(), Any::String("markdown".into()));
                filemeta.insert(&mut txn, path, Any::Map(meta.into()));
            }
        }
        for (uuid, text) in [
            (older_uuid, "Older."),
            (other_uuid, "See [[Older]], not the Old one."),
        ] {
            let id = format!("{RX_RELAY}-{uuid}");
            let doc = DocWithSyncKv::new(&id, None, || {}, None).await.unwrap();
            {
                let awareness = doc.awareness();
                let guard = awareness.write().unwrap();
                let mut txn = guard.doc.transact_mut();
                let contents = txn.get_or_insert_text("contents");
                contents.insert(&mut txn, 0, text);
            }
            docs.insert(id, doc);
        }

        // No reindex under way: backlinks are trusted as they are.
        assert!(!indexer.reindex_in_progress());
        let found = indexer.unreached_linkers(&docs, &folders, &target);
        assert!(found.linkers.is_empty() && found.unreached.is_empty());

        indexer.plan_reindex(&docs);
        assert!(indexer.reindex_in_progress());
        let found = indexer.unreached_linkers(&docs, &folders, &target);
        assert_eq!(
            found.linkers.get(RX_TARGET),
            Some(&vec![RX_SOURCE.to_string()]),
            "X links to it; the note that links to Older does not"
        );
        assert_eq!(found.linkers.len(), 1);
        assert!(found.unreached.contains(RX_SOURCE) && found.unreached.contains(other_uuid));
    }

    // A doc already listed as a backlinker gets every one of its links
    // resolved, so that a persisted backlink is confirmed or found stale for
    // certain, whatever the link looks like. (The delete guard goes by this
    // for unreached docs instead of by their persisted backlinks.)
    #[tokio::test]
    async fn unreached_linkers_resolves_every_link_of_a_listed_backlinker() {
        let (docs, indexer, _rx, folder_id, source_id) = reindex_fixture().await;
        let folders = vec![folder_id.clone()];
        let target = vec![RX_TARGET.to_string()];
        // X's link to the target ends in a ".." segment: it resolves, but
        // it does not end in the target's name.
        {
            let awareness = docs.get(&source_id).unwrap().awareness();
            let guard = awareness.write().unwrap();
            let mut txn = guard.doc.transact_mut();
            let contents = txn.get_or_insert_text("contents");
            let len = contents.len(&txn);
            contents.remove_range(&mut txn, 0, len);
            contents.insert(&mut txn, 0, "See [[Old/x/..]].");
        }
        indexer.index_document(&source_id, &docs, &folders).unwrap();
        let (_, backlinks) = source_text_and_target_backlinks(&docs, &folder_id, &source_id);
        assert_eq!(backlinks, vec![RX_SOURCE], "the link does resolve");

        indexer.plan_reindex(&docs);
        let found = indexer.unreached_linkers(&docs, &folders, &target);
        assert_eq!(
            found.linkers.get(RX_TARGET),
            Some(&vec![RX_SOURCE.to_string()])
        );

        // The link goes; the persisted backlink is now stale, and is not
        // confirmed.
        {
            let awareness = docs.get(&source_id).unwrap().awareness();
            let guard = awareness.write().unwrap();
            let mut txn = guard.doc.transact_mut();
            let contents = txn.get_or_insert_text("contents");
            let len = contents.len(&txn);
            contents.remove_range(&mut txn, 0, len);
            contents.insert(&mut txn, 0, "Old is only mentioned.");
        }
        let found = indexer.unreached_linkers(&docs, &folders, &target);
        assert!(found.linkers.is_empty());
        assert!(found.unreached.contains(RX_SOURCE));
    }

    // Prevents: docs the reindex passes over (it wrote the worker off)
    // dropping off the list of docs not indexed yet. A worker that came back
    // in the middle of the pass then applied its rename without looking at
    // them, and a doc among them with no persisted backlink kept a dead link.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn docs_passed_over_stay_listed_as_not_indexed_until_the_reindex_ends() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let (docs, mut indexer, _rx, folder_id, _source_id) = reindex_fixture().await;
        indexer.rename_wait_stall = Duration::from_millis(50);
        let indexer = Arc::new(indexer);
        // A rename waits, and there is no worker: every doc is passed over,
        // on the first pass and again on the second.
        rename_target(&docs, &indexer, &folder_id, "/New.md");
        let total = docs.len();

        // `cancelled` is asked before every attempt at a doc.
        let fewest_listed = Arc::new(AtomicUsize::new(usize::MAX));
        let reindex = {
            let (indexer, docs) = (indexer.clone(), docs.clone());
            let fewest_listed = fewest_listed.clone();
            tokio::task::spawn_blocking(move || {
                let progress = ReindexProgress::new();
                let listed = || {
                    let todo = indexer.reindex_todo.lock().unwrap();
                    let listed = todo.as_ref().map_or(0, |todo| todo.remaining().len());
                    fewest_listed.fetch_min(listed, Ordering::SeqCst);
                    false
                };
                indexer.reindex_backlinks(&docs, &progress, listed);
                progress.left()
            })
        };
        let left = tokio::time::timeout(Duration::from_secs(10), reindex)
            .await
            .expect("the reindex should finish")
            .unwrap();
        assert_eq!(left, total, "no doc could be indexed");
        assert_eq!(
            fewest_listed.load(Ordering::SeqCst),
            total,
            "every doc stayed listed for as long as the reindex ran"
        );
        assert!(!indexer.reindex_in_progress(), "and the list is gone after");
    }

    // The reindex tells a busy worker from a dead one by this count.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn worker_counts_the_items_it_processes() {
        use crate::doc_resolver::DocumentResolver;
        use std::sync::atomic::Ordering;

        let (docs, indexer, mut rx, folder_id, _source_id) = reindex_fixture().await;
        let indexer = Arc::new(indexer);
        assert_eq!(indexer.worker_steps.load(Ordering::Relaxed), 0);
        indexer.queue_document_update_with_lease(&folder_id, None);
        let worker = {
            let (indexer, docs) = (indexer.clone(), docs.clone());
            tokio::spawn(async move {
                indexer
                    .run_worker(&mut rx, docs, Arc::new(DocumentResolver::new()))
                    .await
            })
        };
        tokio::time::timeout(Duration::from_secs(10), async {
            while indexer.has_pending(&folder_id) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the worker should process the folder");
        worker.abort();
        assert_eq!(indexer.worker_steps.load(Ordering::Relaxed), 1);
    }

    // A reindex that dies part-way never indexed the rest, so a later rename
    // must keep looking at those docs' wikilinks: the list stays.
    #[tokio::test]
    async fn a_reindex_that_panics_leaves_the_docs_it_did_not_reach_listed() {
        let (docs, indexer, _rx, _folder_id, _source_id) = reindex_fixture().await;
        let indexer = Arc::new(indexer);
        *indexer.reindex_step_hook.lock().unwrap() = Some(Box::new(|| panic!("boom")));

        let reindex = {
            let (indexer, docs) = (indexer.clone(), docs.clone());
            tokio::task::spawn_blocking(move || {
                indexer.reindex_backlinks(&docs, &ReindexProgress::new(), || false)
            })
        };
        assert!(reindex.await.is_err(), "the reindex panicked");
        assert!(indexer.reindex_in_progress());
    }

    #[test]
    fn worker_stall_writes_off_only_a_worker_that_shows_no_sign_of_life() {
        let idle = |steps| WorkerActivity {
            steps,
            at_step: false,
        };
        let waiting = |steps| WorkerActivity {
            steps,
            at_step: true,
        };
        let mut stall = WorkerStall::new(Duration::from_millis(30));
        // A busy worker: its step count moves between looks.
        for steps in 0..5 {
            assert!(!stall.worker_gone(idle(steps)));
            std::thread::sleep(Duration::from_millis(15));
        }
        // One held up behind whoever has the step lock: no steps, but alive.
        for _ in 0..5 {
            assert!(!stall.worker_gone(waiting(5)));
            std::thread::sleep(Duration::from_millis(15));
        }
        // Then nothing at all.
        assert!(!stall.worker_gone(idle(5)));
        std::thread::sleep(Duration::from_millis(40));
        assert!(stall.worker_gone(idle(5)));
        assert!(stall.worker_gone(idle(5)));
        // It moves again: it was not dead, and gets the full wait once more.
        assert!(!stall.worker_gone(idle(6)));
        std::thread::sleep(Duration::from_millis(40));
        assert!(stall.worker_gone(idle(6)));
    }

    // Prevents: the reindex writing off a live worker that is merely queued
    // behind a long holder of the step lock (a server-side move), and then
    // passing over every remaining doc. Seen in scenario testing: 6,406 of
    // 6,444 docs left with their pre-restart backlinks.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn reindex_waits_for_a_worker_held_up_behind_the_step_lock() {
        use crate::doc_resolver::DocumentResolver;

        let (docs, mut indexer, mut rx, folder_id, source_id) = reindex_fixture().await;
        indexer.rename_wait_stall = Duration::from_millis(100);
        let indexer = Arc::new(indexer);

        // Someone holds the step lock for much longer than the stall limit,
        // with a rename waiting for the worker.
        let held = indexer.lock_step().await;
        rename_target(&docs, &indexer, &folder_id, "/New.md");
        let worker = {
            let (indexer, docs) = (indexer.clone(), docs.clone());
            tokio::spawn(async move {
                indexer
                    .run_worker(&mut rx, docs, Arc::new(DocumentResolver::new()))
                    .await
            })
        };
        let progress = Arc::new(ReindexProgress::new());
        let reindex = {
            let (indexer, docs, progress) = (indexer.clone(), docs.clone(), progress.clone());
            tokio::task::spawn_blocking(move || {
                indexer.reindex_backlinks(&docs, &progress, || false)
            })
        };
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(!reindex.is_finished(), "the reindex is still waiting");
        drop(held);

        tokio::time::timeout(Duration::from_secs(10), reindex)
            .await
            .expect("the reindex should finish once the worker has had its turn")
            .unwrap();
        worker.abort();
        assert_eq!(progress.left(), 0, "no doc was passed over");
        let (text, backlinks) = source_text_and_target_backlinks(&docs, &folder_id, &source_id);
        assert_eq!(text, "See [[New]].");
        assert_eq!(backlinks, vec![RX_SOURCE]);
    }

    #[tokio::test]
    async fn index_document_skips_html_files() {
        use crate::doc_sync::DocWithSyncKv;
        use dashmap::DashMap;
        use std::collections::HashMap;
        use yrs::{Any, Map, ReadTxn, Text, Transact};

        let relay_id = "cb696037-0f72-4e93-8717-4e433129d789";
        let folder_uuid = "b0000001-0000-4000-8000-000000000001";
        let html_uuid = "a0000001-0000-4000-8000-000000000001";
        let notes_uuid = "a0000002-0000-4000-8000-000000000002";
        let extra_uuid = "a0000003-0000-4000-8000-000000000003";

        let folder_id = format!("{}-{}", relay_id, folder_uuid);
        let html_id = format!("{}-{}", relay_id, html_uuid);
        let notes_id = format!("{}-{}", relay_id, notes_uuid);
        let extra_id = format!("{}-{}", relay_id, extra_uuid);

        let docs: DashMap<String, DocWithSyncKv> = DashMap::new();

        let folder = DocWithSyncKv::new(&folder_id, None, || (), None)
            .await
            .unwrap();
        {
            let awareness = folder.awareness();
            let guard = awareness.write().unwrap();
            let mut txn = guard.doc.transact_mut();
            let config = txn.get_or_insert_map("folder_config");
            config.insert(&mut txn, "name", Any::String("Lens".into()));
            let filemeta = txn.get_or_insert_map("filemeta_v0");

            let mut html_entry = HashMap::new();
            html_entry.insert("id".to_string(), Any::String(html_uuid.into()));
            html_entry.insert("type".to_string(), Any::String("file".into()));
            html_entry.insert("version".to_string(), Any::Number(0.0));
            filemeta.insert(&mut txn, "/page.html", Any::Map(html_entry.into()));

            let mut notes_entry = HashMap::new();
            notes_entry.insert("id".to_string(), Any::String(notes_uuid.into()));
            notes_entry.insert("type".to_string(), Any::String("markdown".into()));
            notes_entry.insert("version".to_string(), Any::Number(0.0));
            filemeta.insert(&mut txn, "/notes.md", Any::Map(notes_entry.into()));

            let mut extra_entry = HashMap::new();
            extra_entry.insert("id".to_string(), Any::String(extra_uuid.into()));
            extra_entry.insert("type".to_string(), Any::String("markdown".into()));
            extra_entry.insert("version".to_string(), Any::Number(0.0));
            filemeta.insert(&mut txn, "/extra.md", Any::Map(extra_entry.into()));

            let backlinks = txn.get_or_insert_map("backlinks_v0");
            backlinks.insert(&mut txn, notes_uuid, vec![Any::String(html_uuid.into())]);
        }
        docs.insert(folder_id.clone(), folder);

        let html = DocWithSyncKv::new(&html_id, None, || (), None)
            .await
            .unwrap();
        {
            let awareness = html.awareness();
            let guard = awareness.write().unwrap();
            let mut txn = guard.doc.transact_mut();
            let text = txn.get_or_insert_text("contents");
            text.insert(&mut txn, 0, "<a href=\"[[notes]]\">Link</a>");
        }
        docs.insert(html_id.clone(), html);

        let notes = DocWithSyncKv::new(&notes_id, None, || (), None)
            .await
            .unwrap();
        {
            let awareness = notes.awareness();
            let guard = awareness.write().unwrap();
            let mut txn = guard.doc.transact_mut();
            let text = txn.get_or_insert_text("contents");
            text.insert(&mut txn, 0, "See [[extra]] for details");
        }
        docs.insert(notes_id.clone(), notes);

        let extra = DocWithSyncKv::new(&extra_id, None, || (), None)
            .await
            .unwrap();
        docs.insert(extra_id.clone(), extra);

        let (indexer, _rx) = LinkIndexer::new();
        let folder_doc_ids = vec![folder_id.clone()];

        let html_result = indexer.index_document(&html_id, &docs, &folder_doc_ids);
        assert!(
            html_result.is_ok(),
            "indexing .html should not error: {:?}",
            html_result.err()
        );

        let notes_result = indexer.index_document(&notes_id, &docs, &folder_doc_ids);
        assert!(
            notes_result.is_ok(),
            "indexing .md should not error: {:?}",
            notes_result.err()
        );

        let folder_ref = docs.get(&folder_id).unwrap();
        let folder_awareness = folder_ref.awareness();
        let guard = folder_awareness.read().unwrap();
        let txn = guard.doc.transact();
        let backlinks = txn
            .get_map("backlinks_v0")
            .expect("backlinks_v0 should exist after indexing");

        let extra_backlinks = read_backlinks_array(&backlinks, &txn, extra_uuid);
        assert_eq!(
            extra_backlinks,
            vec![notes_uuid],
            "/notes.md's [[extra]] wikilink must produce a backlink on extra_uuid"
        );

        let notes_backlinks = read_backlinks_array(&backlinks, &txn, notes_uuid);
        assert!(
            notes_backlinks.is_empty(),
            "skipped .html doc must not produce a backlink on /notes.md (got {:?})",
            notes_backlinks
        );
    }

    // === ensure_ancestor_folders tests ===

    #[test]
    fn ensure_ancestor_folders_creates_missing() {
        let doc = Doc::new();
        let mut txn = doc.transact_mut();
        let filemeta = txn.get_or_insert_map("filemeta_v0");
        let docs_map = txn.get_or_insert_map("docs");

        let created = ensure_ancestor_folders(&filemeta, &docs_map, &mut txn, "/A/B/C/doc.md");
        assert_eq!(created, 3, "should create /A, /A/B, /A/B/C");

        // Verify each ancestor exists in filemeta with type "folder"
        for path in &["/A", "/A/B", "/A/B/C"] {
            let entry = filemeta
                .get(&txn, path)
                .expect(&format!("{} should exist in filemeta", path));
            let entry_type = extract_type_from_filemeta_entry(&entry, &txn);
            assert_eq!(
                entry_type.as_deref(),
                Some("folder"),
                "{} should have type folder",
                path
            );
            let entry_id = extract_id_from_filemeta_entry(&entry, &txn);
            assert!(entry_id.is_some(), "{} should have an id", path);
        }

        // Verify each ancestor exists in docs_map
        for path in &["/A", "/A/B", "/A/B/C"] {
            assert!(
                docs_map.get(&txn, path).is_some(),
                "{} should exist in docs_map",
                path
            );
        }
    }

    #[test]
    fn ensure_ancestor_folders_skips_existing() {
        let doc = Doc::new();
        let mut txn = doc.transact_mut();
        let filemeta = txn.get_or_insert_map("filemeta_v0");
        let docs_map = txn.get_or_insert_map("docs");

        // Pre-create /A
        let existing_uuid = "existing-uuid-1234";
        let mut map = HashMap::new();
        map.insert("id".to_string(), Any::String(existing_uuid.into()));
        map.insert("type".to_string(), Any::String("folder".into()));
        map.insert("version".to_string(), Any::Number(0.0));
        filemeta.insert(&mut txn, "/A", Any::Map(map.into()));
        docs_map.insert(&mut txn, "/A", Any::String(existing_uuid.into()));

        let created = ensure_ancestor_folders(&filemeta, &docs_map, &mut txn, "/A/B/doc.md");
        assert_eq!(created, 1, "should only create /A/B, not /A");

        // /A should still have the original UUID
        let a_entry = filemeta.get(&txn, "/A").unwrap();
        let a_id = extract_id_from_filemeta_entry(&a_entry, &txn);
        assert_eq!(
            a_id.as_deref(),
            Some(existing_uuid),
            "/A UUID should be unchanged"
        );
    }

    #[test]
    fn ensure_ancestor_folders_top_level_noop() {
        let doc = Doc::new();
        let mut txn = doc.transact_mut();
        let filemeta = txn.get_or_insert_map("filemeta_v0");
        let docs_map = txn.get_or_insert_map("docs");

        let created = ensure_ancestor_folders(&filemeta, &docs_map, &mut txn, "/doc.md");
        assert_eq!(created, 0, "top-level path needs no ancestors");
    }
}
