//! MCP `meeting_doc_preview`: render a meeting doc (`Lens Edu/meetings/*.md`)
//! into a new Google Doc with lens-platform's
//! `POST /api/content/meeting-doc-preview`, the same call the editor's
//! "Create Google Doc" button makes through the editor server
//! (`lens-editor/server/meeting-doc/routes.ts`).
//!
//! The relay sends the document's current text, CriticMarkup and frontmatter
//! included, as `{"path": "meetings/...", "text": ...}` (path relative to the
//! Lens Edu folder), with the platform URL and key of `validate_content`
//! (`LENS_PLATFORM_URL`, `ADHOC_VALIDATION_SECRET`). The platform answers
//! 200 `{url, document_id}`, or 422/429/503 `{errors: [...]}`.
//!
//! Admin and Edit tokens only, as the editor's button: every call creates a
//! Google Doc.

use super::validate_content::{content_path, platform_client, Platform, CONTENT_FOLDER};
use crate::server::Server;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use y_sweet_core::share_token::McpAccess;

const PREVIEW_PATH: &str = "/api/content/meeting-doc-preview";
const MEETINGS_DIR: &str = "meetings/";
/// The platform renders for up to about a minute.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
/// The editor server's cap (`MAX_TEXT_CHARS`); a meeting doc is a few pages.
const MAX_TEXT_CHARS: usize = 1_000_000;
/// Messages of an error answer the reply lists at most.
const MAX_MESSAGES: usize = 20;

/// Execute the `meeting_doc_preview` tool.
pub async fn execute(
    server: &Arc<Server>,
    access: &McpAccess,
    arguments: &Value,
) -> Result<String, String> {
    let platform = Platform::from_env().map_err(|_| {
        "Error: meeting_doc_preview is not configured on this relay (ADHOC_VALIDATION_SECRET unset).".to_string()
    })?;
    execute_with_platform(server, access, arguments, &platform, REQUEST_TIMEOUT).await
}

pub async fn execute_with_platform(
    server: &Arc<Server>,
    access: &McpAccess,
    arguments: &Value,
    platform: &Platform,
    timeout: Duration,
) -> Result<String, String> {
    let token_folder = access.folder_name.as_deref().unwrap_or(CONTENT_FOLDER);
    if token_folder != CONTENT_FOLDER {
        return Err(format!(
            "Error: meeting docs live in the '{}' folder; this key is for '{}'.",
            CONTENT_FOLDER, token_folder
        ));
    }
    let requested = arguments
        .get("file_path")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Error: file_path is required (e.g. 'Lens Edu/meetings/Context Accelerator/Meeting 1.md').".to_string())?;
    let not_meeting_doc = || {
        format!(
            "Error: meeting_doc_preview renders Markdown files under '{}/{}' only; '{}' is not one.",
            CONTENT_FOLDER, MEETINGS_DIR, requested
        )
    };
    let resolver = server.doc_resolver();
    let info = resolver.resolve_path(requested);
    let path = info
        .as_ref()
        .and_then(|info| resolver.path_for_uuid(&info.uuid))
        .unwrap_or_else(|| requested.to_string());
    let rel = content_path(&path)
        .filter(|rel| is_meeting_doc(rel))
        .ok_or_else(not_meeting_doc)?
        .to_string();
    let info = info.ok_or_else(|| format!("Error: file not found: {}", requested))?;
    let text = super::grep::read_doc_content(server, &info.doc_id, &path)
        .await
        .ok_or_else(|| format!("Error: could not read {}", path))?;
    if text.chars().count() > MAX_TEXT_CHARS {
        return Err(format!(
            "Error: {} is too long to render (more than {} characters).",
            path, MAX_TEXT_CHARS
        ));
    }

    let url = format!("{}{}", platform.url.trim_end_matches('/'), PREVIEW_PATH);
    let resp = platform_client()
        .post(&url)
        .timeout(timeout)
        .header("X-Validation-Key", &platform.secret)
        .json(&json!({ "path": rel, "text": text }))
        .send()
        .await
        .map_err(|e| no_answer(&e, timeout, platform))?;
    let status = resp.status().as_u16();
    let retry_after = resp
        .headers()
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        // Seconds only; an HTTP date is left out of the reply.
        .and_then(|v| v.trim().parse::<u64>().ok());
    let body = resp
        .text()
        .await
        .map_err(|e| no_answer(&e, timeout, platform))?;
    let answer: Value = serde_json::from_str(&body).unwrap_or(Value::Null);

    match status {
        200 => {
            let doc_url = answer
                .get("url")
                .and_then(|v| v.as_str())
                .filter(|u| u.starts_with("https://"))
                .ok_or_else(|| {
                    "Error: the platform answered without a link to the document.".to_string()
                })?;
            Ok(format!(
                "Google Doc created from the relay's current text of {}:\n{}\nIt is a new, throwaway copy: edits there do not come back to the relay.",
                path, doc_url
            ))
        }
        422 | 429 | 503 => {
            let messages = messages_of(&answer);
            let mut reply = match status {
                422 => "Error: the platform could not render this meeting doc:".to_string(),
                429 => "Error: too many Google Docs created just now (429).".to_string(),
                _ => "Error: the platform cannot create Google Docs right now (503).".to_string(),
            };
            for message in messages.iter().take(MAX_MESSAGES) {
                reply.push_str("\n- ");
                reply.push_str(message);
            }
            if messages.len() > MAX_MESSAGES {
                reply.push_str(&format!("\n- … and {} more", messages.len() - MAX_MESSAGES));
            }
            if let Some(after) = retry_after {
                reply.push_str(&format!("\nTry again after {} s.", after));
            }
            Err(reply)
        }
        404 => Err(format!(
            "Error: the platform at {} does not offer meeting doc previews yet.",
            platform.url
        )),
        other => Err(format!(
            "Error: the platform answered {} to the meeting doc preview.",
            other
        )),
    }
}

/// `meetings/<...>.md`: relative, no empty, `.`, `..` or `.md`-only parts, no
/// backslash; the same rule as the editor server's `isMeetingDocPath`.
fn is_meeting_doc(rel: &str) -> bool {
    rel.starts_with(MEETINGS_DIR)
        && rel.ends_with(".md")
        && !rel.contains('\\')
        && !rel.contains('\0')
        && rel
            .split('/')
            .all(|part| !matches!(part, "" | "." | ".." | ".md"))
}

/// The platform's messages: `{"errors": [...]}`, or FastAPI's `{"detail": "..."}`.
fn messages_of(answer: &Value) -> Vec<String> {
    if let Some(errors) = answer.get("errors").and_then(|v| v.as_array()) {
        return errors
            .iter()
            .filter_map(|e| e.as_str())
            .filter(|e| !e.trim().is_empty())
            .map(str::to_string)
            .collect();
    }
    answer
        .get("detail")
        .and_then(|v| v.as_str())
        .map(|d| vec![d.to_string()])
        .unwrap_or_default()
}

fn no_answer(e: &reqwest::Error, timeout: Duration, platform: &Platform) -> String {
    if e.is_timeout() {
        format!(
            "Error: the platform did not answer within {} s. Try again in a minute.",
            timeout.as_secs()
        )
    } else {
        format!(
            "Error: could not reach the platform at {}: {}",
            platform.url, e
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::tools::test_helpers::*;
    use y_sweet_core::share_token::ShareRole;

    const EDU: &str = "Lens Edu";
    const MEETING: &str = "# Meeting 1\n{++new agenda item++}\n";

    async fn edu_server() -> Arc<Server> {
        build_test_server_in(
            EDU,
            &[
                (
                    "/meetings/Context Accelerator/Meeting 1.md",
                    "dddd0000-0000-0000-0000-000000000001",
                    MEETING,
                ),
                (
                    "/Lenses/A.md",
                    "dddd0000-0000-0000-0000-000000000002",
                    "# A",
                ),
            ],
        )
        .await
    }

    fn edu_access() -> McpAccess {
        McpAccess {
            writable: true,
            folder_uuid: Some(FOLDER0_UUID.to_string()),
            folder_name: Some(EDU.to_string()),
            raw_token: None,
            role: ShareRole::Edit,
        }
    }

    async fn call(mock: &MockPlatform, path: &str) -> Result<String, String> {
        execute_with_platform(
            &edu_server().await,
            &edu_access(),
            &json!({ "file_path": path }),
            &mock.platform(),
            Duration::from_secs(5),
        )
        .await
    }

    // Prevents: the call sending a folder-prefixed path, the cooked text
    // instead of the raw CriticMarkup, or the wrong key.
    #[tokio::test]
    async fn sends_the_relay_text_and_returns_the_document_link() {
        let mock = mock_meeting_doc_platform(vec![MockReply::ok(json!({
            "url": "https://docs.google.com/document/d/abc/edit", "document_id": "abc"
        }))])
        .await;

        let reply = call(&mock, "Lens Edu/meetings/Context Accelerator/Meeting 1.md")
            .await
            .expect("preview should succeed");

        assert!(
            reply.contains("https://docs.google.com/document/d/abc/edit"),
            "{reply}"
        );
        let requests = mock.requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].path, PREVIEW_PATH);
        assert_eq!(requests[0].key, "sek");
        assert_eq!(
            requests[0].body,
            json!({"path": "meetings/Context Accelerator/Meeting 1.md", "text": MEETING})
        );
    }

    #[tokio::test]
    async fn finds_the_file_without_its_extension() {
        let mock = mock_meeting_doc_platform(vec![MockReply::ok(json!({
            "url": "https://docs.google.com/document/d/abc/edit", "document_id": "abc"
        }))])
        .await;
        call(&mock, "Lens Edu/meetings/Context Accelerator/Meeting 1")
            .await
            .expect("preview should succeed");
        assert_eq!(
            mock.requests()[0].body["path"],
            "meetings/Context Accelerator/Meeting 1.md"
        );
    }

    #[tokio::test]
    async fn refuses_files_that_are_not_meeting_docs_without_asking_the_platform() {
        let mock = mock_meeting_doc_platform(vec![MockReply::ok(json!({}))]).await;
        for path in [
            "Lens Edu/Lenses/A.md",
            "Lens/meetings/X.md",
            "Lens Edu/meetings",
        ] {
            let err = call(&mock, path).await.unwrap_err();
            assert!(err.contains("Lens Edu/meetings/"), "{path}: {err}");
        }
        let err = call(&mock, "Lens Edu/meetings/Missing.md")
            .await
            .unwrap_err();
        assert!(err.contains("file not found"), "{err}");
        assert!(mock.requests().is_empty());
    }

    #[tokio::test]
    async fn reports_the_platform_messages() {
        let mock = mock_meeting_doc_platform(vec![MockReply::status(422)
            .body(json!({"errors": ["Line 3: unknown section", "Missing title"]}))])
        .await;
        let err = call(&mock, "Lens Edu/meetings/Context Accelerator/Meeting 1.md")
            .await
            .unwrap_err();
        assert!(err.contains("could not render"), "{err}");
        assert!(
            err.contains("\n- Line 3: unknown section\n- Missing title"),
            "{err}"
        );

        let busy = mock_meeting_doc_platform(vec![MockReply::status(429)
            .body(json!({"errors": ["Rate limit: 10 per hour"]}))
            .retry_after(60)])
        .await;
        let err = call(&busy, "Lens Edu/meetings/Context Accelerator/Meeting 1.md")
            .await
            .unwrap_err();
        assert!(err.contains("429"), "{err}");
        assert!(err.contains("Rate limit: 10 per hour"), "{err}");
        assert!(err.contains("Try again after 60 s"), "{err}");
    }

    #[tokio::test]
    async fn leaves_out_a_retry_after_that_is_a_date() {
        let busy = mock_meeting_doc_platform(vec![MockReply::status(503)
            .body(json!({"errors": ["Google is slow"]}))
            .retry_after("Wed, 21 Oct 2026 07:28:00 GMT")])
        .await;
        let err = call(&busy, "Lens Edu/meetings/Context Accelerator/Meeting 1.md")
            .await
            .unwrap_err();
        assert!(err.contains("Google is slow"), "{err}");
        assert!(!err.contains("Try again after"), "{err}");
    }

    #[tokio::test]
    async fn says_when_the_platform_lacks_the_endpoint_or_gives_no_link() {
        let missing = mock_meeting_doc_platform(vec![MockReply::status(404)]).await;
        let err = call(
            &missing,
            "Lens Edu/meetings/Context Accelerator/Meeting 1.md",
        )
        .await
        .unwrap_err();
        assert!(
            err.contains("does not offer meeting doc previews yet"),
            "{err}"
        );

        let no_link =
            mock_meeting_doc_platform(vec![MockReply::ok(json!({"url": "javascript:x"}))]).await;
        let err = call(
            &no_link,
            "Lens Edu/meetings/Context Accelerator/Meeting 1.md",
        )
        .await
        .unwrap_err();
        assert!(err.contains("without a link"), "{err}");
    }

    #[tokio::test]
    async fn says_when_the_platform_does_not_answer_in_time() {
        let slow =
            mock_meeting_doc_platform(vec![MockReply::ok(json!({})).delay(Duration::from_secs(5))])
                .await;
        let err = execute_with_platform(
            &edu_server().await,
            &edu_access(),
            &json!({ "file_path": "Lens Edu/meetings/Context Accelerator/Meeting 1.md" }),
            &slow.platform(),
            Duration::from_millis(200),
        )
        .await
        .unwrap_err();
        assert!(err.contains("did not answer"), "{err}");
    }

    #[tokio::test]
    async fn refuses_keys_for_other_folders() {
        let mock = mock_meeting_doc_platform(vec![MockReply::ok(json!({}))]).await;
        let access = McpAccess {
            folder_name: Some("Lens".to_string()),
            ..edu_access()
        };
        let err = execute_with_platform(
            &edu_server().await,
            &access,
            &json!({ "file_path": "Lens/meetings/X.md" }),
            &mock.platform(),
            Duration::from_secs(5),
        )
        .await
        .unwrap_err();
        assert!(err.contains("this key is for 'Lens'"), "{err}");
        assert!(mock.requests().is_empty());
    }

    // Prevents: a Suggest or View token creating Google Docs (the editor's
    // button needs an edit link too).
    #[tokio::test]
    async fn dispatch_refuses_suggest_and_view_tokens() {
        let server = edu_server().await;
        for (role, writable) in [(ShareRole::Suggest, true), (ShareRole::View, false)] {
            let access = McpAccess {
                writable,
                role,
                ..edu_access()
            };
            let sid = server
                .mcp_sessions
                .create_session(access.clone(), None, None);
            let res = super::super::dispatch_tool(
                &server,
                "meeting_doc_preview",
                &json!({ "session_id": sid, "file_path": "Lens Edu/meetings/Context Accelerator/Meeting 1.md" }),
                &access,
            )
            .await;
            assert_eq!(res["isError"], json!(true), "{role:?}: {res}");
            assert!(
                res["content"][0]["text"]
                    .as_str()
                    .unwrap()
                    .contains("Access denied"),
                "{role:?}: {res}"
            );
        }
    }

    #[test]
    fn meeting_doc_rule() {
        assert!(is_meeting_doc("meetings/X.md"));
        assert!(is_meeting_doc("meetings/A/B/X.md"));
        assert!(!is_meeting_doc("meetings/.md"));
        assert!(!is_meeting_doc("meetings/A/.md"));
        assert!(!is_meeting_doc("meetings/X.html"));
        assert!(!is_meeting_doc("Meetings/X.md"));
        assert!(!is_meeting_doc("Lenses/X.md"));
        assert!(!is_meeting_doc("meetings//X.md"));
        assert!(!is_meeting_doc("meetings/../Lenses/X.md"));
        assert!(!is_meeting_doc("meetings/./X.md"));
        assert!(!is_meeting_doc("meetings\\X.md"));
        assert!(!is_meeting_doc("meetings/"));
    }
}
