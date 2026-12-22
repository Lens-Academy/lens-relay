pub mod blob;
pub mod cap_transcripts;
pub mod concept_graph;
pub mod concept_rows;
pub mod course_checks;
pub mod create_doc;
pub mod critic_diff;
pub mod critic_markup;
pub mod delete_doc;
pub mod edit;
pub mod edit_policy;
#[cfg(test)]
mod folder_scope_audit_tests;
#[cfg(test)]
mod folder_scope_tests;
pub mod get_links;
pub mod get_url;
pub mod glob;
pub mod grep;
pub mod html_check;
pub mod html_comments;
pub mod import_attachment;
pub mod import_source;
pub mod meeting_doc_preview;
pub mod move_doc;
pub mod read;
pub mod search;
#[cfg(test)]
mod search_http_scope_tests;
#[cfg(test)]
mod search_scope_tests;
pub mod session_intro;
pub mod source_link_note;
#[cfg(test)]
pub(crate) mod test_helpers;
pub mod upload_link;
pub mod validate_content;

use crate::server::Server;
use serde_json::{json, Value};
use std::sync::Arc;
use y_sweet_core::share_token::McpAccess;

/// Tools that mutate the knowledge base. Read-only MCP keys are refused these
/// by name in [`dispatch_tool`], so every new write tool must be listed here.
/// `import_article` is the hidden alias of `import_source`.
pub const WRITE_TOOLS: [&str; 12] = [
    "edit",
    "upload_link",
    "comments",
    "create",
    "move",
    "delete",
    "import_source",
    "import_article",
    "import_status",
    "import_cancel",
    "import_attachment",
    // Writes no file, but creates a Google Doc: Admin/Edit only, as in the editor.
    "meeting_doc_preview",
];

/// Return tool definitions for MCP tools/list response.
/// When `writable` is false, write tools (edit, create, move) are excluded;
/// `delete` is listed only when `can_delete` (Admin/Edit), so a
/// Suggest token neither sees nor can call it.
pub fn tool_definitions(writable: bool, can_delete: bool) -> Vec<Value> {
    let article_import_modes = import_source::ARTICLE_IMPORT_MODES;
    let mut tools = vec![
        json!({
            "name": "create_session",
            "description": "Create a session for this conversation. Call this once before using other tools. The first line of the response is the session_id that must be passed to all subsequent tool calls; any text after it is orientation notes from the knowledge base — follow their reading pointers when they match your task. Pass `name` to attribute suggestions to the user (shown as \"{name}'s AI\" in the review UI).",
            "inputSchema": {
                "type": "object",
                "required": [],
                "additionalProperties": false,
                "properties": {
                    "name": {
                        "type": "string",
                        "description": "User's first name; suggestions show as \"{name}'s AI\". Ask the user if you don't reliably know it. Omit if truly unavailable."
                    },
                    "model": {
                        "type": "string",
                        "description": "The AI model you are running as (e.g. 'fable-5', 'opus-4.8'). Used to attribute your edits in the authorship display. Omit if unknown."
                    }
                }
            }
        }),
        json!({
            "name": "read",
            "description": "Reads a document from the knowledge base. Returns content with line numbers (cat -n format). Returns at most 2000 lines per call unless you pass limit (lines are never shortened); when lines remain, the output ends with a notice like '[Showing lines 1-2000 of 3412. 1412 more lines not shown. Call read again with offset=2001 to continue.]' — a read without that notice reached the end of the document. Supports partial reads via offset and limit. Image attachments (png, jpg, jpeg, gif, webp up to 5 MiB) come back as an image content block you can look at, preceded by a line with the path, byte size and sha256; .svg attachments come back as their XML text. In Lens Edu, reading an article, video transcript or lens first shows its concept relationships (rows from Lens Edu/Concepts/ files) in a block marked as context, not part of the file; edit them in the concept file. A document that links Cap videos (cap.so/s/…) ends with their transcripts, fetched from Cap, in a block marked as context, not part of the file.",
            "inputSchema": {
                "type": "object",
                "required": ["file_path", "session_id"],
                "additionalProperties": false,
                "properties": {
                    "file_path": {
                        "type": "string",
                        "description": "Path to the document (e.g. 'Lens/Photosynthesis.md')"
                    },
                    "offset": {
                        "type": "number",
                        "description": "The 1-based line number to start reading from. Only provide if the document is too large to read at once; the truncation notice names the offset to continue from."
                    },
                    "limit": {
                        "type": "number",
                        "description": "The number of lines to read (default 2000). Only provide if the document is too large to read at once."
                    },
                    "session_id": {
                        "type": "string",
                        "description": "Session ID returned by create_session. Required."
                    }
                }
            }
        }),
        json!({
            "name": "glob",
            "description": "Fast document pattern matching. Returns matching document paths sorted alphabetically. Use to discover documents in the knowledge base.",
            "inputSchema": {
                "type": "object",
                "required": ["pattern", "session_id"],
                "additionalProperties": false,
                "properties": {
                    "pattern": {
                        "type": "string",
                        "description": "The glob pattern to match documents against (e.g. '**/*.md', 'Lens/*.md', 'Lens Edu/**')"
                    },
                    "path": {
                        "type": "string",
                        "description": "Folder to scope the search to (e.g. 'Lens', 'Lens Edu'). If not specified, searches all folders."
                    },
                    "session_id": {
                        "type": "string",
                        "description": "Session ID returned by create_session. Required."
                    }
                }
            }
        }),
        json!({
            "name": "get_links",
            "description": "Get backlinks and forward links for a document. Returns document paths that link TO this document (backlinks) and paths this document links TO (forward links).",
            "inputSchema": {
                "type": "object",
                "required": ["file_path", "session_id"],
                "additionalProperties": false,
                "properties": {
                    "file_path": {
                        "type": "string",
                        "description": "Path to the document (e.g. 'Lens/Photosynthesis.md')"
                    },
                    "session_id": {
                        "type": "string",
                        "description": "Session ID returned by create_session. Required."
                    }
                }
            }
        }),
        json!({
            "name": "get_url",
            "description": "Get the Lens Editor URL for a document. Returns the canonical link to open the document in the editor. Use this instead of constructing editor URLs by hand — the URL contains a per-document id that is not guessable.",
            "inputSchema": {
                "type": "object",
                "required": ["file_path", "session_id"],
                "additionalProperties": false,
                "properties": {
                    "file_path": {
                        "type": "string",
                        "description": "Path to the document (e.g. 'Lens/Photosynthesis.md')"
                    },
                    "session_id": {
                        "type": "string",
                        "description": "Session ID returned by create_session. Required."
                    }
                }
            }
        }),
        json!({
            "name": "grep",
            "description": "Search document contents using regex patterns. Returns matching lines with context. Mirrors ripgrep output format. Image attachments stored as uploaded files (png, jpg, jpeg, gif, webp, svg) are not searched; use read to look at one.",
            "inputSchema": {
                "type": "object",
                "required": ["pattern", "session_id"],
                "additionalProperties": false,
                "properties": {
                    "pattern": {
                        "type": "string",
                        "description": "The regular expression pattern to search for in document contents"
                    },
                    "path": {
                        "type": "string",
                        "description": "Folder to scope the search to (e.g. 'Lens', 'Lens Edu'). If not specified, searches all folders."
                    },
                    "output_mode": {
                        "type": "string",
                        "enum": ["content", "files_with_matches", "count"],
                        "description": "Output mode: 'content' shows matching lines, 'files_with_matches' shows file paths (default), 'count' shows match counts."
                    },
                    "-i": {
                        "type": "boolean",
                        "description": "Case insensitive search"
                    },
                    "-C": {
                        "type": "number",
                        "description": "Number of lines to show before and after each match"
                    },
                    "-A": {
                        "type": "number",
                        "description": "Number of lines to show after each match"
                    },
                    "-B": {
                        "type": "number",
                        "description": "Number of lines to show before each match"
                    },
                    "head_limit": {
                        "type": "number",
                        "description": "Limit output to first N entries. In files_with_matches/count mode limits files, in content mode limits output lines."
                    },
                    "session_id": {
                        "type": "string",
                        "description": "Session ID returned by create_session. Required."
                    }
                }
            }
        }),
        json!({
            "name": "search",
            "description": "Full-text search across the knowledge base using ranked relevance (BM25). Returns results sorted by relevance with snippets. Supports phrase search with quotes. Use this for natural-language queries; use grep for exact regex pattern matching.",
            "inputSchema": {
                "type": "object",
                "required": ["query", "session_id"],
                "additionalProperties": false,
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Search query. Supports multiple terms (AND semantics) and phrase search with quotes."
                    },
                    "limit": {
                        "type": "number",
                        "description": "Maximum number of results to return (default 20, max 100)."
                    },
                    "session_id": {
                        "type": "string",
                        "description": "Session ID returned by create_session. Required."
                    }
                }
            }
        }),
        json!({
            "name": "validate_content",
            "description": "Check course content in the Lens Edu folder with the platform content validator (same engine as staging.lensacademy.org/validate). With file_path, checks that file and returns its errors and warnings, the errors its unsynced changes cause or fix in other files, and the pages those changes alter. Without file_path, checks the whole folder. The relay sends the platform only the files that differ from the platform's latest commit, so a call takes seconds. accept_drafts=false checks the approved text (pending suggestions left out: what learners get); accept_drafts=true checks it as if all pending suggestions were accepted — use it to check your own drafts before handing them to a reviewer. Filter by course slug ('__orphaned__' for files no course reaches) and category ('production' blocks releases, 'wip' is draft-only); both trim the reported issues only. A Markdown edit in Lens Edu already ends with a short check of the edited file; run this for the full list, and fix production-category errors in files you touched.",
            "inputSchema": {
                "type": "object",
                "required": ["session_id"],
                "additionalProperties": false,
                "properties": {
                    "file_path": {
                        "type": "string",
                        "description": "File to check (e.g. 'Lens Edu/Lenses/Photosynthesis.md'). Omit to check the whole folder."
                    },
                    "accept_drafts": {
                        "type": "boolean",
                        "description": "Validate with all pending suggestions applied (default false)"
                    },
                    "course": {
                        "type": "string",
                        "description": "Report only issues in files reachable from this course slug; '__orphaned__' for files no course reaches. Trims the report only"
                    },
                    "category": {
                        "type": "string",
                        "enum": ["production", "wip"],
                        "description": "Report only issues of this category. Trims the report only"
                    },
                    "session_id": {
                        "type": "string",
                        "description": "Session ID returned by create_session. Required."
                    }
                }
            }
        }),
    ];

    if writable {
        tools.push(json!({
            "name": "import_source",
            "description": "Import a source that needs processing — a webpage/article URL, a PDF, or a YouTube video — into the knowledge base via the importer. Choose whether to create only a stub (the file with its %% discussion area, no text), a full article, or a full article plus lens. YouTube video URLs import the video's transcript (with word timestamps) instead of an article, and a video stub holds just its title, channel and link; video jobs take several minutes. A full import writes the stub first (import_status gives its relay_url while the job runs), so notes can be added at once, and then fills the text in under the %% notes, keeping them; importing over an existing stub does the same. Text written outside %% blocks of a stub stops the import instead of being overwritten. A video that is already imported is skipped with a link to its transcript; pass replace_existing:true to re-import it in place instead (same path and document; replaces the text and timings, so hand edits to the transcript text are lost, while %% notes above it are kept; videos only). Pass private:true for a video licensed to course participants only (YouTube videos only; an article URL in the same call is refused): its transcript file gets `private: true`, and the Lens platform then shows the video and its transcript only to signed-in members of a cohort whose course uses it. A video already in the library is marked private first (every file that holds it), then skipped, filled in (a stub) or re-imported (replace_existing) as usual. Jobs go into one import queue that runs a few at a time (each import spawns a Claude review): a batch of dozens takes hours, and the reply gives each job's queue_position and eta_minutes plus a queue summary. Queued jobs never time out or fail for waiting, so submit the whole batch once and do not resubmit; poll import_status every few minutes until each is done/failed/skipped, and use import_cancel to take jobs out. A job that is done with review_status \"unreviewed\" was imported without a completed Claude review (the content filter blocked it, or the review gave no verdict); its article carries `review-status: \"unreviewed: needs a Claude check\"` in the frontmatter. Prefer this over hand-writing article files. To also replace a page's links to these sources with wikilinks, pass link_from: a source already in the library is linked at once, and the others when their import finishes, so you don't need to wait, poll or edit the page. Rows then report linked, suggested (a link a person wrote becomes a pending change) or queued. For a plain image file use import_attachment instead (synchronous).",
            "inputSchema": {
                "type": "object",
                "required": ["urls", "import_mode", "session_id"],
                "additionalProperties": false,
                "properties": {
                    "urls": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Source URLs to import (max 20, http/https): article pages, PDFs, YouTube videos"
                    },
                    "import_mode": {
                        "type": "string",
                        "enum": article_import_modes,
                        "description": "What to create for each URL: a stub (article or video, no text), the full article or transcript without a lens, or the full article or transcript plus lens"
                    },
                    "replace_existing": {
                        "type": "boolean",
                        "description": "YouTube videos only: re-import a video that is already in the library, replacing its transcript text and timings in place (hand edits to the transcript are lost; %% notes above it are kept). Default false: a duplicate is skipped."
                    },
                    "private": {
                        "type": "boolean",
                        "description": "YouTube videos only: the video is licensed to course participants only. Writes `private: true` in its transcript's frontmatter (a video already in the library is marked private), so the Lens platform shows the video and its transcript only to signed-in members of a cohort whose course uses it. Article URLs are refused with it; can't be combined with link_from. Default false."
                    },
                    "link_from": {
                        "type": "string",
                        "description": "Full path of the page holding links to these urls (e.g. 'Lens/Reading list.md'): each link becomes a wikilink to the imported copy once it is ready. The page need not have been read. Refused for pages in Lens Edu, where the platform leaves wikilinks to articles as literal text (import without link_from there), and for imported or synced files."
                    },
                    "session_id": {
                        "type": "string",
                        "description": "Session ID returned by create_session. Required."
                    }
                }
            }
        }));
        tools.push(json!({
            "name": "import_cancel",
            "description": "Remove jobs from the import queue: a queued job leaves the queue before it starts, a running one is stopped. Pass the job_ids from import_source or import_status. Returns per-id results (a job that already finished is reported, not an error) and the updated queue summary. Nothing already written to the knowledge base is deleted.",
            "inputSchema": {
                "type": "object",
                "required": ["job_ids", "session_id"],
                "additionalProperties": false,
                "properties": {
                    "job_ids": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Ids of the jobs to remove (from import_source or import_status)"
                    },
                    "session_id": {
                        "type": "string",
                        "description": "Session ID returned by create_session. Required."
                    }
                }
            }
        }));
        tools.push(json!({
            "name": "import_status",
            "description": "Check the import queue and the jobs started with import_source (queued / processing / done / skipped / cancelled / failed, with document paths and errors). The `queue` object says how many are importing and waiting, the rough minutes until the queue is through, and lists articles imported unreviewed (review_status \"unreviewed\": they need a Claude check). Queued jobs show queue_position (0 = starting now, 1 = next) and eta_minutes. Pass job_ids (the ids import_source returned) and/or urls to get only those jobs; without them every job on the server is listed.",
            "inputSchema": {
                "type": "object",
                "required": ["session_id"],
                "additionalProperties": false,
                "properties": {
                    "job_ids": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Only these jobs (ids from import_source results)"
                    },
                    "urls": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Only jobs for these source URLs (variants such as utm tags, a trailing slash or youtu.be links match too)"
                    },
                    "session_id": {
                        "type": "string",
                        "description": "Session ID returned by create_session. Required."
                    }
                }
            }
        }));
        tools.push(json!({
            "name": "import_attachment",
            "description": "Host an image in the knowledge base (synchronous; returns when the file is stored). Give exactly one of `url` (a public http(s) image URL, fetched server-side — bytes never pass through you) or `content_base64` (base64 of a local image; for files you have on disk, build the request with jq/curl as described in the create tool so the bytes do not become tokens). Allowed types: png, jpeg, gif, webp and svg, sniffed from the bytes; everything else is rejected. SVG is sanitized on upload (scripts, event handlers, foreignObject and references outside the file are removed). Soft limit 5 MiB (warning), hard limit 20 MiB. Files live only under <folder>/attachments/: pass `file_path` for an exact name, or `stem` (kebab-case) and the server names it <stem>-<sha256 first 8>.<ext>; with neither, the stem is derived from the URL. Identical bytes already in the folder are not re-uploaded (created:false, deduplicated_from). Create-only unless overwrite:true, which keeps the file id and replaces the bytes (the course site may show the old bytes for up to 5 minutes). Returns JSON with path, embed, sha256, bytes, mimetype, created, overwritten, deduplicated_from, note. Put `embed` in the document, with the alt text after a bar (`![[attachments/x.png|alt text]]`; in a table row escape the bar, `\\|`): upload first, then edit the document and keep the alt text. Replacing an existing hotlink in human-written text lands as a pending change. To replace an image, use overwrite:true only for the same figure; otherwise pick a new stem. Use import_source for anything that needs processing (articles, PDFs, videos); use read to look at a hosted image.",
            "inputSchema": {
                "type": "object",
                "required": ["session_id"],
                "additionalProperties": false,
                "properties": {
                    "url": {
                        "type": "string",
                        "description": "Public http(s) URL of the image to fetch server-side. Exactly one of url / content_base64."
                    },
                    "content_base64": {
                        "type": "string",
                        "description": "Base64-encoded image bytes (standard alphabet, padding optional). Exactly one of url / content_base64."
                    },
                    "file_path": {
                        "type": "string",
                        "description": "Exact destination, e.g. 'Lens Edu/attachments/turner-fig1.png'; must be <folder>/attachments/<name>.<png|jpg|jpeg|gif|webp|svg> and the extension must match the image type. Mutually exclusive with stem."
                    },
                    "stem": {
                        "type": "string",
                        "description": "Kebab-case name base (e.g. 'turner-power-fig1'); the server appends -<sha256 first 8 hex> and the sniffed extension and stores it in the session's folder under attachments/. Mutually exclusive with file_path."
                    },
                    "mimetype": {
                        "type": "string",
                        "description": "Advisory MIME type; the bytes' magic numbers win."
                    },
                    "overwrite": {
                        "type": "boolean",
                        "description": "Replace the bytes at file_path if it already exists with different content (default false: that case is an error naming the existing hash)."
                    },
                    "session_id": {
                        "type": "string",
                        "description": "Session ID returned by create_session. Required."
                    }
                }
            }
        }));
        tools.push(json!({
            "name": "edit",
            "description": "Edit a document by replacing old_string with new_string. Read and match the clean document text, never CriticMarkup syntax, except to delete a stray delimiter (like `++}`) left from a broken suggestion. For markdown the server decides how the edit lands: it is applied directly when it only adds text or changes text the AI itself wrote, and it becomes a pending change (shown to the user for review) when it would replace or delete human-written or unattributed text, or touches existing pending changes or comments. Either way just edit — the result tells you which happened ('Made the changes' vs 'Made pending changes'); relay that briefly and do not apologize for or explain the mechanism unless asked. For Markdown in Lens Edu the result ends with a short validator check of the file (approved text after a direct change, drafts after a pending change); fix the errors it lists, and treat 'Check skipped' and 'Not checked' as not checked yet. Course checks may follow, after a blank line: likely writing problems in the paragraphs you changed, and earlier findings on the file. When Markdown gains links to articles or videos, the result can end with an External links note listing them; offer to import them with import_source and link_from. Direct changes are logged for seven days and visible to the user on the editor's Recent changes page. Pass mode: 'suggest' only when the user explicitly wants a proposal to review before it lands. You may call edit repeatedly, including over the same range; pending changes are merged and superseded automatically. For JSON and HTML: exact text replacement applied directly (no pending changes; mode 'suggest' is refused for HTML). HTML comments live beside the page (see the comments tool), so edits never break them; the result warns when an edit removes text an open comment quotes, and ends with a page check listing problems the edit introduced for the editor preview. You must read the document first.",
            "inputSchema": {
                "type": "object",
                "required": ["file_path", "old_string", "new_string", "session_id"],
                "additionalProperties": false,
                "properties": {
                    "file_path": {
                        "type": "string",
                        "description": "Path to the document (e.g. 'Lens/Photosynthesis.md')"
                    },
                    "old_string": {
                        "type": "string",
                        "description": "The exact text to find and replace. Must match exactly and be unique in the document."
                    },
                    "new_string": {
                        "type": "string",
                        "description": "The replacement text. Empty string for deletion. In Markdown, to leave a comment for human reviewers, wrap a note in comment delimiters, e.g. '{>>your note<<}'; it is automatically attributed to your session (do not add author metadata yourself). A person's comment must be kept exactly as it is or removed whole (e.g. once you fixed what it asks for, or replaced the passage it sits on); a removal becomes a pending change someone accepts, and you cannot rewrite their comment. On .html pages use the comments tool instead."
                    },
                    "session_id": {
                        "type": "string",
                        "description": "Session ID returned by create_session. Required."
                    },
                    "mode": {
                        "type": "string",
                        "enum": ["auto", "suggest"],
                        "description": "auto (default): the server applies the edit directly when safe and falls back to a pending change otherwise. suggest: always create a pending change for human review."
                    }
                }
            }
        }));
        tools.push(json!({
            "name": "comments",
            "description": "Comment threads on an HTML page (.html), like comments on a Claude artifact. Threads are stored beside the page, not in its source, and point at text in the rendered page, so they follow that text through edits and layout changes; `read` of a page lists its open threads with their ids. Actions: add (quote + body: comment on the exact visible text `quote`; if it appears several times, quote a longer unique passage or pass `occurrence`), reply (thread_id + body), resolve / reopen (thread_id, optional body as a closing note), reanchor (thread_id + quote: point a thread at text that moved or was reworded, e.g. after your edit removed what it quoted), list (all threads, resolved ones included). Quote text as a reader sees it; markup and entities are ignored and straight quotes match curly ones. Text that is not on the page is refused, except on pages whose scripts render text. For Markdown documents, comments are CriticMarkup written with edit instead.",
            "inputSchema": {
                "type": "object",
                "required": ["action", "file_path", "session_id"],
                "additionalProperties": false,
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["list", "add", "reply", "resolve", "reopen", "reanchor"]
                    },
                    "file_path": {
                        "type": "string",
                        "description": "Path to the HTML page (e.g. 'Lens/Plan.html')"
                    },
                    "thread_id": {
                        "type": "string",
                        "description": "Thread id from the read or list output (reply, resolve, reopen, reanchor)."
                    },
                    "quote": {
                        "type": "string",
                        "description": "Exact visible text the comment is about (add, reanchor)."
                    },
                    "occurrence": {
                        "type": "number",
                        "description": "1-based occurrence of quote when it appears more than once on the page."
                    },
                    "body": {
                        "type": "string",
                        "description": "Comment text (add, reply; optional closing note for resolve)."
                    },
                    "session_id": {
                        "type": "string",
                        "description": "Session ID returned by create_session. Required."
                    }
                }
            }
        }));
        tools.push(json!({
            "name": "create",
            "description": "Create a new document or file at the specified path. New files under Lens Edu/articles are blocked: use import_source (or the Lens Editor Add Article UI) so extraction, validation, mandatory LLM review, evidence, and provenance run. Existing article files remain editable. Images are not created here: use import_attachment. Supports .md (markdown — created directly, logged like a direct edit and visible on the editor's Recent changes page), .html (a self-contained page shown in the Lens Editor's sandboxed preview, like a Claude artifact. Read Lens/AI Guide/HTML Pages.md before writing one. In short: it must work at phone width (390px); scripts load only from esm.sh, esm.run, ga.jspm.io, cdn.jsdelivr.net, cdnjs.cloudflare.com, unpkg.com, cdn.tailwindcss.com and code.jquery.com, stylesheets from Google Fonts, jsDelivr, cdnjs and unpkg; <script type=\"module\"> can import react, react-dom/client, htm/react, recharts, lucide-react, d3, chart.js, three, mathjs and a few more by bare name with no build step (write React with htm, or JSX via the guide's Babel recipe); alert/confirm/prompt/print do nothing, and forms stay in the page; a page wider than a laptop screen (a board, a wide table, a dashboard) can put <meta name=\"lens-sidebars\" content=\"closed\"> in its <head> to open with the editor's sidebars closed. The result ends with a page check listing anything that will not work), and .json (raw content stored as-is). For Markdown in Lens Edu the result may end with course checks: likely writing problems in the new file's paragraphs. Markdown that links to articles or videos can end with an External links note listing them; offer to import them with import_source and link_from. To import an existing local file, don't retype its content as tokens: call upload_link and POST the file to the link it returns (needs a shell with network access, e.g. Claude Code).",
            "inputSchema": {
                "type": "object",
                "required": ["file_path", "session_id"],
                "additionalProperties": false,
                "properties": {
                    "file_path": {
                        "type": "string",
                        "description": "Path for the new file (e.g. 'Lens/NewDoc.md', 'Lens/Page.html', 'Lens Edu/data.json')"
                    },
                    "content": {
                        "type": "string",
                        "description": "Initial content, stored as-is (markdown creation is applied directly and logged for review, not wrapped as a pending suggestion)."
                    },
                    "session_id": {
                        "type": "string",
                        "description": "Session ID returned by create_session. Required."
                    }
                }
            }
        }));
        tools.push(json!({
            "name": "upload_link",
            "description": "Get a one-off link to upload a whole .md or .html file, for content too large to pass as create/edit arguments (e.g. a 500 KB page). POST the file's raw text to the link with curl (`curl -sS --fail-with-body -X POST --data-binary @file '<link>'`) from a shell with network access: the bytes never pass through you as tokens. The link is valid for 10 minutes, for this one path, and works once. A new path is created as by create; an existing file is replaced only with replace: true, by editing the lines that differ with the edit tool's rules (Markdown human-written text that changes becomes a pending suggestion; HTML applies directly). Needs a shell that can reach the relay and has the file on disk (Claude Code; in claude.ai only code execution whose network settings allow the relay host, with the file in the sandbox). Without that, use create/edit.",
            "inputSchema": {
                "type": "object",
                "required": ["file_path", "session_id"],
                "additionalProperties": false,
                "properties": {
                    "file_path": {
                        "type": "string",
                        "description": "Path of the file to create or replace (e.g. 'Lens/Concept Map.html')"
                    },
                    "replace": {
                        "type": "boolean",
                        "description": "Allow replacing the whole content of an existing file (default false: create only)."
                    },
                    "session_id": {
                        "type": "string",
                        "description": "Session ID returned by create_session. Required."
                    }
                }
            }
        }));
        tools.push(json!({
            "name": "move",
            "description": "Move or rename a file or folder. Automatically rewrites wikilinks in other documents that reference moved files. Moving a non-article into Lens Edu/articles is blocked; use import_source instead. Existing articles may be renamed within the articles folder. Moving a .md file to a .html path (e.g. 'widgets/x.md' to '/widgets/x.html') makes it an HTML page that keeps its id and its links ([[../widgets/x]] finds x.html), with the text unchanged: rewrite it into the page format yourself (for a widget, its front matter becomes a leading <!--lens-widget ... --> comment).",
            "inputSchema": {
                "type": "object",
                "required": ["new_path", "session_id"],
                "additionalProperties": false,
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Current path of the file or folder (e.g. 'Lens/Biology/Photosynthesis.md' or 'Lens/Biology'). Required unless file_path is provided."
                    },
                    "file_path": {
                        "type": "string",
                        "description": "Deprecated alias for path."
                    },
                    "new_path": {
                        "type": "string",
                        "description": "New path within the target folder, starting with '/' (e.g. '/Science/Photosynthesis.md')"
                    },
                    "target_folder": {
                        "type": "string",
                        "description": "Target folder for cross-folder moves (e.g. 'Lens Edu'). Omit to stay in the same folder."
                    },
                    "session_id": {
                        "type": "string",
                        "description": "Session ID returned by create_session. Required."
                    }
                }
            }
        }));
    }

    if writable && can_delete {
        tools.push(json!({
            "name": "meeting_doc_preview",
            "description": "Render a meeting doc (a Markdown file under 'Lens Edu/meetings/') into a new Google Doc with the platform's meeting doc renderer, the same as the editor's \"Create Google Doc\" button, and return the document's link. The relay sends the file's current text, frontmatter and pending suggestions (CriticMarkup) included, so edits made a moment ago are in it. Each call creates a new, throwaway Google Doc: edits there never come back to the relay. Rendering takes up to about a minute. If the platform cannot render the file, the error lists its messages (fix the file and call again); a 429 means too many documents were created just now. Requires an Admin or Edit token.",
            "inputSchema": {
                "type": "object",
                "required": ["file_path", "session_id"],
                "additionalProperties": false,
                "properties": {
                    "file_path": {
                        "type": "string",
                        "description": "The meeting doc, including the shared folder (e.g. 'Lens Edu/meetings/Context Accelerator/Meeting 1.md')."
                    },
                    "session_id": {
                        "type": "string",
                        "description": "Session ID returned by create_session. Required."
                    }
                }
            }
        }));
        tools.push(json!({
            "name": "delete",
            "description": "Move a file or folder to the trash: it lands under <shared folder>/_trash/ with its relative path preserved (Lens Edu/articles/x.md -> Lens Edu/_trash/articles/x.md; a folder keeps its whole subtree) and gets a trashed_at stamp. Trashed entries are purged for good after the retention period (10 days by default). To restore, move it out of _trash with the move tool. Refused while any document outside the deleted subtree still links into it: the error lists those documents; fix or remove the references first, or pass force: true to trash anyway (nothing else is touched, links stay as they are and validate_content keeps reporting them). If the trash already holds that path (same name deleted twice within the retention period) the new entry gets a -2, -3, ... suffix before the extension (a folder keeps its subtree together under Dir-2/); the returned paths are the real ones. Deleting _trash itself, a shared-folder root, or something already in the trash is an error. Requires an Admin or Edit token (Suggest tokens cannot delete). Never simulate a delete with move or edit.",
            "inputSchema": {
                "type": "object",
                "required": ["path", "session_id"],
                "additionalProperties": false,
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Path of the file or folder to trash, including the shared folder (e.g. 'Lens/Biology/Photosynthesis.md' or 'Lens/Biology'). Same conventions as move's path."
                    },
                    "force": {
                        "type": "boolean",
                        "description": "Trash even when other documents link into it (default false). Those links are left untouched."
                    },
                    "session_id": {
                        "type": "string",
                        "description": "Session ID returned by create_session. Required."
                    }
                }
            }
        }));
    }

    tools
}

/// Whether `path` (e.g. "Lens Edu/Notes/A.md") lies inside `folder`, the
/// folder a key is limited to. `None` is an all-folders key: every path is
/// inside. The match is on the exact folder name plus "/", so "Lens Edu"
/// does not cover "Lens Edu Private/...".
pub(crate) fn in_folder(path: &str, folder: Option<&str>) -> bool {
    match folder {
        None => true,
        Some(folder) => path
            .strip_prefix(folder)
            .is_some_and(|rest| rest.starts_with('/')),
    }
}

/// Dispatch a tool call to the correct handler and wrap result in MCP CallToolResult format.
pub async fn dispatch_tool(
    server: &Arc<Server>,
    name: &str,
    arguments: &Value,
    access: &McpAccess,
) -> Value {
    // Fail closed: a key limited to one folder whose folder name could not be
    // resolved (folder doc missing or unnamed) would otherwise skip every
    // folder check below and act as an all-folders key.
    if access.folder_uuid.is_some() && access.folder_name.is_none() {
        return tool_error(
            "Access denied: this key's folder could not be found on the server, so no tool can run with it. Ask for a new key.",
        );
    }

    // create_session allocates a fresh app session and returns its id.
    //
    // The LLM is responsible for passing this id back as the `session_id`
    // argument on every subsequent tool call. We do *not* store the id in the
    // transport-layer `mcp-session-id` header — see the module-level rationale
    // in `mcp/session.rs` for why session identity lives in the JSON-RPC
    // payload rather than the HTTP transport.
    if name == "create_session" {
        let human_name = arguments.get("name").and_then(|v| v.as_str());
        let model = arguments.get("model").and_then(|v| v.as_str());
        let sid = server
            .mcp_sessions
            .create_session(access.clone(), human_name, model);
        // Append curator-maintained orientation notes, if any folder the
        // token can access has an "AI Guide/_intro.md" (see session_intro).
        return match session_intro::session_intro(server, access).await {
            Some(intro) => tool_success(&format!("{}\n\n{}", sid, intro)),
            None => tool_success(&sid),
        };
    }

    // All other tools require session_id argument and validation
    let session_id = match arguments.get("session_id").and_then(|v| v.as_str()) {
        Some(sid) => sid,
        None => return tool_error("Missing required parameter: session_id. Call create_session first and pass the returned session_id."),
    };

    if server.mcp_sessions.get_session(session_id).is_none() {
        return tool_error("Invalid session_id. Call create_session to get a valid session.");
    }

    // Refresh activity so cleanup_stale doesn't evict an actively-used session.
    server.mcp_sessions.touch(session_id);

    // Defense-in-depth: block write tools for read-only access (listing an
    // HTML page's comment threads is a read)
    let comment_listing =
        name == "comments" && arguments.get("action").and_then(|v| v.as_str()) == Some("list");
    if !access.writable && WRITE_TOOLS.contains(&name) && !comment_listing {
        return tool_error("Access denied: read-only access. Cannot use write tools.");
    }
    // `meeting_doc_preview` creates a Google Doc: Admin/Edit only, as the
    // editor's button (edit links).
    if name == "meeting_doc_preview" && !access.can_delete() {
        return tool_error("Access denied: meeting_doc_preview requires an Admin or Edit token.");
    }
    // `delete` is Admin/Edit only: a Suggest token can write (its edits become
    // suggestions) but must not move files to the trash.
    if name == "delete" && !access.can_delete() {
        return tool_error(
            "Access denied: this token cannot delete. The delete tool requires an Admin or Edit token; Suggest tokens can only propose edits.",
        );
    }

    // Folder scope check: restrict tools to the allowed folder
    if let Some(ref allowed_folder) = access.folder_name {
        // A ".." segment would let a path that starts with the folder name
        // point outside it ("Lens Edu/../Lens/x.md"): refuse it outright.
        for key in [
            "file_path",
            "path",
            "link_from",
            "new_path",
            "target_folder",
        ] {
            if let Some(value) = arguments.get(key).and_then(|v| v.as_str()) {
                if value.split(['/', '\\']).any(|segment| segment == "..") {
                    return tool_error(&format!(
                        "Access denied: this key only has access to '{}'. '..' is not allowed in {}: '{}'",
                        allowed_folder, key, value
                    ));
                }
            }
        }
        // Check file_path argument
        if let Some(file_path) = arguments.get("file_path").and_then(|v| v.as_str()) {
            if !file_path.starts_with(&format!("{}/", allowed_folder))
                && file_path != *allowed_folder
            {
                return tool_error(&format!(
                    "Access denied: this key only has access to '{}'. Requested path: '{}'",
                    allowed_folder, file_path
                ));
            }
        }
        // Check path argument (glob/grep scope)
        if let Some(path) = arguments.get("path").and_then(|v| v.as_str()) {
            if !path.starts_with(&format!("{}/", allowed_folder)) && path != *allowed_folder {
                return tool_error(&format!(
                    "Access denied: this key only has access to '{}'.",
                    allowed_folder
                ));
            }
        }
        // Check link_from (import_source): the page whose links get replaced
        if let Some(link_from) = arguments.get("link_from").and_then(|v| v.as_str()) {
            if !link_from.starts_with(&format!("{}/", allowed_folder)) {
                return tool_error(&format!(
                    "Access denied: this key only has access to '{}'. Requested link_from: '{}'",
                    allowed_folder, link_from
                ));
            }
        }
        // Check target_folder for move tool
        if name == "move" {
            if let Some(target_folder) = arguments.get("target_folder").and_then(|v| v.as_str()) {
                if target_folder != *allowed_folder {
                    return tool_error(&format!(
                        "Access denied: cannot move to '{}'. This key only has access to '{}'.",
                        target_folder, allowed_folder
                    ));
                }
            }
        }
    }

    // Lazy rebuild: if the resolver has no entries but docs exist, trigger a rebuild.
    // This handles the case where docs were created after server startup (e.g. local dev).
    if server.doc_resolver().all_paths().is_empty() {
        server.doc_resolver().rebuild(server.docs());
    }

    // The folder this key is limited to (`None` = all folders), for tools
    // that gather paths or content from every folder.
    let folder = access.folder_name.as_deref();

    match name {
        "read" => match read::execute_blocks(server, session_id, arguments).await {
            Ok(blocks) => tool_success_blocks(blocks),
            Err(msg) => tool_error(&msg),
        },
        "glob" => match glob::execute_scoped(server, arguments, folder) {
            Ok(text) => tool_success(&text),
            Err(msg) => tool_error(&msg),
        },
        "get_links" => match get_links::execute_scoped(server, arguments, folder).await {
            Ok(text) => tool_success(&text),
            Err(msg) => tool_error(&msg),
        },
        "get_url" => match get_url::execute(server, arguments) {
            Ok(text) => tool_success(&text),
            Err(msg) => tool_error(&msg),
        },
        "grep" => match grep::execute_scoped(server, arguments, folder).await {
            Ok(text) => tool_success(&text),
            Err(msg) => tool_error(&msg),
        },
        "comments" => match html_comments::execute(server, session_id, arguments).await {
            Ok(text) => tool_success(&text),
            Err(msg) => tool_error(&msg),
        },
        "edit" => match edit::execute(server, session_id, arguments).await {
            Ok(text) => tool_success(&text),
            Err(msg) => tool_error(&msg),
        },
        "create" => match create_doc::execute(server, session_id, arguments).await {
            Ok(text) => tool_success(&text),
            Err(msg) => tool_error(&msg),
        },
        "upload_link" => match upload_link::execute(server, session_id, arguments).await {
            Ok(text) => tool_success(&text),
            Err(msg) => tool_error(&msg),
        },
        "move" => match move_doc::execute(server, arguments).await {
            Ok(text) => tool_success(&text),
            Err(msg) => tool_error(&msg),
        },
        "delete" => match delete_doc::execute_scoped(server, arguments, folder).await {
            Ok(text) => tool_success(&text),
            Err(msg) => tool_error(&msg),
        },
        "search" => match search::execute_scoped(server, arguments, folder).await {
            Ok(text) => tool_success(&text),
            Err(msg) => tool_error(&msg),
        },
        // `import_article` is the pre-rename alias: accepted, not advertised.
        "import_source" | "import_article" => {
            match import_source::execute(server, session_id, access, arguments).await {
                Ok(text) => tool_success(&text),
                Err(msg) => tool_error(&msg),
            }
        }
        "import_status" => match import_source::status(access, arguments).await {
            Ok(text) => tool_success(&text),
            Err(msg) => tool_error(&msg),
        },
        "import_cancel" => match import_source::cancel(access, arguments).await {
            Ok(text) => tool_success(&text),
            Err(msg) => tool_error(&msg),
        },
        "import_attachment" => {
            match import_attachment::execute(server, session_id, access, arguments).await {
                Ok(text) => tool_success(&text),
                Err(msg) => tool_error(&msg),
            }
        }
        "meeting_doc_preview" => {
            match meeting_doc_preview::execute(server, access, arguments).await {
                Ok(text) => tool_success(&text),
                Err(msg) => tool_error(&msg),
            }
        }
        "validate_content" => match validate_content::execute(server, access, arguments).await {
            Ok(text) => tool_success(&text),
            Err(msg) => tool_error(&msg),
        },
        _ => tool_error(&format!("Unknown tool: {}", name)),
    }
}

/// Wrap successful tool output in MCP CallToolResult format.
fn tool_success(text: &str) -> Value {
    json!({
        "content": [
            {
                "type": "text",
                "text": text
            }
        ],
        "isError": false
    })
}

/// Wrap pre-built MCP content blocks (text, image, ...) in CallToolResult format.
fn tool_success_blocks(blocks: Vec<Value>) -> Value {
    json!({
        "content": blocks,
        "isError": false
    })
}

/// Wrap tool error in MCP CallToolResult format (tool-level error, not protocol error).
fn tool_error(msg: &str) -> Value {
    json!({
        "content": [
            {
                "type": "text",
                "text": msg
            }
        ],
        "isError": true
    })
}

#[cfg(test)]
mod integration_tests {
    use super::test_helpers::*;
    use super::{create_doc, edit, glob, grep, read};
    use serde_json::json;

    // Prevents: read-only keys reaching a write tool through the alias name,
    // and the alias silently disappearing from dispatch.
    #[tokio::test]
    async fn readonly_key_is_refused_every_write_tool_including_aliases() {
        use y_sweet_core::share_token::McpAccess;
        let server = build_blob_test_server_with_folder().await;
        let access = McpAccess {
            writable: false,
            folder_uuid: None,
            folder_name: None,
            raw_token: None,
            role: y_sweet_core::share_token::ShareRole::Admin,
        };
        let sid = server
            .mcp_sessions
            .create_session(access.clone(), None, None);
        for name in super::WRITE_TOOLS {
            let res = super::dispatch_tool(
                &server,
                name,
                &json!({ "session_id": sid, "file_path": "Lens/x.md" }),
                &access,
            )
            .await;
            assert_eq!(res["isError"], json!(true), "{name}: {res}");
            assert!(
                res["content"][0]["text"]
                    .as_str()
                    .unwrap()
                    .contains("read-only"),
                "{name}: {res}"
            );
        }
    }

    // Prevents: a Suggest token (writable: its edits become suggestions)
    // slipping through the generic write gate into `delete`, and Admin / Edit
    // losing the tool.
    #[tokio::test]
    async fn delete_is_refused_for_suggest_and_view_but_allowed_for_admin_and_edit() {
        use super::delete_doc::tests::build_server;
        use y_sweet_core::share_token::{McpAccess, ShareRole};

        let cases: Vec<(ShareRole, bool, Option<&str>)> = vec![
            (ShareRole::View, false, Some("read-only")),
            (
                ShareRole::Suggest,
                true,
                Some("requires an Admin or Edit token"),
            ),
            (ShareRole::Edit, true, None),
            (ShareRole::Admin, true, None),
        ];
        for (role, writable, refusal) in cases {
            let server = build_server(&[(
                "/Notes/A.md",
                "11111111-1111-4111-8111-111111111111",
                "markdown",
                "plain",
            )])
            .await;
            let access = McpAccess {
                writable,
                folder_uuid: None,
                folder_name: None,
                raw_token: None,
                role,
            };
            let sid = server
                .mcp_sessions
                .create_session(access.clone(), None, None);
            let res = super::dispatch_tool(
                &server,
                "delete",
                &json!({ "session_id": sid, "path": "Lens/Notes/A.md" }),
                &access,
            )
            .await;
            let text = res["content"][0]["text"].as_str().unwrap();
            match refusal {
                Some(needle) => {
                    assert_eq!(res["isError"], json!(true), "{role:?}: {text}");
                    assert!(text.contains(needle), "{role:?}: {text}");
                    assert!(
                        !text.contains("_trash/Notes"),
                        "{role:?} must not move: {text}"
                    );
                }
                None => {
                    assert_eq!(res["isError"], json!(false), "{role:?}: {text}");
                    assert!(text.contains("Lens/_trash/Notes/A.md"), "{role:?}: {text}");
                }
            }
        }
    }

    // Prevents: a folder-scoped token trashing paths in another shared folder.
    #[tokio::test]
    async fn delete_honours_folder_scope_prefix_check() {
        use super::delete_doc::tests::build_server;
        use y_sweet_core::share_token::{McpAccess, ShareRole};

        let server = build_server(&[(
            "/Notes/A.md",
            "11111111-1111-4111-8111-111111111111",
            "markdown",
            "plain",
        )])
        .await;
        let access = McpAccess {
            writable: true,
            folder_uuid: Some("bbbb0000-0000-0000-0000-000000000000".to_string()),
            folder_name: Some("Lens Edu".to_string()),
            raw_token: None,
            role: ShareRole::Edit,
        };
        let sid = server
            .mcp_sessions
            .create_session(access.clone(), None, None);
        let res = super::dispatch_tool(
            &server,
            "delete",
            &json!({ "session_id": sid, "path": "Lens/Notes/A.md" }),
            &access,
        )
        .await;
        assert_eq!(res["isError"], json!(true), "{res}");
        let text = res["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("Access denied"), "{text}");
        assert!(text.contains("Lens Edu"), "{text}");
        // Untouched.
        let meta = super::delete_doc::tests::filemeta_snapshot(&server);
        assert!(meta.contains_key("/Notes/A.md"));
    }

    #[test]
    fn delete_tool_is_advertised_to_writers_with_trash_and_force_semantics() {
        let tools = super::tool_definitions(true, true);
        let tool = tools
            .iter()
            .find(|t| t["name"] == "delete")
            .expect("delete advertised");
        let desc = tool["description"].as_str().unwrap();
        assert!(desc.contains("_trash/"));
        assert!(desc.contains("force"));
        assert!(desc.contains("move tool"));
        assert!(desc.contains("Admin or Edit"));
        assert_eq!(
            tool["inputSchema"]["required"],
            json!(["path", "session_id"])
        );
        assert_eq!(
            tool["inputSchema"]["properties"]["force"]["type"],
            json!("boolean")
        );
        assert!(super::WRITE_TOOLS.contains(&"delete"));
        assert!(!super::tool_definitions(false, false)
            .iter()
            .any(|t| t["name"] == "delete"));
        // A Suggest token is writable but may not delete: same list as an
        // Edit token minus delete.
        let suggest = super::tool_definitions(true, false);
        assert!(!suggest.iter().any(|t| t["name"] == "delete"));
        for name in ["edit", "create", "move", "import_source"] {
            assert!(suggest.iter().any(|t| t["name"] == name), "{name}");
        }
        // ... and minus meeting_doc_preview, Admin/Edit only too.
        assert!(!suggest.iter().any(|t| t["name"] == "meeting_doc_preview"));
        assert_eq!(suggest.len() + 2, tools.len());
    }

    // Prevents: `import_article` becoming "Unknown tool" for agents whose
    // config predates the rename. Without a share token the tool fails on
    // credentials — after dispatch found it.
    #[tokio::test]
    async fn import_article_alias_dispatches_to_import_source() {
        let server = build_blob_test_server_with_folder().await;
        let sid = setup_session_no_reads(&server);
        for name in ["import_source", "import_article"] {
            let res = super::dispatch_tool(
                &server,
                name,
                &json!({ "session_id": sid, "urls": ["https://example.com/a"], "import_mode": "article" }),
                &default_access(),
            )
            .await;
            let text = res["content"][0]["text"].as_str().unwrap();
            assert!(!text.contains("Unknown tool"), "{name}: {text}");
            assert!(text.contains("no share token"), "{name}: {text}");
        }
    }

    #[test]
    fn move_schema_allows_file_path_alias_without_requiring_path() {
        let tools = super::tool_definitions(true, true);
        let move_tool = tools
            .iter()
            .find(|tool| tool["name"] == "move")
            .expect("move tool should be present");

        assert_eq!(
            move_tool["inputSchema"]["required"],
            json!(["new_path", "session_id"])
        );
        assert!(move_tool["inputSchema"]["properties"]["path"].is_object());
        assert!(move_tool["inputSchema"]["properties"]["file_path"].is_object());
    }

    #[test]
    fn import_source_schema_requires_the_shared_modes() {
        let tools = super::tool_definitions(true, true);
        let import_tool = tools
            .iter()
            .find(|tool| tool["name"] == "import_source")
            .expect("import_source tool should be present");

        assert_eq!(
            import_tool["inputSchema"]["required"],
            json!(["urls", "import_mode", "session_id"])
        );
        assert_eq!(
            import_tool["inputSchema"]["properties"]["import_mode"]["enum"],
            json!(super::import_source::ARTICLE_IMPORT_MODES)
        );
        assert!(
            import_tool["inputSchema"]["properties"]
                .get("create_lens")
                .is_none(),
            "removed create_lens option must not be advertised"
        );
    }

    // Prevents: the pre-rename alias leaking back into tools/list (agents
    // would see two tools doing the same thing) or a write tool missing from
    // the read-only block list.
    #[test]
    fn import_article_alias_is_hidden_and_every_write_tool_is_blocked_for_readers() {
        let writable = super::tool_definitions(true, true);
        assert!(
            !writable.iter().any(|t| t["name"] == "import_article"),
            "alias must not be advertised"
        );
        assert!(writable.iter().any(|t| t["name"] == "import_attachment"));
        let readonly = super::tool_definitions(false, false);
        for tool in &writable {
            let name = tool["name"].as_str().unwrap();
            if !readonly.iter().any(|t| t["name"] == name) {
                assert!(
                    super::WRITE_TOOLS.contains(&name),
                    "{name} is hidden from read-only keys but not in WRITE_TOOLS"
                );
            }
        }
        for name in super::WRITE_TOOLS {
            assert!(
                !readonly.iter().any(|t| t["name"] == name),
                "{name} must not be advertised to read-only keys"
            );
        }
    }

    #[test]
    fn descriptions_route_agents_between_the_import_tools() {
        let tools = super::tool_definitions(true, true);
        let desc = |name: &str| {
            tools
                .iter()
                .find(|t| t["name"] == name)
                .and_then(|t| t["description"].as_str())
                .map(str::to_string)
                .unwrap_or_else(|| panic!("{name} missing"))
        };
        assert!(desc("import_source").contains("import_attachment"));
        assert!(desc("import_source").contains("import_status"));
        assert!(desc("import_source").contains("import_cancel"));
        assert!(desc("import_source").contains("queue"));
        assert!(desc("import_status").contains("unreviewed"));
        assert!(desc("import_cancel").contains("queue"));
        assert!(desc("import_attachment").contains("import_source"));
        assert!(desc("import_attachment").contains("content_base64"));
        assert!(desc("import_attachment").contains("5 minutes"));
        assert!(desc("read").contains("image"));
        assert!(desc("create").contains("import_attachment"));
        assert!(desc("create").contains("import_source"));
        assert!(!desc("create").contains("import_article"));
    }

    // Prevents: the swap being undiscoverable, or link_from becoming required
    // and breaking every plain import
    #[test]
    fn import_source_advertises_link_from_as_optional() {
        let tools = super::tool_definitions(true, true);
        let tool = |name: &str| tools.iter().find(|t| t["name"] == name).unwrap();
        let import = tool("import_source");
        assert_eq!(
            import["inputSchema"]["properties"]["link_from"]["type"],
            json!("string")
        );
        let schema = import["inputSchema"]["properties"]["link_from"]["description"]
            .as_str()
            .unwrap();
        assert!(schema.contains("Lens Edu"), "{schema}");
        let description = import["description"].as_str().unwrap();
        assert!(description.contains("link_from"), "{description}");
        for name in ["create", "edit"] {
            let description = tool(name)["description"].as_str().unwrap();
            assert!(description.contains("External links"), "{description}");
            assert!(description.contains("link_from"), "{description}");
        }
    }

    // Prevents: a folder-scoped key rewriting a page in a folder it cannot
    // reach, by naming it in link_from (the scope check reads file_path/path).
    // Runs before the tool, so no share token is needed to see the refusal.
    #[tokio::test]
    async fn link_from_honours_the_folder_scope() {
        use y_sweet_core::share_token::{McpAccess, ShareRole};
        let server = build_blob_test_server_with_folder().await;
        let access = McpAccess {
            writable: true,
            folder_uuid: None,
            folder_name: Some("Lens Edu".to_string()),
            raw_token: None,
            role: ShareRole::Edit,
        };
        let sid = server
            .mcp_sessions
            .create_session(access.clone(), None, None);
        for link_from in ["Lens/a.md", "Lens Edu Extra/a.md"] {
            let res = super::dispatch_tool(
                &server,
                "import_source",
                &json!({
                    "session_id": sid,
                    "urls": ["https://example.com/a"],
                    "import_mode": "article",
                    "link_from": link_from
                }),
                &access,
            )
            .await;
            assert_eq!(res["isError"], json!(true), "{res}");
            let text = res["content"][0]["text"].as_str().unwrap();
            assert!(text.contains("Access denied"), "{link_from}: {text}");
        }
    }

    #[test]
    fn edit_schema_explains_auto_mode_and_suggest_override() {
        let tools = super::tool_definitions(true, true);
        let description = tools
            .iter()
            .find(|tool| tool["name"] == "edit")
            .and_then(|tool| tool["description"].as_str())
            .expect("edit tool should have a description");

        assert!(description.contains("applied directly"));
        assert!(description.contains("human-written or unattributed text"));
        assert!(description.contains("Made pending changes"));
        assert!(description.contains("mode: 'suggest'"));
        let mode = tools
            .iter()
            .find(|tool| tool["name"] == "edit")
            .map(|tool| tool["inputSchema"]["properties"]["mode"].clone())
            .expect("edit tool should declare mode");
        assert_eq!(mode["enum"], serde_json::json!(["auto", "suggest"]));
    }

    #[tokio::test]
    async fn dispatch_get_url_end_to_end() {
        use y_sweet_core::share_token::McpAccess;

        let server = build_blob_test_server_with_folder().await;
        let access = McpAccess {
            writable: true,
            folder_uuid: None,
            folder_name: None,
            raw_token: None,
            role: y_sweet_core::share_token::ShareRole::Admin,
        };

        // get_url must be advertised even for read-only sessions.
        assert!(
            super::tool_definitions(false, false)
                .iter()
                .any(|t| t["name"] == "get_url"),
            "get_url should be advertised for read-only sessions"
        );

        // Drive the real MCP entrypoint: create_session -> create -> get_url.
        let sess = super::dispatch_tool(
            &server,
            "create_session",
            &json!({ "name": "Test" }),
            &access,
        )
        .await;
        let sid = sess["content"][0]["text"].as_str().unwrap().to_string();

        let created = super::dispatch_tool(
            &server,
            "create",
            &json!({ "file_path": "Lens/Doc.md", "content": "hello", "session_id": sid }),
            &access,
        )
        .await;
        assert_eq!(created["isError"], json!(false), "create failed: {created}");

        let res = super::dispatch_tool(
            &server,
            "get_url",
            &json!({ "file_path": "Lens/Doc.md", "session_id": sid }),
            &access,
        )
        .await;
        assert_eq!(res["isError"], json!(false), "get_url errored: {res}");

        // The URL must embed the doc's real, freshly generated prefix.
        let text = res["content"][0]["text"].as_str().unwrap();
        let uuid = server
            .doc_resolver()
            .resolve_path("Lens/Doc.md")
            .unwrap()
            .uuid;
        let prefix = &uuid[..8];
        assert!(
            text.contains(&format!("{}/Lens/Doc.md", prefix)),
            "URL should embed the real doc prefix {prefix}, got: {text}"
        );
    }

    #[tokio::test]
    async fn json_file_create_read_edit_roundtrip() {
        let server = build_blob_test_server_with_folder().await;
        let sid = setup_session_no_reads(&server);

        // 1. Create JSON file
        let create_result = create_doc::execute(
            &server,
            &sid,
            &json!({
                "file_path": "Lens/config.json",
                "content": r#"{"version": 1, "name": "test"}"#,
            }),
        )
        .await
        .unwrap();
        assert!(
            create_result.contains("Created"),
            "Create result: {}",
            create_result
        );

        // 2. Glob finds it
        let glob_result = glob::execute(
            &server,
            &json!({
                "pattern": "**/*.json",
                "session_id": sid,
            }),
        )
        .unwrap();
        assert!(
            glob_result.contains("config.json"),
            "Glob should find JSON: {}",
            glob_result
        );

        // 3. Read it (also marks as read for edit)
        let read_result = read::execute(
            &server,
            &sid,
            &json!({
                "file_path": "Lens/config.json",
                "session_id": sid,
            }),
        )
        .await
        .unwrap();
        assert!(
            read_result.contains(r#""version": 1"#),
            "Read should contain version: {}",
            read_result
        );

        // 4. Edit it
        let edit_result = edit::execute(
            &server,
            &sid,
            &json!({
                "file_path": "Lens/config.json",
                "old_string": r#""version": 1"#,
                "new_string": r#""version": 2"#,
                "session_id": sid,
            }),
        )
        .await
        .unwrap();
        assert!(
            edit_result.contains("Edited"),
            "Edit result: {}",
            edit_result
        );

        // 5. Read again to verify edit persisted
        let read_result2 = read::execute(
            &server,
            &sid,
            &json!({
                "file_path": "Lens/config.json",
                "session_id": sid,
            }),
        )
        .await
        .unwrap();
        assert!(
            read_result2.contains(r#""version": 2"#),
            "Should have v2: {}",
            read_result2
        );
        assert!(
            !read_result2.contains(r#""version": 1"#),
            "Should not have v1: {}",
            read_result2
        );

        // 6. Grep finds content
        let grep_result = grep::execute(
            &server,
            &json!({
                "pattern": "test",
                "session_id": sid,
            }),
        )
        .await
        .unwrap();
        assert!(
            grep_result.contains("config.json"),
            "Grep should find: {}",
            grep_result
        );
    }
}
