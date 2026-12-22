use crate::server::Server;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use y_sweet_core::doc_sync::DocWithSyncKv;
use y_sweet_core::share_token::McpAccess;
use yrs::{Any, Doc, GetString, Map, ReadTxn, Text, Transact, WriteTxn};

pub(crate) fn default_access() -> McpAccess {
    McpAccess {
        writable: true,
        folder_uuid: None,
        folder_name: None,
        raw_token: None,
        role: y_sweet_core::share_token::ShareRole::Admin,
    }
}

pub(crate) const RELAY_ID: &str = "cb696037-0f72-4e93-8717-4e433129d789";
pub(crate) const FOLDER0_UUID: &str = "aaaa0000-0000-0000-0000-000000000000";

pub(crate) fn folder0_id() -> String {
    format!("{}-{}", RELAY_ID, FOLDER0_UUID)
}

pub(crate) fn set_folder_name(doc: &Doc, name: &str) {
    let mut txn = doc.transact_mut();
    let config = txn.get_or_insert_map("folder_config");
    config.insert(&mut txn, "name", Any::String(name.into()));
}

/// Create a folder Y.Doc with filemeta_v0 populated.
pub(crate) fn create_folder_doc(entries: &[(&str, &str)]) -> Doc {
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

/// Create a test server with docs and a session with the doc marked as read.
pub(crate) async fn build_test_server(entries: &[(&str, &str, &str)]) -> Arc<Server> {
    build_test_server_in("Lens", entries).await
}

/// [`build_test_server`] with the folder named `folder` (e.g. "Lens Edu").
pub(crate) async fn build_test_server_in(
    folder: &str,
    entries: &[(&str, &str, &str)],
) -> Arc<Server> {
    let server = Server::new_for_test();

    let filemeta_entries: Vec<(&str, &str)> = entries
        .iter()
        .map(|(path, uuid, _)| (*path, *uuid))
        .collect();
    let folder_doc = create_folder_doc(&filemeta_entries);
    set_folder_name(&folder_doc, folder);

    let resolver = server.doc_resolver();
    resolver.update_folder_from_doc(&folder0_id(), &folder_doc);

    for (_, uuid, content) in entries {
        let doc_id = format!("{}-{}", RELAY_ID, uuid);
        let content_owned = content.to_string();
        let dwskv = DocWithSyncKv::new(&doc_id, None, || (), None)
            .await
            .expect("Failed to create test DocWithSyncKv");

        {
            let awareness = dwskv.awareness();
            let mut guard = awareness.write().unwrap();
            let mut txn = guard.doc.transact_mut();
            let text = txn.get_or_insert_text("contents");
            text.insert(&mut txn, 0, &content_owned);
        }

        server.docs().insert(doc_id, dwskv);
    }

    server
}

/// Load folder 0 named `folder` with `entries` as Markdown files into
/// `server.docs()` and the resolver, as in production.
async fn insert_indexed_folder_doc(
    server: &Arc<Server>,
    folder: &str,
    entries: &[(&str, &str, &str)],
) {
    let folder_doc_id = folder0_id();
    let dwskv = DocWithSyncKv::new(&folder_doc_id, None, || (), None)
        .await
        .expect("Failed to create folder DocWithSyncKv");
    {
        let awareness = dwskv.awareness();
        let guard = awareness.write().unwrap();
        let mut txn = guard.doc.transact_mut();
        let filemeta = txn.get_or_insert_map("filemeta_v0");
        for (path, uuid, _) in entries {
            let mut map = HashMap::new();
            map.insert("id".to_string(), Any::String((*uuid).into()));
            map.insert("type".to_string(), Any::String("markdown".into()));
            map.insert("version".to_string(), Any::Number(0.0));
            filemeta.insert(&mut txn, *path, Any::Map(map.into()));
        }
        let config = txn.get_or_insert_map("folder_config");
        config.insert(&mut txn, "name", Any::String(folder.into()));
    }
    server.docs().insert(folder_doc_id.clone(), dwskv);
    server
        .doc_resolver()
        .update_folder(&folder_doc_id, server.docs());
}

/// Build folder 0's `backlinks_v0` with the link indexer from the wikilinks
/// of `entries` (all loaded in `server.docs()`).
fn index_entries(server: &Arc<Server>, entries: &[(&str, &str, &str)]) {
    let folder_awareness = server.docs().get(&folder0_id()).unwrap().awareness();
    for (_, uuid, _) in entries {
        let doc_id = format!("{}-{}", RELAY_ID, uuid);
        let content_awareness = server.docs().get(&doc_id).unwrap().awareness();
        let content = content_awareness.read().unwrap();
        let folder_guard = folder_awareness.read().unwrap();
        y_sweet_core::link_indexer::index_content_into_folders(
            uuid,
            &content.doc,
            &[&folder_guard.doc],
        )
        .expect("indexing should succeed");
    }
}

/// [`build_test_server_in`], but with the folder doc loaded in
/// `server.docs()` and its `backlinks_v0` built by the link indexer from the
/// documents' wikilinks, as in production (for features that read backlinks).
pub(crate) async fn build_indexed_test_server_in(
    folder: &str,
    entries: &[(&str, &str, &str)],
) -> Arc<Server> {
    let server = build_test_server_in(folder, entries).await;
    insert_indexed_folder_doc(&server, folder, entries).await;
    index_entries(&server, entries);
    server
}

/// [`build_indexed_test_server_in`] on a server with an in-memory store: each
/// document is loaded through `load_doc` and persisted, so a test can evict
/// it from `server.docs()` (as GC does) and have `ensure_doc_loaded` reload it.
pub(crate) async fn build_indexed_store_test_server_in(
    folder: &str,
    entries: &[(&str, &str, &str)],
) -> Arc<Server> {
    let server = server_with_store(MemoryStore::with_delay(Duration::ZERO)).await;
    insert_indexed_folder_doc(&server, folder, entries).await;
    for (_, uuid, content) in entries {
        let doc_id = format!("{}-{}", RELAY_ID, uuid);
        server.load_doc(&doc_id, None).await.expect("load_doc");
        let awareness = server.docs().get(&doc_id).unwrap().awareness();
        {
            let guard = awareness.write().unwrap();
            let mut txn = guard.doc.transact_mut();
            let text = txn.get_or_insert_text("contents");
            text.insert(&mut txn, 0, content);
        }
        let sync_kv = server.docs().get(&doc_id).unwrap().sync_kv();
        sync_kv.persist().await.expect("persist");
    }
    index_entries(&server, entries);
    server
}

/// Create a session with a doc marked as already read.
pub(crate) fn setup_session_with_read(server: &Arc<Server>, doc_id: &str) -> String {
    let sid = server
        .mcp_sessions
        .create_session(default_access(), None, None);
    if let Some(mut session) = server.mcp_sessions.get_session_mut(&sid) {
        session.read_docs.insert(doc_id.to_string());
    }
    sid
}

/// Create a session WITHOUT any docs marked as read.
pub(crate) fn setup_session_no_reads(server: &Arc<Server>) -> String {
    server
        .mcp_sessions
        .create_session(default_access(), None, None)
}

/// Build a test server with a blob file in the store and filemeta entry with hash.
///
/// `path` should be like "/data.json" (the in-folder path with leading slash).
/// `uuid` is the document UUID. `content` is the blob content to store.
pub(crate) async fn build_blob_test_server_with_file(
    path: &str,
    uuid: &str,
    content: &str,
) -> Arc<Server> {
    build_blob_test_server_with_bytes(path, uuid, content.as_bytes(), "application/json").await
}

/// Like [`build_blob_test_server_with_file`] for arbitrary bytes and mimetype
/// (image attachments are registered as filemeta type "image").
pub(crate) async fn build_blob_test_server_with_bytes(
    path: &str,
    uuid: &str,
    content: &[u8],
    mimetype: &str,
) -> Arc<Server> {
    build_slow_blob_test_server(&[(path, uuid, content, mimetype)], Duration::ZERO).await
}

/// Like [`build_blob_test_server_with_bytes`] for several `(path, uuid,
/// content, mimetype)` files, in a store whose every read waits `delay`.
pub(crate) async fn build_slow_blob_test_server(
    files: &[(&str, &str, &[u8], &str)],
    delay: Duration,
) -> Arc<Server> {
    use sha2::{Digest, Sha256};

    let store = MemoryStore::with_delay(delay);
    let mut filemeta_entries = Vec::new();
    for (path, uuid, content, mimetype) in files {
        let hash = format!("{:x}", Sha256::digest(content));
        let doc_id = format!("{}-{}", RELAY_ID, uuid);
        store
            .data
            .insert(format!("files/{}/{}", doc_id, hash), content.to_vec());
        filemeta_entries.push((*path, *uuid, hash, *mimetype));
    }
    let server = server_with_store(store).await;

    // Create and load folder DocWithSyncKv with filemeta entries including hash
    let folder_doc_id = folder0_id();
    let dwskv = DocWithSyncKv::new(&folder_doc_id, None, || (), None)
        .await
        .expect("Failed to create folder DocWithSyncKv");

    {
        let awareness = dwskv.awareness();
        let guard = awareness.write().unwrap();
        let mut txn = guard.doc.transact_mut();
        let filemeta = txn.get_or_insert_map("filemeta_v0");
        for (path, uuid, hash, mimetype) in filemeta_entries {
            let mut map = HashMap::new();
            let entry_type = if mimetype.starts_with("image/") {
                "image"
            } else {
                "file"
            };
            map.insert("id".to_string(), Any::String(uuid.into()));
            map.insert("type".to_string(), Any::String(entry_type.into()));
            map.insert("version".to_string(), Any::Number(0.0));
            map.insert("hash".to_string(), Any::String(hash.into()));
            map.insert("mimetype".to_string(), Any::String(mimetype.into()));
            map.insert(
                "synctime".to_string(),
                Any::Number(
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_millis() as f64,
                ),
            );
            filemeta.insert(&mut txn, path, Any::Map(map.into()));
        }
        let config = txn.get_or_insert_map("folder_config");
        config.insert(&mut txn, "name", Any::String("Lens".into()));
    }

    server.docs().insert(folder_doc_id.clone(), dwskv);

    // Update resolver from the loaded folder doc
    {
        let doc_ref = server.docs().get(&folder_doc_id).unwrap();
        let awareness = doc_ref.awareness();
        let guard = awareness.read().unwrap();
        server
            .doc_resolver()
            .update_folder_from_doc(&folder_doc_id, &guard.doc);
    }

    server
}

/// An in-memory store for tests. Every read waits `delay` first, as R2 can
/// after a restart.
struct MemoryStore {
    data: Arc<dashmap::DashMap<String, Vec<u8>>>,
    delay: Duration,
}

impl MemoryStore {
    fn with_delay(delay: Duration) -> Self {
        Self {
            data: Arc::default(),
            delay,
        }
    }
}

#[async_trait::async_trait]
impl y_sweet_core::store::Store for MemoryStore {
    async fn init(&self) -> y_sweet_core::store::Result<()> {
        Ok(())
    }
    async fn get(&self, key: &str) -> y_sweet_core::store::Result<Option<Vec<u8>>> {
        if !self.delay.is_zero() {
            tokio::time::sleep(self.delay).await;
        }
        Ok(self.data.get(key).map(|v| v.clone()))
    }
    async fn set(&self, key: &str, value: Vec<u8>) -> y_sweet_core::store::Result<()> {
        self.data.insert(key.to_owned(), value);
        Ok(())
    }
    async fn remove(&self, key: &str) -> y_sweet_core::store::Result<()> {
        self.data.remove(key);
        Ok(())
    }
    async fn exists(&self, key: &str) -> y_sweet_core::store::Result<bool> {
        Ok(self.data.contains_key(key))
    }
}

/// A server without workers on `store`.
async fn server_with_store(store: MemoryStore) -> Arc<Server> {
    Arc::new(
        Server::new_without_workers(
            Some(Box::new(store)),
            Duration::from_secs(60),
            None,
            None,
            Vec::new(),
            tokio_util::sync::CancellationToken::new(),
            false,
            None,
        )
        .await
        .expect("server creation should succeed"),
    )
}

/// Build a test server with a store and a loaded folder doc (for create_blob_file tests).
///
/// The server has:
/// - An in-memory store (required for blob writes)
/// - A folder Y.Doc loaded into `server.docs()` with folder_config name "Lens"
///   and empty filemeta_v0/docs maps
/// - The folder doc registered in the resolver
pub(crate) async fn build_blob_test_server_with_folder() -> Arc<Server> {
    let server = server_with_store(MemoryStore::with_delay(Duration::ZERO)).await;

    // Create and load folder DocWithSyncKv
    let folder_doc_id = folder0_id();
    let dwskv = DocWithSyncKv::new(&folder_doc_id, None, || (), None)
        .await
        .expect("Failed to create folder DocWithSyncKv");

    // Set folder_config name and initialize filemeta_v0/docs maps
    {
        let awareness = dwskv.awareness();
        let guard = awareness.write().unwrap();
        let mut txn = guard.doc.transact_mut();
        let config = txn.get_or_insert_map("folder_config");
        config.insert(&mut txn, "name", Any::String("Lens".into()));
        // Initialize maps; add root "/" folder entry so find_all_folder_docs detects this
        let filemeta = txn.get_or_insert_map("filemeta_v0");
        let mut root_map = HashMap::new();
        root_map.insert("type".to_string(), Any::String("folder".into()));
        filemeta.insert(&mut txn, "/", Any::Map(root_map.into()));
        txn.get_or_insert_map("docs");
    }

    // Insert into server docs
    server.docs().insert(folder_doc_id.clone(), dwskv);

    // Update resolver from the folder doc
    {
        let doc_ref = server.docs().get(&folder_doc_id).unwrap();
        let awareness = doc_ref.awareness();
        let guard = awareness.read().unwrap();
        server
            .doc_resolver()
            .update_folder_from_doc(&folder_doc_id, &guard.doc);
    }

    server
}

/// Rename folder 0 (its `folder_config.name`) and rebuild its resolver paths,
/// for servers whose builder names the folder "Lens".
pub(crate) fn rename_folder0(server: &Arc<Server>, name: &str) {
    let awareness = server
        .docs()
        .get(&folder0_id())
        .expect("folder doc should be loaded")
        .awareness();
    {
        let guard = awareness.write().unwrap();
        set_folder_name(&guard.doc, name);
    }
    server
        .doc_resolver()
        .update_folder(&folder0_id(), server.docs());
}

/// One scripted answer of a [`mock_platform`] route.
#[derive(Clone)]
pub(crate) struct MockReply {
    status: u16,
    body: serde_json::Value,
    retry_after: Option<String>,
    delay: Duration,
}

impl MockReply {
    pub(crate) fn ok(body: serde_json::Value) -> Self {
        Self {
            status: 200,
            body,
            retry_after: None,
            delay: Duration::ZERO,
        }
    }

    pub(crate) fn status(status: u16) -> Self {
        Self {
            status,
            body: serde_json::json!({"detail": "mock"}),
            ..Self::ok(serde_json::Value::Null)
        }
    }

    /// The answer's JSON body (an error status says `{"detail": "mock"}`).
    pub(crate) fn body(mut self, body: serde_json::Value) -> Self {
        self.body = body;
        self
    }

    /// A `Retry-After` header: seconds, or an HTTP date.
    pub(crate) fn retry_after(mut self, value: impl ToString) -> Self {
        self.retry_after = Some(value.to_string());
        self
    }

    pub(crate) fn delay(mut self, delay: Duration) -> Self {
        self.delay = delay;
        self
    }
}

/// A request [`mock_platform`] received, with its body un-gzipped and parsed.
#[derive(Clone, Debug)]
pub(crate) struct MockRequest {
    pub path: String,
    pub key: String,
    pub encoding: String,
    pub body: serde_json::Value,
}

pub(crate) struct MockPlatform {
    url: String,
    requests: Arc<std::sync::Mutex<Vec<MockRequest>>>,
}

impl MockPlatform {
    /// The platform config that reaches this mock, with key "sek" and the
    /// course checks off.
    pub(crate) fn platform(&self) -> super::validate_content::Platform {
        super::validate_content::Platform {
            url: self.url.clone(),
            secret: "sek".to_string(),
            course_checks: false,
        }
    }

    pub(crate) fn requests(&self) -> Vec<MockRequest> {
        self.requests.lock().unwrap().clone()
    }
}

/// A stand-in for lens-platform's content endpoints. `POST
/// /api/content/check` answers `replies` in order (the last one repeats),
/// `POST /api/content/course-checks` an empty summary, and `POST
/// /api/content/validate-adhoc` an empty result.
pub(crate) async fn mock_platform(replies: Vec<MockReply>) -> MockPlatform {
    let no_summary = MockReply::ok(serde_json::json!({"summary": ""}));
    mock_platform_with(replies, vec![no_summary]).await
}

/// [`mock_platform`] whose `POST /api/content/course-checks` answers
/// `course_checks` in order (the last one repeats).
pub(crate) async fn mock_platform_with(
    replies: Vec<MockReply>,
    course_checks: Vec<MockReply>,
) -> MockPlatform {
    let requests = Arc::default();
    let empty_report = serde_json::json!({"summary": {}, "issues": [], "counts": {}});
    let app = axum::Router::new()
        .route("/api/content/check", scripted(replies, &requests))
        .route(
            "/api/content/course-checks",
            scripted(course_checks, &requests),
        )
        .route(
            "/api/content/validate-adhoc",
            scripted(vec![MockReply::ok(empty_report)], &requests),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    MockPlatform { url, requests }
}

/// A stand-in for lens-platform's `POST /api/content/meeting-doc-preview`,
/// answering `replies` in order (the last one repeats).
pub(crate) async fn mock_meeting_doc_platform(replies: Vec<MockReply>) -> MockPlatform {
    let requests = Arc::default();
    let app = axum::Router::new().route(
        "/api/content/meeting-doc-preview",
        scripted(replies, &requests),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    MockPlatform { url, requests }
}

/// A route of the mock platform: it records each request in `requests`, then
/// answers `replies` in order (the last one repeats).
fn scripted(
    replies: Vec<MockReply>,
    requests: &Arc<std::sync::Mutex<Vec<MockRequest>>>,
) -> axum::routing::MethodRouter {
    use axum::extract::Request;
    use axum::response::IntoResponse;

    async fn record(req: Request) -> MockRequest {
        use std::io::Read;
        let (path, key, encoding) = {
            let header = |name: &str| {
                req.headers()
                    .get(name)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string()
            };
            let path = req.uri().path().to_string();
            (path, header("x-validation-key"), header("content-encoding"))
        };
        let bytes = axum::body::to_bytes(req.into_body(), 256 << 20)
            .await
            .unwrap();
        let mut raw = Vec::new();
        if encoding == "gzip" {
            flate2::read::GzDecoder::new(&bytes[..])
                .read_to_end(&mut raw)
                .unwrap();
        } else {
            raw = bytes.to_vec();
        }
        MockRequest {
            path,
            key,
            encoding,
            body: serde_json::from_slice(&raw).unwrap_or(serde_json::Value::Null),
        }
    }

    let requests = requests.clone();
    let replies = Arc::new(std::sync::Mutex::new(std::collections::VecDeque::from(
        replies,
    )));
    axum::routing::post(move |req: Request| {
        let (requests, replies) = (requests.clone(), replies.clone());
        async move {
            let recorded = record(req).await;
            requests.lock().unwrap().push(recorded);
            let reply = {
                let mut queue = replies.lock().unwrap();
                if queue.len() > 1 {
                    queue.pop_front()
                } else {
                    queue.front().cloned()
                }
            }
            .expect("mock platform needs at least one reply");
            tokio::time::sleep(reply.delay).await;
            let mut response = axum::Json(reply.body).into_response();
            *response.status_mut() = axum::http::StatusCode::from_u16(reply.status).unwrap();
            if let Some(value) = reply.retry_after {
                response
                    .headers_mut()
                    .insert("retry-after", value.parse().unwrap());
            }
            response
        }
    })
}

/// Read the Y.Doc content back for verification.
pub(crate) fn read_doc_content(server: &Arc<Server>, doc_id: &str) -> String {
    let doc_ref = server.docs().get(doc_id).expect("doc should exist");
    let awareness = doc_ref.awareness();
    let guard = awareness.read().unwrap();
    let txn = guard.doc.transact();
    txn.get_text("contents")
        .map(|text| text.get_string(&txn))
        .unwrap_or_default()
}

// === Three sibling shared folders, for folder-scoped key tests ===
//
// `Lens`, `Lens Edu` and `Lens Edu Private` are sibling shared folders in
// production. A key scoped to `Lens Edu` must never see paths or text from
// the other two. Every document outside `Lens Edu` carries a unique token in
// its text, so a test can assert the token is absent from the WHOLE tool
// output (snippets and context lines included).

pub(crate) const LENS_FOLDER_UUID: &str = "aaaa0000-0000-0000-0000-000000000000";
pub(crate) const EDU_FOLDER_UUID: &str = "bbbb0000-0000-0000-0000-000000000000";
pub(crate) const EDU_PRIVATE_FOLDER_UUID: &str = "cccc0000-0000-0000-0000-000000000000";

/// Text that appears only in `Lens/Outside.md`.
pub(crate) const LENS_TOKEN: &str = "TOKEN_LENS_7f3a";
/// Text that appears only in `Lens/Заметки.md` (non-Latin path and text).
pub(crate) const LENS_CYRILLIC_TOKEN: &str = "ТОКЕН_ЛЕНС_ru";
/// Text that appears only in `Lens Edu Private/Secret.md`.
pub(crate) const PRIVATE_TOKEN: &str = "TOKEN_PRIVATE_9c1e";
/// Text that appears only in `Lens Edu Private/O'Brien-Núñez notes.md`.
pub(crate) const PRIVATE_ACCENT_TOKEN: &str = "TOKEN_PRIVATE_nunez";

/// Every token from a folder other than `Lens Edu`.
pub(crate) const OTHER_FOLDER_TOKENS: [&str; 4] = [
    LENS_TOKEN,
    LENS_CYRILLIC_TOKEN,
    PRIVATE_TOKEN,
    PRIVATE_ACCENT_TOKEN,
];

/// Every document path outside `Lens Edu`.
pub(crate) const OTHER_FOLDER_PATHS: [&str; 4] = [
    "Lens/Outside.md",
    "Lens/Заметки.md",
    "Lens Edu Private/Secret.md",
    "Lens Edu Private/O'Brien-Núñez notes.md",
];

/// The documents inside `Lens Edu`.
pub(crate) const EDU_PATHS: [&str; 2] = ["Lens Edu/Inside.md", "Lens Edu/学习笔记.md"];

/// (folder name, folder uuid, [(path in folder, doc uuid, content)]).
/// Every document contains "needle". `Lens Edu/Inside.md` links out to both
/// other folders; `Lens/Outside.md` and `Lens Edu Private/Secret.md` link in
/// to it, so it has backlinks from both other folders.
#[allow(clippy::type_complexity)]
fn three_folder_layout() -> Vec<(
    &'static str,
    &'static str,
    Vec<(&'static str, &'static str, String)>,
)> {
    vec![
        (
            "Lens",
            LENS_FOLDER_UUID,
            vec![
                (
                    "/Outside.md",
                    "a1000000-0000-4000-8000-000000000001",
                    format!("needle {LENS_TOKEN}\nsee [[Lens Edu/Inside]]\n"),
                ),
                (
                    "/Заметки.md",
                    "a1000000-0000-4000-8000-000000000002",
                    format!("needle {LENS_CYRILLIC_TOKEN}\n"),
                ),
            ],
        ),
        (
            "Lens Edu",
            EDU_FOLDER_UUID,
            vec![
                (
                    "/Inside.md",
                    "b1000000-0000-4000-8000-000000000001",
                    "intro line\nneedle inside edu\nlinks [[Lens/Outside]] [[Lens Edu Private/Secret]] [[学习笔记]]\n"
                        .to_string(),
                ),
                (
                    "/学习笔记.md",
                    "b1000000-0000-4000-8000-000000000002",
                    "needle 学习\nback to [[Inside]]\n".to_string(),
                ),
            ],
        ),
        (
            "Lens Edu Private",
            EDU_PRIVATE_FOLDER_UUID,
            vec![
                (
                    "/Secret.md",
                    "c1000000-0000-4000-8000-000000000001",
                    format!("needle {PRIVATE_TOKEN}\nsee [[Lens Edu/Inside]]\n"),
                ),
                (
                    "/O'Brien-Núñez notes.md",
                    "c1000000-0000-4000-8000-000000000002",
                    format!("needle {PRIVATE_ACCENT_TOKEN}\n"),
                ),
            ],
        ),
    ]
}

/// A server holding the three sibling folders, with folder docs loaded in
/// `server.docs()` and `backlinks_v0` built by the link indexer as in
/// production, plus a key scoped to `Lens Edu` and an all-folders key.
pub(crate) struct ThreeFolders {
    pub server: Arc<Server>,
    /// Scoped to `Lens Edu` (folder uuid and resolved name both set).
    pub scoped: McpAccess,
    /// All folders (`folder_uuid: None`, the admin sentinel).
    pub unscoped: McpAccess,
}

pub(crate) fn scoped_access(folder_uuid: &str, folder_name: Option<&str>) -> McpAccess {
    McpAccess {
        writable: true,
        folder_uuid: Some(folder_uuid.to_string()),
        folder_name: folder_name.map(str::to_string),
        raw_token: None,
        role: y_sweet_core::share_token::ShareRole::Edit,
    }
}

pub(crate) async fn three_folder_fixture() -> ThreeFolders {
    seed_three_folders(Server::new_for_test()).await
}

/// [`three_folder_fixture`] on a server with a ready, in-memory search
/// index holding every content doc, indexed by the production indexer
/// (`search_handle_content_update`), so each doc carries its folder's name.
pub(crate) async fn three_folder_fixture_with_search() -> ThreeFolders {
    let index = Arc::new(
        y_sweet_core::search_index::SearchIndex::new_in_memory().expect("in-memory index"),
    );
    let fx = seed_three_folders(Server::new_for_test_with_search(index.clone())).await;
    for (_, _, entries) in three_folder_layout() {
        for (_, uuid, _) in entries {
            crate::server::search_handle_content_update(
                &format!("{}-{}", RELAY_ID, uuid),
                fx.server.docs(),
                &index,
                &y_sweet_core::suggestions_index::SuggestionsIndex::new(),
                &y_sweet_core::recent_changes_index::RecentChangesIndex::new(),
            );
        }
    }
    fx
}

async fn seed_three_folders(server: Arc<Server>) -> ThreeFolders {
    let layout = three_folder_layout();

    for (folder, folder_uuid, entries) in &layout {
        let folder_doc_id = format!("{}-{}", RELAY_ID, folder_uuid);
        let dwskv = DocWithSyncKv::new(&folder_doc_id, None, || (), None)
            .await
            .expect("folder DocWithSyncKv");
        {
            let awareness = dwskv.awareness();
            let guard = awareness.write().unwrap();
            let mut txn = guard.doc.transact_mut();
            let filemeta = txn.get_or_insert_map("filemeta_v0");
            for (path, uuid, _) in entries {
                let mut map = HashMap::new();
                map.insert("id".to_string(), Any::String((*uuid).into()));
                map.insert("type".to_string(), Any::String("markdown".into()));
                map.insert("version".to_string(), Any::Number(0.0));
                filemeta.insert(&mut txn, *path, Any::Map(map.into()));
            }
            let config = txn.get_or_insert_map("folder_config");
            config.insert(&mut txn, "name", Any::String((*folder).into()));
        }
        server.docs().insert(folder_doc_id.clone(), dwskv);
        server
            .doc_resolver()
            .update_folder(&folder_doc_id, server.docs());

        for (_, uuid, content) in entries {
            let doc_id = format!("{}-{}", RELAY_ID, uuid);
            let dwskv = DocWithSyncKv::new(&doc_id, None, || (), None)
                .await
                .expect("content DocWithSyncKv");
            {
                let awareness = dwskv.awareness();
                let guard = awareness.write().unwrap();
                let mut txn = guard.doc.transact_mut();
                let text = txn.get_or_insert_text("contents");
                text.insert(&mut txn, 0, content);
            }
            server.docs().insert(doc_id, dwskv);
        }
    }

    // Backlinks across all three folders, as the link indexer builds them.
    let folder_awarenesses: Vec<_> = layout
        .iter()
        .map(|(_, folder_uuid, _)| {
            let id = format!("{}-{}", RELAY_ID, folder_uuid);
            server.docs().get(&id).unwrap().awareness()
        })
        .collect();
    for (_, _, entries) in &layout {
        for (_, uuid, _) in entries {
            let doc_id = format!("{}-{}", RELAY_ID, uuid);
            let content_awareness = server.docs().get(&doc_id).unwrap().awareness();
            let content = content_awareness.read().unwrap();
            let guards: Vec<_> = folder_awarenesses
                .iter()
                .map(|a| a.read().unwrap())
                .collect();
            let folder_docs: Vec<&Doc> = guards.iter().map(|g| &g.doc).collect();
            y_sweet_core::link_indexer::index_content_into_folders(
                uuid,
                &content.doc,
                &folder_docs,
            )
            .expect("indexing should succeed");
        }
    }

    ThreeFolders {
        server,
        scoped: scoped_access(EDU_FOLDER_UUID, Some("Lens Edu")),
        unscoped: default_access(),
    }
}

/// Call `name` through `dispatch_tool` as `access`, with a fresh session
/// for that access; `args` gets the `session_id` added.
pub(crate) async fn call_as(
    server: &Arc<Server>,
    access: &McpAccess,
    name: &str,
    mut args: serde_json::Value,
) -> serde_json::Value {
    let sid = server
        .mcp_sessions
        .create_session(access.clone(), None, None);
    args["session_id"] = serde_json::Value::String(sid);
    super::dispatch_tool(server, name, &args, access).await
}

/// Every text block of a dispatch result, joined (the whole tool output).
pub(crate) fn result_text(result: &serde_json::Value) -> String {
    result["content"]
        .as_array()
        .map(|blocks| {
            blocks
                .iter()
                .filter_map(|b| b["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

/// Whether a dispatch result is an MCP tool error.
pub(crate) fn is_tool_error(result: &serde_json::Value) -> bool {
    result["isError"] == serde_json::json!(true)
}

/// Panics if any token or path from outside `Lens Edu` appears in `output`.
pub(crate) fn assert_no_other_folder(output: &str, context: &str) {
    for token in OTHER_FOLDER_TOKENS {
        assert!(
            !output.contains(token),
            "{context}: output carries other-folder text {token:?}:\n{output}"
        );
    }
    for path in OTHER_FOLDER_PATHS {
        assert!(
            !output.contains(path),
            "{context}: output carries other-folder path {path:?}:\n{output}"
        );
    }
}
