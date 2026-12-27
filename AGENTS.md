# Lens Relay Server (Monorepo)

Fork of [No-Instructions/relay-server](https://github.com/No-Instructions/relay-server) with custom HMAC auth fixes, link indexer, and the lens-editor web client.

## Architecture

```
                    ┌─────────────────────┐
                    │   Cloudflare R2     │
                    │ (lens-relay-storage) │
                    └────────┬────────────┘
                             │
Internet ── Cloudflare ── cloudflared ─┬─ relay-server (Rust, port 8080)
               Tunnel                  │       │
                                       │       │ webhooks
                                       │       ▼
                                       │  relay-git-sync
                                       │   │         │
                                       │   ▼         ▼
                                       │ lens-relay  lens-edu-relay
                                       │ (GitHub)    (GitHub)
                                       │
                                       └─ lens-editor (Node, port 3000)
                                              │
                                              ├─ Static frontend (React + CodeMirror)
                                              └─ Discord API proxy ── Discord API

Clients:
  - Obsidian + Relay.md plugin (real-time collaborative editing)
  - lens-editor (web-based editor, React + CodeMirror)
```

See `lens-editor/AGENTS.md` for Y.Doc structure documentation and editor-specific development guidance.

### Monorepo Layout

```
crates/               # Relay server (Rust, upstream y-sweet fork)
  relay/              #   Main server binary
  y-sweet-core/       #   Core CRDT/auth logic
  y-sign/             #   Token signing CLI
  Dockerfile          #   Production Docker build
lens-editor/          # Web editor (React + CodeMirror + yjs)
docs/                 # Operational documentation
```

## Components

| Component | Location | Description |
|-----------|----------|-------------|
| **relay-server** | `crates/` | Rust-based CRDT sync server (y-sweet). Custom HMAC auth fixes for service accounts. |
| **lens-editor** | `lens-editor/` | Web-based editor for relay documents. React + CodeMirror + yjs. Connects to relay-server via WebSocket. Includes Discord API proxy bridge (Express backend) and the import APIs the relay MCP tools proxy to: `/api/add-article` (`import_source`, `import_status`, and `link_from` link-backs) and `/api/attachments/import` (`import_attachment`). |
| **relay-git-sync** | External: `No-Instructions/relay-git-sync` | Syncs relay shared folders to GitHub repos via webhooks. Runs as Docker container on production server. |
| **Relay.md plugin** | External: `No-Instructions/Relay` | Obsidian plugin for real-time collaboration via relay-server. |

## Infrastructure

- **Relay server URL:** https://relay.lensacademy.org
- **Production server:** Hetzner VPS (46.224.127.155), Docker containers
- **Storage:** Cloudflare R2 bucket `lens-relay-storage`
- **Backups:** daily and weekly full copies, and hourly copies of what changed, in R2 bucket `lens-relay-backups`, made inside Cloudflare by `scripts/r2-backup.sh`; restore with `scripts/r2-backup-restore.sh`, which does nothing until confirmed: show the owner the plan it prints and get a yes before you add `--confirm`, and again before you copy anything into `lens-relay-storage`; see the Backups section of `docs/server-ops.md`
- **Tunnel:** Cloudflare Tunnel (no inbound ports needed)
- **Relay ID:** `cb696037-0f72-4e93-8717-4e433129d789`
- **Relay watchdog:** Detects when `relay-server` is running but unresponsive and automatically restarts it; see `docs/relay-watchdog.md`.

## Running The Stack
### Production

```bash
scripts/deploy-lens-editor.sh       # editor: run on your own machine; builds there, swaps it in on prod
scripts/prod/build-relay-image.sh   # relay image, on prod; never a bare `compose build`, see "Deploying to production"
docker compose -f docker-compose.prod.yaml up -d   # on prod
```

Production uses `docker-compose.prod.yaml` to manage relay-server, lens-editor, and cloudflared.
`relay-git-sync` is **not** in compose (its multi-line SSH key won't interpolate reliably); it is started by `scripts/start-git-sync.sh`. A bare `docker compose up -d` therefore won't disturb git-sync.
See `.env.example` for required environment variables and `docs/server-ops.md` for full operational details.

For production share links, the token must be signed with the production secret. Without it, tokens are signed with a dev-only key and will be rejected with 401 "Invalid or expired share token":

```bash
SHARE_TOKEN_SECRET=$(ssh relay-prod 'grep SHARE_TOKEN_SECRET /root/lens-relay/.env | cut -d= -f2') \
  npx tsx scripts/generate-share-link.ts --role edit --folder b0000001-0000-4000-8000-000000000001 --base-url https://editor.lensacademy.org
```

### Deploying to production

**lens-editor:** merge to `main`, then run `scripts/deploy-lens-editor.sh` on your own machine (not on prod; it
needs node, rsync and the `relay-prod` SSH alias). It builds the tip of `origin/main` there, copies the result to prod,
checks the new image, swaps it in, and puts the old version back if the new one does not answer. Never build the editor
on prod: that build once used up the memory and the kernel killed the relay. Details, rollback and `--build-only`:
"Deploying the editor" in `docs/server-ops.md`.

**relay-server:** the rest of this section.

The relay binary is built for **x86_64 Linux** (prod's arch) on a developer's own
machine, then shipped to prod and swapped in via `Dockerfile.prebuilt` — a fast copy,
so **prod never compiles**. SSH uses the `relay-prod` alias (host/key setup lives in
local overrides).

**Stale-binary trap.** `crates/relay-binary` is gitignored: `git pull` never updates it,
and `Dockerfile.prebuilt` only copies whatever file is there. So never build the relay
image with a bare `docker compose build relay-server`; it now fails on purpose. Build it
with `scripts/prod/build-relay-image.sh`, which reads the commit the binary was built
from (`relay version --commit`) and refuses unless **no `crates/` source changed between
that commit and prod's checkout** (the crate directories, `Cargo.toml`, `Cargo.lock`;
uncommitted edits on prod count too). Editor-only commits since the binary are fine,
as are changes to copied files like `run.sh` or `relay.toml`; any other `crates/`
change means rebuild the binary. Commit before you build: the binary records only
the commit, so uncommitted edits on your build machine are invisible to the check.

**Prod is a small 2-vCPU box.** Don't run heavy processes on it — long builds, or an
agent / Claude Code session — they starve the relay's async runtime and cause the
intermittent slowness / `/review` failures we've hit before. Access prod over SSH from
your own machine and keep builds off the box.

**Maintain ample free disk space on production before, throughout, and after every
deployment; remove unused build cache as needed, since low disk space causes failures.**

```bash
# 1. Build the x86_64-linux release binary on your machine.
#    On an x86_64 Linux host, a plain release build works:
CARGO_TARGET_DIR=~/.cargo-target-relay cargo build --manifest-path=crates/Cargo.toml --release --bin relay
#    On an arm64 Mac (Apple Silicon), a native build produces an arm64-macOS binary that
#    won't run on prod — cross-compile instead, e.g. with cargo-zigbuild:
#      brew install zig && cargo install cargo-zigbuild
#      rustup target add x86_64-unknown-linux-gnu
#      cargo zigbuild --manifest-path=crates/Cargo.toml --release --bin relay --target x86_64-unknown-linux-gnu

# 2. Push code changes to GitHub, pull on prod (keep source in sync with the binary)
ssh relay-prod 'cd /root/lens-relay && git pull'

# 3. Copy the binary to prod
scp <path-to-built>/relay relay-prod:/root/lens-relay/crates/relay-binary

# 4. Rebuild the image (fast — copies the binary, no compilation; refuses a stale
#    binary, see above) and restart
ssh relay-prod 'cd /root/lens-relay && scripts/prod/build-relay-image.sh && docker compose -f docker-compose.prod.yaml up -d --force-recreate relay-server'
```

Build the binary from the same commit prod pulls (after step 2). If step 4 says the
binary is stale or unknown, rebuild it from HEAD and repeat step 3; do not work around
the check.

If you genuinely can't build off-prod, the last-resort fallback is a CPU-capped build in
a container on prod (`docker run --rm --cpus=1.5 -e RELAY_VERSION=$(git -C
/root/lens-relay rev-parse --short=12 HEAD) -v /root/lens-relay:/build -w /build/crates
rust:1.89-slim-trixie cargo build --release --bin relay`, then `cp
crates/target/release/relay crates/relay-binary`, then step 4; the image has no git,
so `RELAY_VERSION` is what stamps the commit) — but this loads the box, so prefer a
quiet window.

The relay watchdog (`scripts/prod/relay-watchdog*.sh`, `ops/systemd/relay-watchdog.*`) lives on the host, so none of the steps above update it. After a change to those files, reinstall them (`docs/server-ops.md`, "Relay Readiness Watchdog").

Source code lives at `/root/lens-relay` on prod (git clone from `Lens-Academy/lens-relay`).

### Local Dev 
In local dev, the backend can either use local file storage, or connect to a remote R2 storage that that more closely resembles the production setup.

Use local file storage for most tests and quick tests. Local filesystem storage has known gaps compared with production-shaped data, so use dev R2 for workflows involving real folder metadata, blobs, backlinks, or other production-like behavior.

Always start the relay server and lens-editor together for local development. The npm scripts live in `lens-editor/`, but `npm run relay:start*` starts the Rust relay from `crates/` under the hood.

#### local dev with local file storage
```bash
cd lens-editor
npm install

# Terminal 1: start local relay backend with filesystem-backed test storage
npm run relay:start

# Terminal 2: start Vite frontend against the local relay
npm run dev:local
```

`relay:start` chooses the workspace-specific relay port and runs `relay:setup` automatically after the server is reachable. `relay:setup` initializes the local filesystem with some sample markdown documents that can be used for testing. When adding new features, it can be useful to expand the `relay:setup` script.

After setup, generate an editor share link so the user can open the editor immediately:

```bash
cd lens-editor && npx tsx scripts/generate-share-link.ts --role edit --folder b0000001-0000-4000-8000-000000000001 --base-url http://localhost:5173
```

#### Local Dev With Dev R2
```bash
cd lens-editor
npm install

# Terminal 1: start local relay backed by the dev R2 bucket
npm run relay:start:r2

# Terminal 2: start Vite frontend against the local relay using production-shaped folder IDs
npm run dev:local:r2
```

This uses the dev R2 bucket (`lens-relay-dev`), a copy of production data safe to write to and experiment with. No setup script is needed. Requires `crates/auth.local.env`; developers can request dev R2 access from Luc Brinkman.

## Upstream Sync

The `upstream` remote tracks `No-Instructions/relay-server`. Our additions (`lens-editor/`, `docs/`) don't exist upstream, so merges are clean.

```bash
# Fetch upstream changes
jj git fetch --remote upstream

# Rebase our work on top
jj rebase -s <our-first-custom-change> -d upstream/main
```

## Custom Relay Server Changes

Our fork adds two categories of changes on top of upstream:

**HMAC auth fixes** (enables service accounts to coexist with Relay.md client auth):
- `gen_doc_token_auto()` / `gen_file_token_auto()` — auto-detect key type for token generation
- File token generation for server/prefix tokens in download URLs

See [docs/relay-auth-customizations.md](docs/relay-auth-customizations.md) for full details.

**Link indexer:**
- Wikilink extraction from Y.Doc content
- Backlink tracking
- Folder-content mapping for multi-folder support

**Startup: serve first, reindex backlinks in the background** (`Server::startup_load`,
`Server::serve_with_background_reindex`, `LinkIndexer::reindex_backlinks`): the relay answers as soon as
docs are loaded; the backlink reindex (minutes at several thousand docs) then runs on a blocking thread
beside live traffic, and `GET /ready` reports it under `backlinks` (`pending` / `indexing` / `ready` /
`cancelled` / `failed`, with counts) without affecting `ok` or the status code. Until it finishes,
backlinks are the ones persisted before the restart, refreshed doc by doc. Rules that keep this safe:
- Reindex steps, link indexer worker steps, `Server::move_document` and the delete guard in `trash_path`
  exclude each other through the indexer's step lock, a fair tokio mutex: await it (`lock_step`) from
  async code, never block on it there, never hold it across a store write, and take it before any DashMap
  shard or awareness lock. Anything new that rewrites filemeta, wikilinks and backlinks together outside
  the worker must take it too.
- A rename is applied to filemeta before the worker rewrites the wikilinks. The reindex therefore never
  indexes a doc while a folder has a rename the worker has not applied (it waits; if the worker shows no
  activity for 30s it leaves those docs' backlinks as persisted and says so in `/ready` as
  `left_as_persisted`). It tells by the folder being queued for the worker, so server code that changes
  filemeta must queue the folder while it still holds the folder's write lock (`queue_folder_change`), as
  the update callback does for a client's change. Files added, removed or moved are not waited for.
- Until the reindex has reached a doc, its backlinks may be missing (a link added just before a stop).
  While a reindex is planned or running, the worker's rename therefore also looks through the wikilinks of
  the docs not reached yet, and server-side moves and deletes add the unreached docs that link to the file
  (`unreached_linkers`, a read-only lookup), because they find backlinkers through backlinks alone. HTML
  pages are never looked through or rewritten. Keep work done under the step lock short: the reindex takes
  a worker that is waiting for the lock as alive, but everything else queues behind the holder.

**Attachments over MCP** (`crates/relay/src/mcp/tools/import_attachment.rs`,
`lens-editor/server/attachments/`): `import_attachment` hosts png/jpeg/gif/webp/svg (svg sanitized) under
`<folder>/attachments/` from a URL or base64 (magic-byte sniffing, sha256 dedup, 5 MiB
soft / 20 MiB hard, `overwrite` keeps the file id), `read` returns image attachments as
MCP image blocks, and `POST /doc/attachment` answers 409 on same-path-different-bytes.
See the attachments section of `docs/server-ops.md`.

**Private videos** (`lens-editor/server/add-video/export.ts`, `add-article/routes.ts`, MCP `import_source`
`private`): the Add Source page's "Private video" box and `import_source` `private: true` write `private: true`
into a video's `Lens Edu/video_transcripts/` file (YouTube only; article URLs and link-backs are refused with
it). A private import marks every file already in the library that holds the video (`/doc/check-video-ids`
answers `all` of them) before anything else, in place (`editRelayDocText`), so they are private even when the
import is skipped or fails; nothing (a re-import, a stub fill, a fresh import over a file at the same path, the
transcript cleanup, which also edits in place) takes the flag off. "Private" is checked by the platform's own
parse (`platformReadsPrivate`: first line exactly `---`, unique keys, no BOM); a frontmatter the platform cannot
read makes the import fail rather than report the video private. A video import, or an article's embedded
video, whose library lookup fails imports nothing. The Lens platform reads the flag and shows the video and its
transcript only to members of a cohort whose course uses it. On the way to the public GitHub repos, relay-git-sync
seals any Markdown file whose frontmatter may read as private, in any folder: it writes the title, channel,
`private: true` and `sealed: v1`, then the whole file encrypted with `PRIVATE_VIDEO_KEY`, and seals the
`.timestamps.json` beside it too (our relay-git-sync fork, `private_content.py`); the platform holds the same key and
opens them when it fetches the repo. Deploy order, key handling and known gaps: "Private videos" in
`docs/server-ops.md`.

**Large uploads over MCP** (`crates/relay/src/mcp/upload.rs`, `mcp/tools/upload_link.rs`): the
`upload_link` tool returns a one-off `POST /mcp/upload/<ticket>` link (10 min, one path, single use) that a
shell can `curl --data-binary` a whole `.md`/`.html` file to, so large content needs neither the token nor
model tokens; the upload runs through `create`/`edit` with all their rules. See `docs/mcp-large-content-upload.md`.

**Source sync: Google Docs → read-only Relay copies** (`lens-editor/server/source-sync/`): the lens-editor
server keeps each file named in `SOURCE_SYNC_BINDINGS` (JSON: `source` link → `target` relay path inside an
`articles/` folder, plus the article `author`) equal to its source, every `SOURCE_SYNC_INTERVAL_MINUTES`
(default 10). One-way: the Doc is the truth, and the whole file is rewritten whenever it differs, so edits
made in Relay are lost, and a file already at the target is taken over; the editor shows a warning on any
file whose frontmatter carries `synced_from` (`shared/source-sync.ts`). Google Docs are read through the Docs
API as the service account in `GOOGLE_SERVICE_ACCOUNT_JSON`, with pending suggestions excluded (reviewers work
in suggestion mode); a link to a Doc with several tabs must name one (`?tab=`). `google-docs/to-markdown.ts`
maps Docs structure plus the AI Safety Atlas conventions (component tables, Typst maths) onto Lens article
markdown and reports what it cannot map; inline maths is rewritten so markdown cannot act on it, because Lens
finds `$…$` only after markdown has run. Images are hosted as folder attachments (the `import_attachment`
path) and embedded by Lens Edu's raw GitHub URL, since the image titles carry chart ids; if one fails for a passing reason the run writes nothing.
Only the production server writes synced files: the Vite dev server syncs only into a local relay, and
`npx tsx scripts/source-sync.ts` only previews. Sources of one article are adapters (`types.ts`
`SourceAdapter`), so another such source, or a UI that takes a pasted link, adds an adapter or a binding store.

**Iliad course sync: iliad-intensive.org → a read-only course** (`lens-editor/server/source-sync/iliad/`):
a whole course is not one article, so it has its own steps, named in `iliad/types.ts`: read the published
site at one source commit (`snapshot.ts`), turn each worksheet's built MDX into Lens markdown (`convert.ts`),
group it into lenses (`plan.ts`), and compose, move and write the lens, module and course files
(`course-files.ts`). Readings the source offers as a choice go into a choice group (`<choose count="k">` in the file, a `# Choose:` heading inside the sync: `shared/lens-tags.ts`): `choices.ts`
reads the text, `arrangeChoices` in `course-files.ts` writes the groups. Learner progress is keyed on a lens `id`, so a lens is pinned to the place it starts at
in the source (`upstream_key` in its frontmatter) and found again by its text when that place is renamed;
nothing but the files records which lenses exist. Off until `ILIAD_SYNC_COURSE` names the course file; only
the production server writes, and `npx tsx scripts/iliad-sync.ts` runs it against a directory. Operating it:
`docs/server-ops.md`, "Iliad course sync".

**Iliad Intensive Online** (`lens-editor/server/source-sync/iliad/online/`): the online week of 14-18 Dec 2026
as its own course, a module per day and a lens per block of Leonard's plan (`week.json`, copied from
intensive-online.pages.dev by `scripts/iliad-online-week.ts`), each lens showing the sections and exercises of
iliad-intensive.org its block names, through the converter above. Lenses are keyed on each block's lasting `key`
(carried over by the script when Leonard renumbers a day); nothing is moved or trashed; segments a person adds that are
not Text segments (`#### Video`, `#### Question`) are kept. No video address may reach Lens Edu (public mirror; the
lectures are for participants only): the copy leaves recordings out and a test guards `week.json`. Off until
`ILIAD_ONLINE_COURSE` names the course file. Operating it: `docs/server-ops.md`, "Iliad Intensive Online".

**Import and link sources** (`docs/plans/2026-11-02-import-and-link-sources.md`,
`lens-editor/src/components/SourceLinksBar/`, `lens-editor/server/add-article/source-links.ts`,
`crates/relay/src/server/link_source.rs`, `crates/relay/src/mcp/tools/source_link_note.rs`): whoever adds a link to an
external article or video on a Markdown page gets a one-line offer in the editor, once per link, and `create`/`edit` end
with the same offer for agents. Nothing is imported unless someone accepts, and links already on a page, or added by
someone else, are never offered (the editor goes by who wrote the URL's characters).
Accepting imports each source and replaces its link with a wikilink, directly for a person and through the edit policy
for an agent. `POST /api/add-article` with `linkBack` (MCP `import_source` with `link_from`) links what is already in the
library at once and records a link-back on the job for the rest, so the server finishes the swap (`POST /doc/link-source`)
after the tab is closed. A failed import leaves the link as it was. Pages under `Lens Edu/` are refused, because the
platform leaves a wikilink to an article as literal text. A dismissal is for everyone, through the page's `link_offers_v0` map; an ignored
offer, and an accepted import's end, are remembered per browser. The library lookup is an in-memory index on the editor server, refreshed from
`POST /doc/frontmatters` at most every 15 minutes (`server/add-article/library-index.ts`), and matches more strictly
than the importer's dedup (`sameSource`), because a wrong match rewrites a page. The scanner exists twice,
`shared/external-links.ts` and `crates/y-sweet-core/src/external_links.rs`, and both run
`shared/external-link-cases.json`. Deploy the relay before the editor: without the two relay endpoints, lookups stay
empty and swaps end `failed`.

**Trash instead of delete** (`crates/relay/src/server/trash.rs`,
`crates/relay/src/mcp/tools/delete_doc.rs`): the MCP `delete` tool (Admin/Edit only)
and the editor's Delete (`POST /doc/trash`) move files and folders to
`<shared folder>/_trash/` with the relative path preserved and a `trashed_at` stamp,
refusing while other documents link into them unless `force`; a `move` out of `_trash/`
restores. An hourly sweep purges entries older than `[server] trash_retention_days`
(default 10) from the file tree, the store (doc + blobs) and every index; while
`[server] trash_purge_dry_run` is `true` (the default) it only logs what it would
purge, so trash is kept until an operator sets it to `false`. See the
"Deleting" section of `docs/server-ops.md`.

**HTML pages, modelled on Claude artifacts** (`lens-editor/src/components/HtmlEditor/runtime/page-runtime.ts`,
`bridge/page-services.ts`, `crates/relay/src/mcp/tools/html_check.rs`): `.html` documents render in a sandboxed
srcdoc iframe with a CSP (scripts only from a CDN allowlist), a pinned import map (React 19, htm, recharts, d3, …),
a per-viewer localStorage shim, and runtime "page problems" (errors, blocked hosts, failed imports, sideways
overflow) shown in the editor, which also has a Desktop/Phone preview. MCP `create`/`edit` on `.html` append a
static page check; HTML edits apply directly by UTF-8 byte offset (and refuse to drop comments still in the old
inline `<!--lens-comment-->` format until an editor migrates them). The author guide is the relay doc
`Lens/AI Guide/HTML Pages.md`; keep the host lists and import-map keys in `page-runtime.ts`, `html_check.rs`, the
`create` tool description and the guide in sync.

**HTML-page comments, out of band** (`lens-editor/src/components/HtmlEditor/{anchoring,comments}/`,
`bridge/comment-layer.ts`, `crates/relay/src/mcp/tools/html_comments.rs`; design in
`docs/plans/2026-09-25-html-comments-redesign.md`): threads live in the content doc's `comments_v0` map, never in the
HTML. Each anchors to what the reader sees (quote + context, scoped by an id/`data-lens-id` ancestor, element pins by
id/label/path) and is re-resolved inside the preview frame on every render and DOM change, as anchored / guessed /
hidden / orphaned. Highlights use the CSS Custom Highlight API and badges sit in a shadow root after `<body>`, so the
page's DOM is never touched. MCP: `read` of an `.html` lists open threads, the `comments` tool adds / replies /
resolves / re-anchors, and `edit` warns when it removes quoted text. Measure anchoring changes with
`lens-editor/scripts/anchor-bench/run.ts` (real pages, ground-truth markers, edit scenarios).

**Read-aloud in the editor** (`lens-editor/src/lib/read-aloud/`, `server/tts/`): a Listen button on Markdown and HTML
pages plays the page through Speechify (simba-3.2, the platform's model and voice), sentence by sentence with word
highlighting, after lens-platform's immersion reader but without its audio cache. It queues at most
`LOOKAHEAD_SECONDS` (15 s) of audio ahead of what is heard, so a jump, restart or speed change throws away little
(the per-link cap counts every sentence requested). The editor server proxies
`POST /api/tts/stream` (any valid share link; `SPEECHIFY_API_KEY`, per-link hourly character cap
`TTS_CHARS_PER_HOUR`); without the key the button hides. Markdown: `Editor/extensions/readAloud.ts` maps sentences to
source positions (`markdown-reading.ts`), so it works with CodeMirror's virtualised DOM. HTML: the preview frame's
`bridge/tts-layer.ts` sends the page's sentences to the parent and draws highlights and hover play buttons inside the
frame. While audio plays a click jumps to the sentence; otherwise clicks behave as usual.
A click on a comment's text while audio plays reads that thread from there and then stops, with Play going back to
the page where it was (`Comments/commentReadAloud.ts`, the engine's `playOther`).

**Direct MCP edits with human-text protection** (`docs/plans/2026-08-27-direct-mcp-edits-plan.md`):
- The MCP `edit` tool applies Markdown edits directly when they only add text or change
  text attributed (via the doc's `users` provenance map) to an `ai:` actor; edits that would
  delete/replace human-written or unattributed text, or touch pending suggestions/comments,
  become CriticMarkup suggestions instead (`crates/relay/src/mcp/tools/edit_policy.rs`).
- Direct edits are logged in the content doc's `activity_v0` map (7-day retention, ≤500
  events per doc, `crates/y-sweet-core/src/activity.rs`), indexed in memory
  (`RecentChangesIndex`, rebuilt at boot like the suggestions index, swept every 10 min) and
  served by `GET /recent-changes?folder_id=&since_ms=&limit=&preview=` (newest-first event
  limit, `old`/`new` cut to `preview` chars, `truncated` flag) for the editor's `/recent` page
  and its in-file "Highlight recent changes" overlay. Page excerpts are built server-side
  (`crates/relay/src/recent_excerpts.rs`) on every index refresh.

**Concept relationships in MCP `read`** (`crates/relay/src/mcp/tools/concept_rows.rs`): a `read` of a Lens Edu article,
video transcript or lens starts with the rows about it from `Lens Edu/Concepts/` files. The row rules are shared with the
editor and the platform validator; see `docs/concept-relationships.md` before changing them.
A `read` of a concept file starts with its place in the concept graph (`parent-concepts:` frontmatter: parent concepts with
their paths up, child concepts with counts; `crates/relay/src/mcp/tools/concept_graph.rs`), computed like the editor's
header; same doc, "Concept graph" (parsing rules tagged "concept graph rules v1 #N" in both).

**Cap transcripts in MCP `read`** (`crates/relay/src/mcp/tools/cap_transcripts.rs`): a `read` of a document that links
Cap videos (`cap.so/s/<id>`) ends with each video's transcript, which Cap makes itself and serves for public shares. A
transcript not ready yet, or a private or silent video, gets a one-line reason instead; finished transcripts are cached in
memory. lens-platform's `core/cap_recordings.py` reads Cap the same way for links posted in Discord.

**Course checks in MCP replies** (`crates/relay/src/mcp/tools/course_checks.rs`): an MCP
`edit` or `create` of a `Lens Edu/**/*.md` file other than an article ends with lens-platform's
Jev writing checks on the paragraphs it changed (`POST /api/content/course-checks`), after the
edit's validator lines; the two run at once. Off until `ENABLE_COURSE_CHECKS` is true; the
platform has a switch of the same name, so each side can be turned on separately.

**Meeting docs to Google Docs** (`lens-editor/server/meeting-doc/routes.ts`,
`lens-editor/src/components/MeetingDocButton/`, `crates/relay/src/mcp/tools/meeting_doc_preview.rs`): on a
`Lens Edu/meetings/*.md` file, edit links get a "Create Google Doc" button and Admin/Edit MCP keys the
`meeting_doc_preview` tool. Both send the file's current text (frontmatter and CriticMarkup included; in the
editor, unsynced edits too) to lens-platform's `POST /api/content/meeting-doc-preview`, which renders it into a
new, throwaway Google Doc and answers its link, or `{errors}` (422/429/503) that are shown as they are. The
editor server proxies the button's call (`POST /api/meeting-doc-preview`), so the browser never holds the key;
both sides use `LENS_PLATFORM_URL` and `ADHOC_VALIDATION_SECRET`.

## Git Sync

Two shared folders are synced to GitHub:

| Obsidian Folder | GitHub Repo | Branch |
|-----------------|-------------|--------|
| Lens | [Lens-Academy/lens-relay](https://github.com/Lens-Academy/lens-relay) | main |
| Lens Edu | [Lens-Academy/lens-edu-staging](https://github.com/Lens-Academy/lens-edu-staging) | staging |

See [docs/server-ops.md](docs/server-ops.md) for git connector config, SSH key setup, and operational details.

**NEVER push directly to [Lens-Academy/lens-edu-staging](https://github.com/Lens-Academy/lens-edu-staging)** (not via `git push`, `gh api`, or any other method). The `relay-git-sync` container continuously pushes to the `staging` branch of that repo. Any external push will cause divergence, breaking relay-git-sync until manually fixed on the production server.

Edu content CI workflow files live in that repo (`.github/workflows/validate.yml`). To modify them, ask the user for instructions on cloning the repo on the Hetzner relay production server (46.224.127.155) and pushing from there, so relay-git-sync stays in sync.

## Known Issues

- **Production relay hangs** — the relay-server occasionally stops accepting inbound connections while background tasks (GC, saves, webhooks) continue running. Do NOT assume the cause is FD/socket exhaustion; CLOSE-WAIT accumulation is normal and the server handles thousands of leaked FDs fine. Diagnose before restarting: check logs for deadlock signs (no new log output from tokio workers), thread states, and accept queue depth. Past confirmed causes include lock ordering deadlocks (see `docs/plans/2026-03-08-debounce-deadlock-fix.md`) and the GC worker holding a DashMap shard guard across the blocking awareness write lock in PUD compaction (2026-07-31/08-02, last log line "GCing doc"; fixed in `gc_compact_and_remove`, which now removes the doc from the map first and compacts the extracted value, so compaction can never contend with the map at all; regression test `search_deadlock.rs` Test 7). Rule: never hold a `docs.get()` ref across an awareness lock or other blocking work — clone the Arcs out and drop the guard first.
- **WebSocket FD leak** in relay-server (sockets accumulate in CLOSE-WAIT). This is cosmetically ugly but NOT the cause of hangs. Workaround: `--ulimit nofile=65536:524288` provides headroom.

## Regression Detector

Use `docs/regression-detector.md` when asked to check relay-synced GitHub repos for accidental content reversions.
