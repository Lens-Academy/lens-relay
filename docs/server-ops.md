# Relay Server Operations

Production server operations for the relay infrastructure at `relay.lensacademy.org`.

## Server

- **IP:** 46.224.127.155
- **SSH:** `ssh -i ~/.ssh/hetzner_corec root@46.224.127.155`
- **Relay Server ID:** `cb696037-0f72-4e93-8717-4e433129d789`
- **Domain:** lensacademy.org (Cloudflare)

## Architecture

```
Internet → Cloudflare (HTTPS/443) ← cloudflared (outbound tunnel) → relay-server (HTTP/8080)
```

### Cloudflare Tunnel

- **Tunnel ID:** `78fd1b0b-09c6-460d-b9ab-672d3b337cac`
- Traffic routes through Cloudflare Tunnel (no inbound ports needed)
- cloudflared creates outbound-only connection to Cloudflare edge
- Configured in Cloudflare Zero Trust dashboard under Networks → Tunnels

### Docker Containers

1. **cloudflared** — Cloudflare Tunnel connector
   - Image: `cloudflare/cloudflared:latest`
   - Routes `relay.lensacademy.org` to `relay-server:8080`
   - Network: default compose network

2. **relay-server** — Main relay server (customized)
   - Image: `relay-server:custom` (built from modified source)
   - Port: 8080 (internal only, accessed via cloudflared)
   - Config: `/root/relay.toml`
   - Credentials: `/root/auth.env` (R2 access keys)
   - Storage: Cloudflare R2 bucket `lens-relay-storage`
   - Network: default compose network

3. **relay-git-sync** — Git synchronization service
   - Image: `docker.system3.md/relay-git-sync:latest` (with patched persistence.py)
   - Port: 8000 (internal only, receives webhooks from relay-server)
   - Config: `/root/relay-git-sync-data/git_connectors.toml`
   - Data: `/root/relay-git-sync-data/`
   - Network: `lens-relay_default` (joins the compose network)
   - **Started by `scripts/start-git-sync.sh`, NOT by compose.** Its SSH deploy
     key is multi-line and does not interpolate reliably through compose, so a
     compose-created container would start without the key and crash-loop
     (breaking GitHub sync). The script injects the key from file at runtime.
     Restart it — e.g. after a deploy that recreated containers — with
     `bash scripts/start-git-sync.sh`.

4. **lens-editor** — Web editor frontend + Discord bridge
   - Image: `lens-editor:custom` (made by `scripts/deploy-lens-editor.sh`, see "Deploying the editor")
   - Port: 3000 (internal, accessed via cloudflared)
   - Includes Discord API proxy (merged from discord-bridge sidecar)
   - Network: default compose network

## Cloudflare R2 Storage

- **Bucket:** `lens-relay-storage`
- **Account ID:** `a6d884b270b09f11bd79a048e42f88d2`
- **Endpoint:** `https://a6d884b270b09f11bd79a048e42f88d2.r2.cloudflarestorage.com`

**relay.toml storage configuration:**
```toml
[store]
type = "cloudflare"
account_id = "a6d884b270b09f11bd79a048e42f88d2"
bucket = "lens-relay-storage"
prefix = ""
```

**Credentials** in `/root/auth.env` (not in relay.toml for security):
```bash
AWS_ACCESS_KEY_ID=<access-key>
AWS_SECRET_ACCESS_KEY=<secret-key>
```

### R2 Storage Structure

Documents and attachments are stored separately with different UUIDs:

```
lens-relay-storage/
├── <relay-id>-<doc-uuid>/           # Documents
│   └── ...                          # CRDT data for each markdown file
└── files/
    └── <relay-id>-<attachment-uuid>/  # Attachments
        └── <filename>                 # Actual image/file data
```

**How attachments are linked:**
1. Markdown document has its own UUID (e.g., `076d2f81-...`)
2. Document content references attachment by filename: `![[my-image.webp]]`
3. `shared_folders.json` metadata maps filename → attachment UUID (e.g., `0c95356e-...`)
4. Attachment stored in R2 at `files/<relay-id>-<attachment-uuid>/`

**Inspecting storage:**
```bash
# List document folders
rclone lsd r2:lens-relay-storage/ | grep -v files

# List attachment folders
rclone lsd r2:lens-relay-storage/files/

# Check attachment metadata
cat /root/relay-git-sync-data/state/cb696037-0f72-4e93-8717-4e433129d789/shared_folders.json | python3 -c "
import sys,json
d = json.load(sys.stdin)
for folder_id, files in d.items():
    for path, meta in files.items():
        if meta.get('type') == 'image':
            print(f'{path}: {meta.get(\"id\")}')" | head -10
```

### Attachments (images)

Binary files live as blobs at `files/<relay-id>-<uuid>/<sha256>` with a
`filemeta_v0` entry (`type: image`, `hash`, `mimetype`) in the folder doc;
relay-git-sync commits them into the synced repo. Documents embed them as
`![[attachments/<file>|alt]]`; the platform renders that from lens-edu-staging's
raw URL (content_processor/src/image-embeds.ts in lens-platform), so production
content uses staging's files too: never delete a staging attachment.
Production validation still checks each embed against lens-edu-production's
own files (`image-not-found`), so promote the image with the file that embeds
it; the Promote page's course and module filters leave images out.

**Writers.** The article importer (PDF figures, image rehosting for HTML imports) and the MCP
`import_attachment` tool all go through lens-editor, which uploads with the
relay server token:

- `POST /doc/attachment?folder=&path=&mimetype=[&overwrite=true]` (relay,
  server token): raw bytes in the body. Same bytes at an existing path →
  200 `created:false` (idempotent). Different bytes → **409** with
  `existing_hash`, unless `overwrite=true`, which keeps the file's uuid and
  repoints the entry at the new hash (`overwritten:true`). Callers treat a
  409 as "pick another name" (the importer retries with a longer hash suffix).
- `GET /doc/attachment/by-hash?folder=&sha256=` (relay, server token): is a
  blob with these bytes already in the folder? Returns `{found, path, uuid,
  doc_id, mimetype}`.
- `POST /api/attachments/import` (lens-editor, edit share token): body
  `{folder, url | content_base64, file_path? | stem?, mimetype?, overwrite?}`.
  Fetches with the importer's SSRF guard (or decodes base64), sniffs magic
  bytes (png/jpeg/gif/webp, or svg after sanitizing), enforces 20 MiB hard / 5 MiB
  soft, dedups via `by-hash`, uploads via `/doc/attachment`.

**Naming.** Importer figures: `<slug>-fig<N>-<sha1_8>.<ext>` /
`<slug>-img<N>-<sha1_8>.<ext>`. MCP uploads: `<stem>-<sha256_8>.<ext>`, or the
exact `file_path` the agent passed (must be `<folder>/attachments/<name>.<ext>`,
extension matching the sniffed type). Only `attachments/` is writable through
the tool.

**Dedup.** Uploaders look the sha256 up first; identical bytes are never
stored twice (`deduplicated_from` names the existing path). Overwrites skip
the lookup because the path, not the bytes, is the intent.

**Overwrite and the CDN.** New paths are public as soon as git-sync pushes
(~10-30 s). raw.githubusercontent.com caches for `max-age=300`, so an
overwritten file can keep serving the old bytes for up to 5 minutes.

**Logging.** Uploads are logged by both containers (`[attachments] …` in
lens-editor, `import_attachment` spans in the relay) and appear on the
editor's Recent changes page under the attachment path for the AI actor.
That entry lives in the in-memory recent-changes index only (attachments have
no Y.Doc to persist an `activity_v0` event in), so it disappears on relay
restart.

### Deleting: the trash folder and the purge sweep

There is no immediate delete. The MCP `delete` tool and the editor's Delete
action (`POST /doc/trash`, body `{path, force?}`, server token) move the
entry to `<shared folder>/_trash/` with its relative path preserved
(`Lens Edu/articles/x.md` becomes `Lens Edu/_trash/articles/x.md`; a folder
takes its whole subtree along) and stamp every moved `filemeta_v0` entry
with `trashed_at` (unix ms). The content Y.Doc keeps its id, blobs keep
their keys, and no other document is rewritten. `_deprecated/` is a
different mechanism and is never touched.

**Refusal.** A delete is refused (MCP tool error; HTTP 409 with a JSON body
`{error, code: "inbound_links", referencing: [{path, count}]}`) while any
document outside the deleted subtree links into it. `force: true` trashes
anyway and leaves those links as they are; `validate_content` keeps
reporting them. Deleting `_trash` itself, a shared-folder root, or something
already in the trash is an error. When the trash already holds the path
(the same name deleted twice within the retention period) the new entry gets
the lowest free `-2`, `-3`, ... suffix before the extension
(`_trash/articles/x-2.md`); a folder is suffixed as a whole (`_trash/Dir-2/`)
so its subtree stays together, and the response lists the final paths. Admin
and Edit tokens only:
Suggest tokens get an access-denied error from the MCP dispatcher and a 403
from the editor proxy (`server/relay-proxy-auth.ts`). Folder-scoped tokens
get the same prefix check as `move`.

**Restore.** A plain `move` out of `_trash/` (MCP tool or the editor's
Move/Rename) restores the entry and clears `trashed_at`; markdown, folder
and blob moves all do this. Moving something *into* `_trash/` by hand is
allowed; the sweep stamps it on first sight so it expires too. Restoring an
article back into `Lens Edu/articles/` is allowed (it already existed).

**Purge.** `[server] trash_retention_days` in `relay.toml` (also
`--trash-retention-days` and `RELAY_SERVER_TRASH_RETENTION_DAYS`; default
10, `0` disables) drives a sweep that runs hourly, first 5 minutes after
boot (`crates/relay/src/server/trash.rs`). For every entry under `_trash/`
whose stamp is older than the retention it deletes the `filemeta_v0` and
legacy `docs` entries, evicts the doc from memory, removes
`<doc>/data.ysweet` and every `files/<doc>/*` blob from the store, and drops
the search, suggestions, recent-changes, resolver and backlink index
entries. Empty folders left under `_trash/` are removed. Each purge logs
`Purged trashed entry` at info with the path, doc id and `trashed_at`; a
failing entry is logged, counted and retried next sweep; a doc with an open
connection is deferred.

**Dry run (default).** `[server] trash_purge_dry_run` (also
`RELAY_SERVER_TRASH_PURGE_DRY_RUN`) defaults to `true`: the sweep then only
logs `Trash purge dry run: would purge entry` (and `would stamp` / `would
remove empty trash folder`) and changes nothing. Read those lines, then set
it to `false` to let the sweep delete. Each store call of the sweep is
bounded (60 s), and its lock-taking steps run on the blocking pool so a
contended lock can never park a tokio worker.

Purge is final on the relay (git history in the
synced repo is the backstop, since relay-git-sync exports `_trash/` like any
other folder and drops the file once purged).

**Local testing.** `RELAY_TRASH_SWEEP_INTERVAL_SECS=<n>` shortens both the
first-run delay and the interval, and `--trash-retention-days` accepts a
fraction (e.g. `0.00002` is about 1.7 s). Never set the env override in
production.

**Recent changes.** A trashed file shows on the editor's Recent changes page
as a `trash` event (old = original path, new = trash path). In-memory only,
best effort: the next content re-index of that doc replaces it.

**Reading.** The MCP `read` tool returns raster attachments (≤ 5 MiB) as an
image content block and `.svg` attachments as their XML text; `create`/`edit`
refuse image paths.

### Backups

`scripts/r2-backup.sh` runs hourly from root's crontab and snapshots
`lens-relay-storage` into a separate bucket, `lens-relay-backups` (location
hint WEUR, Standard storage class, private):

```
0 * * * * nice -n 10 /root/lens-relay/scripts/r2-backup.sh >> /var/log/r2-backup.log 2>&1
```

| Tier | Prefix | Holds | Made | Kept |
|------|--------|-------|------|------|
| Daily | `daily/YYYY-MM-DD/` | every object | first run of the day | 22 days |
| Hourly | `hourly/YYYY-MM-DD-HH/` | the objects that changed since the last snapshot | every hour in which an object changed | that day and the next |
| Weekly | `weekly/YYYY-WW/` | every object, as in the oldest daily (about three weeks older than its name) | once a week | ~26 weeks |
| Record | `lists/YYYY-MM-DD-HH/objects.tsv` | every object and the MD5 the backups hold for it | every hour | that day and the next |
| | `current/` | the newest backed-up version of every object | | |
| | `done/daily/…/ok`, `done/weekly/…/ok` | marks a daily or weekly complete | after its copy | with it |

The header of `scripts/r2-backup.sh` says how a run works. An hour is
restored from its day's daily and that day's hourlies up to it, so hourlies
and records are pruned a whole day at a time, once the next day is over: 24
to 48 hours are kept. Source and destination use the same rclone remote
(`r2bk`), so each copy is a server-side `CopyObject` inside Cloudflare and no
data passes through prod.

**When a run fails** it writes one `FAILED:` line to the log and exits 1,
and the next run tries again. A daily or weekly that a run did not finish
has no `done/` marker, so it is never used. One `FAILED:` line needs no
action. The same `FAILED:` line in two runs in a row, or "the live bucket
lists as empty", needs a person. While the daily fails, each run stops
before its hourly and its pruning. Nothing alerts on these lines yet.

**The first run after this script was deployed** marks the dailies and
weeklies that the old script made as "made by the old backup script, not
checked to be complete" (`done/backfill/ok` records that this is done), and
copies every object once into that hour's hourly and into `current/`: about
21k Class A requests, once.

**Cost** is requests: R2 bills each list call and each copy (Class A, $4.50
per million after the first million a month). On 28 Oct 2026 the bucket held
10,721 objects and 1 to 17 changed in an hour, so an hourly run made about
45 Class A requests and the daily copy about 10,700: under 0.5M a month.
Copying every object every hour, as the old script did, cost about 21M a
month (~$90): Cloudflare measured 715k Class A requests a day on 27 Oct 2026.
Storage is ~30 GB.

`scripts/r2-backup.test.sh` runs both scripts over simulated days against
local folders, including a failure at each step
(CI: `.github/workflows/r2-backup.yml`).

- **Credentials:** R2 API token `relay-backup-job` (Object Read & Write on
  `lens-relay-storage` and `lens-relay-backups` only), configured as the
  rclone remote `r2bk` in `/root/.config/rclone/rclone.conf`. The relay's own
  key (`/root/auth.env`) cannot see the backup bucket.
- **`r2bk` needs `no_head = true`.** Ubuntu's rclone (1.60) checks each upload
  with `HEAD ?versionId=…`, which R2 answers with `501 Not Implemented` even
  though the upload succeeded. `no_head` skips that check; Content-MD5 still
  verifies the bytes.
- **History:** until October 2026 snapshots were downloaded to
  `/root/backups/r2` on prod, which filled the disk. Those snapshots were
  uploaded into the bucket under their original names, so they expire on
  their original schedule.

**Restoring.** `scripts/r2-backup-restore.sh [--confirm] POINT TARGET [OBJECT]`
restores the bucket, or one document or attachment, into an empty folder,
then checks it: exactly the objects that existed at that point, each with its
MD5. A difference is an error. POINT is one of:

- a daily, `daily/2026-10-28`;
- a weekly, `weekly/2026-43` (the script says which daily it holds);
- an hour, `2026-10-28-14`. If that hour has no record (its run failed), the
  script uses the last hour before it that has one, and says so. With none,
  it refuses.

OBJECT is a document folder or an attachment path; see
[R2 Storage Structure](#r2-storage-structure). The script first prints a plan:
the point, how many objects, what it reads and where it writes. At a terminal
it then asks you to type `restore`. Without a terminal (for example in an AI
agent's shell) it stops with exit 3 unless `--confirm` is given. An AI agent
must show the owner that plan and get a yes before it adds `--confirm`, and
again before it copies anything into the live bucket.

**Before you copy anything back, make sure the relay does not have that
document loaded, or stop the relay.** The relay keeps loaded documents in
memory and saves them over the store, so it would overwrite the copy.

```bash
rclone lsf --dirs-only r2bk:lens-relay-backups/lists                          # hours with a record
scripts/r2-backup-restore.sh 2026-10-28-14 /tmp/restore <doc>                 # <doc> as it was at 14:00
rclone copy /tmp/restore/<doc> r2bk:lens-relay-storage/<doc>                  # after inspecting it
```

Leave out `<doc>` for the whole bucket (~600 MB; check the free disk first).
Hourly snapshots that the old script made are full copies without a record,
so the restore script refuses them; copy from them directly. They are pruned
two days after the deploy.

## Key Files

| File | Purpose |
|------|---------|
| `/root/relay.toml` | Relay server configuration |
| `/root/auth.env` | Cloudflare R2 credentials |
| `/root/relay-git-sync-data/git_connectors.toml` | Maps shared folders to GitHub repos |
| `/root/relay-git-sync-data/webhook_handler.py` | Patched webhook handler (mounted volume) |
| `/root/relay-git-sync-data/persistence.py` | Patched persistence.py for SSH config support |
| `/root/relay-git-sync-data/private_content.py` | Seals private video transcripts before they reach git (see "Private videos" below) |
| `/root/relay-git-sync-data/*.py` (others) | Further relay-git-sync overrides; the authoritative list of what is mounted into `/app` is `scripts/start-git-sync.sh` |
| `/root/relay-git-sync-data/ssh/config` | SSH config with host aliases for multiple deploy keys |
| `/root/relay-git-sync-data/ssh/git_sync_key` | SSH key for lens-relay repo |
| `/root/relay-git-sync-data/ssh/educational_key` | SSH key for lens-educational-content repo |
| `/root/relay-git-sync-data/ssh/edu_private_key` | SSH key for lens-edu-private-relay repo |

## Git Sync

### Synced Folders

| Obsidian Folder | Shared Folder ID | GitHub Repo | Branch |
|-----------------|------------------|-------------|--------|
| Lens | `fbd5eb54-73cc-41b0-ac28-2b93d3b4244e` | [Lens-Academy/lens-folder-relay](https://github.com/Lens-Academy/lens-folder-relay) | main |
| Lens Edu | `ea4015da-24af-4d9d-ac49-8c902cb17121` | [Lens-Academy/lens-edu-staging](https://github.com/Lens-Academy/lens-edu-staging) | staging |
| Lens Edu Private | `24027431-24c0-42c2-9f8f-04ed0dd458aa` | [Lens-Academy/lens-edu-private-relay](https://github.com/Lens-Academy/lens-edu-private-relay) | main |

- **Sync interval:** Changes committed every ~5 seconds (`COMMIT_INTERVAL=5` in `scripts/start-git-sync.sh`)
- **Webhook endpoint:** https://relay.lensacademy.org/git-sync/webhooks
- **Folder file lists:** relay-git-sync reads a folder's `filemeta_v0` from the relay's `GET /d/<folder doc>/filemeta`
  (JSON, same auth as `as-update`), not by downloading the whole folder doc: in December 2026 that download took
  88-138 s for Lens Edu, on the one worker every sync waits on, so a new file took 3-4 minutes to reach
  lens-edu-staging. A relay without the route still works; relay-git-sync falls back to `as-update` (and logs it).
  An ordinary folder sync also leaves alone files unchanged since it last applied them; the daily forced reconcile
  sweep still checks every file.
- **Measuring the delay:** in `docker logs -t relay-git-sync`, the gap between `Processing document change for …
  resource X` and the next `Resource X …` line is the time the worker spent on X; every other change waits behind it.

### Private videos

A Markdown file whose frontmatter says `private: true` (a video transcript licensed to course participants only)
never reaches the public GitHub repos in the clear, in any folder. relay-git-sync (`private_content.py`, from our
fork Lens-Academy/relay-git-sync) writes its title, channel, `private: true` and `sealed: v1`, then the whole file
encrypted (AES-256-GCM) with `PRIVATE_VIDEO_KEY`; the `<name>.timestamps.json` beside it, which holds the same
words, goes sealed too. It errs towards sealing: a file is written in the clear only when the platform will
certainly read it as public (one plain `private: false`, no pending changes or comments in the frontmatter, YAML
that parses), and timings only beside such a transcript. The Relay keeps the originals, and the Lens platform opens
the sealed files with the same key when it fetches the content repo (lens-platform `core/content/sealed.py`, and
`content_processor/src/engine/sealed.ts` for the engine). A file the key cannot open is a private video no one is
shown.

- **The key** is 32 random bytes, base64: `python3 -c "import base64, os; print(base64.b64encode(os.urandom(32)).decode())"`.
  It goes in `/root/lens-relay/.env` as `PRIVATE_VIDEO_KEY` (read by `scripts/start-git-sync.sh`) and in the
  platform's Railway variables for staging and production. Keep it only there: anyone with it can read the
  sealed transcripts in the public repos.
- **Order:** (1) merge the platform change to staging: that publishes the content processor that reads sealed files
  (content CI uses the newest on its next run; an older one fails on them), and set the key on staging. (2) Promote
  it to production, with the key set there. (3) Then relay-git-sync: copy `private_content.py` and the changed
  `persistence.py` and `sync_engine.py` into `/root/relay-git-sync-data/`, add the key to `.env`, and run
  `bash scripts/start-git-sync.sh`. Without the key relay-git-sync writes the frontmatter only, and the platform
  then shows those videos to no one.
- **Already private when it starts:** relay-git-sync seals those from its copy on disk when it first opens each
  repo, and the next commit takes them. A link or transcript already pushed stays in the repo's history, and a
  video marked private later was public until then.
- **Changing the key:** give every platform the new one together; relay-git-sync re-exports each private file once
  (its next folder sync finds it differs). A machine whose content-engine store survives restarts
  (`CONTENT_ENGINE_STORE_DIR`) keeps what it built with the old key until that store is deleted; Railway starts
  each deploy with an empty one.
- **Known gaps:** an export that lands between the commit's seal step and `git add` can leave the timings of a video
  just made private in the clear at the branch head until its next change (those bytes were public already). The
  editor's file-status panel shows a private transcript as not yet published (it compares the Relay's blob with
  the sealed one), and git history shows sealed diffs. Without the key, relay-git-sync re-fetches private files on
  every folder sync.

### Git Connector Config

`/root/relay-git-sync-data/git_connectors.toml`:
```toml
[[git_connector]]
shared_folder_id = "fbd5eb54-73cc-41b0-ac28-2b93d3b4244e"
relay_id = "cb696037-0f72-4e93-8717-4e433129d789"
url = "git@github.com:Lens-Academy/lens-folder-relay.git"
branch = "main"
remote_name = "origin"
prefix = ""

[[git_connector]]
shared_folder_id = "ea4015da-24af-4d9d-ac49-8c902cb17121"
relay_id = "cb696037-0f72-4e93-8717-4e433129d789"
url = "git@github.com-educational:Lens-Academy/lens-edu-staging.git"
branch = "staging"
remote_name = "origin"
prefix = ""

[[git_connector]]
shared_folder_id = "24027431-24c0-42c2-9f8f-04ed0dd458aa"
relay_id = "cb696037-0f72-4e93-8717-4e433129d789"
url = "git@github.com-edu-private:Lens-Academy/lens-edu-private-relay.git"
branch = "main"
remote_name = "origin"
prefix = ""
```

### SSH Config for Multiple Repos

GitHub deploy keys can only be used for one repository. To sync multiple folders to different repos, we use SSH host aliases with separate keys.

`/root/relay-git-sync-data/ssh/config`:
```
# Default GitHub (lens-relay)
Host github.com
    HostName github.com
    User git
    IdentityFile /data/ssh/git_sync_key
    IdentitiesOnly yes

# Educational content repo
Host github.com-educational
    HostName github.com
    User git
    IdentityFile /data/ssh/educational_key
    IdentitiesOnly yes

# Private educational content repo
Host github.com-edu-private
    HostName github.com
    User git
    IdentityFile /data/ssh/edu_private_key
    IdentitiesOnly yes
```

**Adding a new repo:**
1. Generate a new SSH key: `ssh-keygen -t ed25519 -f /root/relay-git-sync-data/ssh/<new_key_name> -N ''`
2. Add the public key as a deploy key to the new GitHub repo (with write access)
3. Add a new Host block to `/root/relay-git-sync-data/ssh/config`
4. Add a new `[[git_connector]]` entry using the host alias (e.g., `git@github.com-newrepo:user/repo.git`)
5. Reload the container: `docker restart relay-git-sync` (or, if it isn't running, `bash scripts/start-git-sync.sh`)

**Patched persistence.py:** The stock relay-git-sync image hardcodes a single SSH key. We mount a patched `persistence.py` that uses `-F /data/ssh/config` instead, allowing SSH config-based key selection.

## Common Commands

```bash
# View logs
docker logs -f relay-server
docker logs -f cloudflared
docker logs -f relay-git-sync

# Restart services (restart reuses the existing container)
docker restart relay-server
docker restart cloudflared
docker restart relay-git-sync   # if the container was removed, recreate it: bash scripts/start-git-sync.sh
# after changing the set of mounted override files, recreate (restart keeps the old mounts):
#   bash scripts/start-git-sync.sh

# Check running containers
docker ps -a

# View relay config
cat /root/relay.toml

# Test SSH connections from git-sync container
docker exec relay-git-sync ssh -F /data/ssh/config -T git@github.com
docker exec relay-git-sync ssh -F /data/ssh/config -T git@github.com-educational
docker exec relay-git-sync ssh -F /data/ssh/config -T git@github.com-edu-private

# Manual sync of a specific folder
docker exec relay-git-sync uv run python cli.py sync \
  --relay-id cb696037-0f72-4e93-8717-4e433129d789 \
  --folder-id <folder-uuid>
```

## Relay Readiness Watchdog

A host-level systemd timer runs `/usr/local/bin/relay-watchdog.sh` every minute. It probes `http://relay-server:8080/ready` from Docker network `lens-relay_default` with `curlimages/curl:8.10.1`. After repeated readiness failures, it restarts only the `relay-server` container.

```bash
# Install or update watchdog files
docker pull curlimages/curl:8.10.1
install -m 0755 scripts/prod/relay-watchdog.sh /usr/local/bin/relay-watchdog.sh
install -m 0755 scripts/prod/relay-watchdog-report.sh /usr/local/bin/relay-watchdog-report.sh
install -m 0644 ops/systemd/relay-watchdog.service /etc/systemd/system/relay-watchdog.service
install -m 0644 ops/systemd/relay-watchdog.timer /etc/systemd/system/relay-watchdog.timer
systemctl daemon-reload
systemctl enable --now relay-watchdog.timer

# Check timer and recent runs
systemctl status relay-watchdog.timer
journalctl -u relay-watchdog.service -n 50
journalctl -t relay-watchdog -n 50

# Restart summaries
/usr/local/bin/relay-watchdog-report.sh 24
/usr/local/bin/relay-watchdog-report.sh 168

# Disable auto-restarts
systemctl disable --now relay-watchdog.timer
```

Counters are stored in `/var/lib/lens-relay-watchdog/state.env`. Restart events are appended to `/var/log/lens-relay-watchdog/restarts.jsonl`, and human-readable events are logged under `journalctl -t relay-watchdog`.

**Startup grace.** The relay answers `/ready` only once startup has loaded every doc, and a restart during that load only starts it again (the 2026-10-11 restart loop: startup took ~4m40s, the watchdog restarted at ~3 min, 15 times). So failed probes are not counted until the container has answered once since its current start, for at most `RELAY_WATCHDOG_STARTUP_GRACE_SECONDS` (default 300, `0` disables). Once it has answered, a hang is caught after the usual `RELAY_WATCHDOG_FAILS_REQUIRED` (default 3) failures, so keep that low rather than raising it to cover startup. A startup that never finishes is restarted after the grace plus the failure budget.

What to expect from the grace:

- "Has answered" is what the watchdog saw on its own once-a-minute probe. A relay that comes up and hangs before the next probe is treated as still starting, and is restarted only after the grace plus the failure budget.
- A container Docker's restart policy keeps restarting (a crash loop) gets a fresh grace every time it comes up, so a failed probe of it is not counted: restarting would not help. The journal line for each such probe carries Docker's own counter (`docker_restarts=N`). A container found not running at all is counted as before, grace or no grace.
- A container start time in the future (the host clock was set back) gets no grace.

The watchdog is installed on the host, not shipped in an image: after a change to `scripts/prod/relay-watchdog*.sh` or `ops/systemd/relay-watchdog.*`, run the install commands above again. `scripts/prod/relay-watchdog.test.sh` tests the script against a stub `docker`.

Environment overrides are supported by the watchdog script, including `RELAY_WATCHDOG_NETWORK`, `RELAY_WATCHDOG_FAILS_REQUIRED`, `RELAY_WATCHDOG_STARTUP_GRACE_SECONDS`, `RELAY_WATCHDOG_TIMEOUT_SECONDS`, and `RELAY_WATCHDOG_CURL_IMAGE`.

## Content Validation

Educational content is validated using a TypeScript parser/validator published as an npm package.

- **Package:** [lens-content-processor](https://www.npmjs.com/package/lens-content-processor) (v0.1.0)
- **Source:** Part of the lens-platform repo (`content_processor/`)

```bash
# Validate a content directory
npx lens-content-processor ./path/to/content --output result.json
```

### GitHub Actions Workflow

The Lens Edu production/staging repositories have automated validation via `.github/workflows/validate.yml`:
- Pull requests to production `main`, manual dispatch, scheduled every 5 minutes (validates staging `staging` branch)
- Skips if commit is < 5 minutes old or already validated

**Modifying the workflow** — never push directly to the educational content repo. Edit via the relay server:
```bash
ssh -i ~/.ssh/hetzner_corec root@46.224.127.155

vim /root/relay-git-sync-data/repos/cb696037-0f72-4e93-8717-4e433129d789/ea4015da-24af-4d9d-ac49-8c902cb17121/.github/workflows/validate.yml

docker exec relay-git-sync bash -c 'cd /data/repos/cb696037-0f72-4e93-8717-4e433129d789/ea4015da-24af-4d9d-ac49-8c902cb17121 && git add -A && git commit -m "Update workflow" && GIT_SSH_COMMAND="ssh -F /data/ssh/config" git push origin staging'
```

## Iliad course sync

The lens-editor server keeps the Iliad Intensive course in Lens Edu a
read-only copy of https://iliad-intensive.org
(`lens-editor/server/source-sync/iliad/`, start at `types.ts` and `sync.ts`).
It is off until `ILIAD_SYNC_COURSE` names the course file.

**What a run does.** Every `SOURCE_SYNC_INTERVAL_MINUTES` it asks the site
which source commit it was built from and reads the course file. If the
course file's `upstream_commit` is that commit and its `sync_rules` is the
version of the sync's rules (`SYNC_RULES` in `course-files.ts`), the run
ends: one request and one file read. Otherwise it reads the 28 worksheets and every module and lens
of the course, and writes, moves and trashes what differs. The course file's
`upstream_commit` is written last, so a run that stops early is done again by
the next one.

**Turn it on.** The image needs this code, `@resvg/resvg-js` and the
`font-dejavu` package (both are in it), so deploy the editor first. Then set
in `/root/lens-relay/.env`:

```
ILIAD_SYNC_COURSE="Lens Edu/courses/in-development/iliad-intensive-demo.md"
```

and recreate the container (`docker compose -f docker-compose.prod.yaml up -d
lens-editor`). When the course file moves to another `courses/` folder,
change the variable to its new path, or the sync stops with "the course file
does not exist".

**The first run** starts from the hand import of 8 Oct 2026 and takes a few
minutes. It moves the course's lenses to `Lenses/Iliad/<day>/` and its
modules to `modules/Iliad/`, gives every lens its pin (`upstream_key`,
`upstream_fingerprint`, `synced_from` in the frontmatter), draws the figures
again as new attachments, and trashes one lens whose text joins the lens
before it. Lens ids do not change. Promote the result to production as one
set: git records a moved module as a delete and an add.

**Turn it off.** Empty `ILIAD_SYNC_COURSE` and recreate the container. The
files stay as the last run left them.

**Run it again without a new Iliad commit** (after a fix to the converter or
the layout is deployed): a code change that must reach the course at once
increases `SYNC_RULES` in `course-files.ts`. Then the first run after the
deploy does a full pass. By hand: delete the `upstream_commit:` line from the
course file's frontmatter in the editor. Before either, make sure that
`ILIAD_SYNC_APPROVE_RETIREMENT` is empty: an approval is for one source
commit, and the new pass at that commit would use it too.

**What a person may change.** The text of a synced lens is overwritten at
the next new Iliad commit, whichever page that commit changes; the editor's
banner says so. Removing Iliad content by editing files does not work: the
next run puts it back or folds it into the lens before. These survive a run:
frontmatter fields the sync does not write; reading cards, which stay after
the same text (a card moves only when the text before it changes);
entries in an Iliad module that are not Iliad lenses (readings, a lens of our
own) and their order; choice groups in a module; and everything in the
course file except `upstream_commit` and `sync_rules`. A reading entry is
removed when the source of its day stops linking to it. Iliad moving a link
to another address of the same work (arXiv abs or pdf, LessWrong or the
Alignment Forum) does not remove it; moving it to a copy on another site
does.

**Choice groups.** Where Iliad lets a learner pick some of several readings,
the module lists them under `# Choose: k`. The learner completes k of them.
The sync puts the readings after an Iliad lens into a group in three cases:

- The lens's text gives them as alternatives: "Read [A], or [B], or [C]".
- The lens's text says to pick ("Pick one", "one of these papers"), and a
  list of the readings follows.
- A card list of the hand import (`:::require_x_optional_lenses{x=k}`) in
  the lens asks for k of them. Its cards may be written `::card[[...]]` or
  `<card>[[...]]</card>`; the sync reads both and copies them as written.

A card in a lens whose reading is now in a group leaves the lens, because
the module offers the reading in the group. A card list leaves only when a
group holds every reading it names.

The sync reads the text for this only when the text is new or changed, or
when `SYNC_RULES` changes. So a person who takes readings out of a group
keeps them out until Iliad changes that text. A group in a module stays,
whoever made it. When Iliad stops linking a reading of a group, the reading
leaves the group. A group with no more readings than it asks for is no
choice: the sync takes its heading out, keeps its readings as plain entries,
and says so in the log.

The sync writes each group at the level of the lens entries: `# Choose:`,
with `## Lens:` entries below it and no `optional::` on them. It writes the
other readings after an Iliad lens at that lens's level too. The platform
reads an entry one level below the lens entries as part of the entry above
it, and does not show it. (`choices.ts`; `arrangeChoices` in
`course-files.ts`.)

**Pending suggestions.** The sync reads every file as Lens publishes it, with
each pending suggestion rejected. A file that the run does not change keeps
its suggestions. A file that the run rewrites loses them, and the log names
the file.

**Changes that lose something wait.** A change that retires a lens, moves
where a lens starts, or removes a reading or a card is applied only once the
deploy that makes it is an hour old, because Iliad often fixes a bad deploy
within the hour, and a lost lens id loses learners' progress with it. Until
then the run changes nothing and logs what it is waiting to apply; every
other change of that deploy waits with it. A site that does not say when it
was deployed holds such changes until a person approves them (below).

**The log.** `docker logs lens-editor 2>&1 | grep iliad-sync`. Every line of
a message carries the prefix. A finished run prints one line with counts,
then one line per warning. A failed run prints `[iliad-sync] failed: <reason>`,
records nothing, and is tried again at the next interval, so a failure that
needs a person repeats until it is dealt with. The reasons that need a
person:

- *More than 3 lenses, readings or cards would go, or every lens of one
  page.* The message lists each with its reason. If Iliad lost the text by
  mistake, do nothing; the sync carries on when it is back. If the loss is
  right, set `ILIAD_SYNC_APPROVE_RETIREMENT=<the commit in the message>` in
  `.env` and recreate the container. The approval is for that commit only;
  it also lets a held change through at once.
- *A lens that a module lists is missing or cannot be read.* The message
  names the module. Restore the file from `_trash` or fix its frontmatter;
  the sync will not guess, because a new file would get a new id.
- *The course file does not exist.* It was moved or renamed: set
  `ILIAD_SYNC_COURSE` to its new path and recreate the container.
- *A file changed during the run.* Someone edited it meanwhile. Nothing to
  do: the next run plans again from the new state.
- *A figure has text and this machine has no font.* The image was built
  without `font-dejavu`.

A figure that cannot be fetched or drawn does not stop the sync: the lens
links to the figure on Iliad's site, the run warns, and the next Iliad commit
tries again.

**Summaries.** `ILIAD_SYNC_SUMMARIES=1` lets a model (the article importer's
Claude pool) write `tldr` and `summary_for_tutor` for new lenses and for
lenses whose text changed. Without it a new lens has neither (the validator
warns), and a summary that names a section number can go stale when Iliad
renumbers.

**Undo a retirement.** The lens is in `Lens Edu/_trash/` with its path until
the purge sweep removes it (see "Deleting" above). Move it back, put its
entry back in its module, and trash any lens the sync made in its place. It
keeps its id, but the sync retires it again unless its text is back in the
source.

**Try it on a copy.** `cd lens-editor && npx tsx scripts/iliad-sync.ts
--content <checkout of lens-edu-relay>` reads the live site and reports what
it would do; `--apply` changes the copy. It cannot write to a relay.

## Iliad Intensive Online

The online week of 14 to 18 Dec 2026 is a course of its own, built by
`lens-editor/server/source-sync/iliad/online/` (start at `build.ts`) from two
sources: Leonard Bereska's plan of the week (https://intensive-online.pages.dev),
copied into `week.json`, and the text of iliad-intensive.org, read and
converted as the Iliad course sync above reads it. It is off until
`ILIAD_ONLINE_COURSE` names the course file.

**What it makes.** In the course file's Relay folder:

- `courses/in-development/iliad-intensive-online.md`: a `# Module:` per day.
- `modules/Iliad Online/Iliad Online 1 - Monday.md` (to 5): a `# Lens:` per
  block of the day, in the day's order.
- `Lenses/Iliad Online/1 Monday/Iliad Online MON-7 - RL exercises.md`: one
  lens per block. It says what the block is (a live call, a lecture to
  watch, group or solo work) and how long it takes, where questions go, then
  each step; a step that names a section or an exercise of iliad-intensive.org
  shows it, as Leonard's site does: an exercise with its hints and solution
  (not the text after it on the page), a section with the text between its
  exercises but not the exercises, nor a definition the site lists with them
  ("More from this section" links to those).

A lens is keyed on its block's lasting key (`upstream_key: iliad-online#MON-7`,
`key` in `week.json`), and keeps its id whatever the block becomes. Leonard's
ids count the blocks of a day, so adding a block renumbers the ones after it:
the copy script gives each block the key of the same block in the checked-in
`week.json`. The same block is one with evidence: the same title (on another
day only when no other block has it, since "Questions" or "End of day"
recur), the same recording, the same sections, or, for a block of the same
kind on the same day, a title much like it; failing that, only a block renamed
in its place (the one left between the same two neighbours). A block may
change kind (a lecture whose recording is late becomes study time). Anything less certain gets a new key, so a lens is
never handed to another block. The script prints every block that is new,
left the week, or keeps the lens of a block with another id or title: review
those lines with the diff. Days are named by their code (MON is Monday), so their files never
move. Nothing is ever moved or trashed: a lens whose block leaves the week is
taken out of its module, and the log says which file to trash. A lens keeps
the `upstream_commit` of the run that last changed it, so a new commit of the
site rewrites only the lenses whose text changed.

**Turn it on.** Set in `/root/lens-relay/.env`

```
ILIAD_ONLINE_COURSE="Lens Edu/courses/in-development/iliad-intensive-online.md"
```

and recreate the container. The sync refuses to run when the course file is
gone but its modules are not (it was moved or trashed): it would otherwise make
a second course with the same slug. Set `ILIAD_ONLINE_COURSE` to the new path,
or restore the file. A run ends after one request to the site and
one file read when the course file records the site's commit (`upstream_commit`),
the week's version (`week`) and the rules' version (`sync_rules`,
`ONLINE_RULES` in `build.ts`). Its log lines start with `[iliad-online]`.

**When Leonard changes the week.** Run `cd lens-editor && npx tsx
scripts/iliad-online-week.ts`, review the diff of
`server/source-sync/iliad/online/week.json`, and deploy it: the next run
brings the course to it. `--out <file>` writes a preview elsewhere (keys still
come from the checked-in copy, so the preview can be copied over it). The
script stops if it finds no previous copy, unless `--first` says it is the
first. Leonard's day pages also list optional items outside the blocks (a
social room, an optional reading, Thursday's Stego Game); the copy leaves
them out. The script copies only what learners see: titles,
lengths, the block's text, its steps and the sections they name. Who hosts
a call, the notes on what is still to be decided, the state of each
recording and every link to a recording stay on Leonard's site.

**Videos.** The lectures are for course participants only, and Lens Edu is
mirrored to a public repository, so no video address is ever written by the
sync, and `week.json` cannot hold one (a test checks it). That covers video
sites, meeting recordings (Zoom) and file stores (Google Drive, Dropbox,
OneDrive, SharePoint, Box), with or without the `https://`. A lecture's lens
says the recording is coming, in a Text segment of its own, until someone adds
it: import the video as a private video (the Add Source page's "Private
video", or `import_source` with `private: true`), then replace that segment
with a `#### Video` segment whose `source::` links to the transcript (with
`from::`/`to::` if it is a cut). The sync writes only Text segments, so every
run keeps every other segment of a lens (Video, Question, Chat), whole and in
their order, under its introduction: a lecture in parts with a question
between them, or a part that plays on from the one before (no `source::`).
One added somewhere else moves there at the next run that changes something.

The lenses' `synced_from` link (shown to editors) goes to iliad-intensive.org,
not to Leonard's block pages, which list the recordings with their links.
The lenses do link to the forms on Leonard's site (daily feedback, research
question), because learners fill them in there. That site's schedule lists
each block's recording links without a sign-in, so the public files are two
clicks from the recordings until Leonard takes them off or gates them.

**What people may change.** Frontmatter fields the sync does not write
(`tldr`, `summary_for_tutor`, `tags`, and `authors` or `source_url` on a lens
the sync has none for) stay. In a module or the course file, lines under the
sync's own entries (`optional:: true`, a note) stay under them, and every
block the sync did not write (a `# Meeting:`, an extra `# Lens:`, also one
that lists a lens of the sync's under a title of its own) stays after the
entry it followed. A segment that is not a Text segment is kept whole, up
to the next heading: its fields, a field that runs on to more lines, `%%`
notes. Everything else in a lens is rewritten, Text segments a person added
too. Pending suggestions stay unless a run rewrites the
part they are in (the log says which file); one that breaks the frontmatter
(a suggested new field) does not stop a run, but a file whose frontmatter is
not valid YAML stops it, with the file's name. A file someone
saves while a run works is left as it is, and the course file keeps its old
commit, so the next run plans again from what was saved.

**Try it on a copy.** `cd lens-editor && npx tsx scripts/iliad-online.ts
--content <checkout of lens-edu-relay> [--apply]`. It cannot write to a relay.

## Atlas course sync

The lens-editor server keeps a course in Lens Edu a read-only copy of the AI
Safety Atlas's Google Docs, one module per chapter and one lens and article
per section (`lens-editor/server/source-sync/atlas/`; how it works is in the
headers of `types.ts` and `sync.ts`). The hand-curated Atlas course is a
different course; the sync does not touch it.

**Turn it on.** Put the course on one line in `/root/lens-relay/.env`, as
`ATLAS_SYNC_COURSES='[ ... ]'`, a JSON list with one entry per course; the
real course is `lens-editor/scripts/atlas-sync.config.example.json`. Each
Doc must be shared "anyone with the link can view", or with the service
account of `GOOGLE_SERVICE_ACCOUNT_JSON`. Recreate the container
(`docker compose -f docker-compose.prod.yaml up -d lens-editor`). A
configuration with a mistake logs `[atlas-sync] not started:` and every
problem, and leaves only this sync off. A change to the configuration
(credits, folder, prefixes) reaches the files at the next run.

**Turn it off.** Empty `ATLAS_SYNC_COURSES` and recreate the container. The
files stay as the last run left them.

**Charts.** Each interactive figure of Our World in Data (an `iframe` table
whose src is an OWID grapher page), and each `chart` table, that has a still
image gets a chart file `Lens Edu/charts/<course folder>/<id>.md`, which
lens-platform draws in place of that image. When the sync reads a chart's data, when it
replaces a file, and when it trashes one: the header of
`lens-editor/server/source-sync/charts/refresh.ts`. A chart with no file
(OWID retired it, or does not let its data be downloaded) stays a still
image.

**The log.** `docker logs lens-editor 2>&1 | grep atlas-sync`. A run prints
one line, `<course> at <revision>: ...`, then one line per warning. What may
need a person:

- *`N lens(es) are gone from the Docs for over an hour ... retired none`.*
  The sync retires at most 3 lenses at once, and never a whole chapter, by
  itself. If the Docs lost the text by mistake, put it back. If the loss is
  right, set `ATLAS_SYNC_APPROVE_RETIREMENT=<the value in the message>` in
  `.env`, recreate the container, and empty the variable again after the
  run. The value names those lenses, so it stands while the Docs change
  elsewhere, and approves no other lenses.
- *`<Doc link> was left out of this run`.* The Doc could not be read (not
  shared, deleted, network), its TITLE does not read `Chapter <N> -
  <Title>`, or an image of it failed to download. Its files stay as they
  are and nothing of it is retired. While the Docs stay as they were, the
  next runs log `still blocked` and look again in full once an hour.
- *`The chart "<id>" ... keeps its data of <date>: ...`, `... has no data,
  so its figure stays a still image: ...` or `"<path>" is not a chart file
  the sync can read`.* The chart's source answered with an error, or with
  data that failed a check, or someone edited the chart file. Each is
  logged once a day, when the chart is read; a source that answers 404 or
  403 (OWID retired the chart, or does not let its data be downloaded) is
  logged once, when it starts, and tried again weekly. Nothing to do unless
  it lasts: then replace the figure in the Doc. A `highlight` row's names
  that match nothing in the data are logged once.
- *`N chart(s) were not read`.* The run's time for charts ran out (OWID
  slow); the next run reads them first.
- *`failed: ...`.* Nothing was changed; the message says what to do (a lens
  that a module lists is missing, two lenses share an id, a course file the
  sync did not write, or a course file that was moved: set
  `ATLAS_SYNC_COURSES` to its new path). A file that changed during the run
  needs nothing: the next run plans again.

**Run it again without a change in the Docs** (after a fix to the converter
is deployed): increase `ATLAS_SYNC_RULES` in `atlas/sync.ts`, or delete the
`sync_rules:` line of the course file in the editor.

**Try it on a copy.** `cd lens-editor && npx tsx scripts/atlas-sync.ts`
prints its options. It reads a saved copy of the Docs and writes only to a
directory on disk.

## Lens Editor Production Promotion

The Lens Editor promotion feature compares the relay-owned staging repository
(`Lens-Academy/lens-edu-staging`, branch `staging`) against the curated
production repository (`Lens-Academy/lens-edu-production`, branch `production`).
Users with an `admin` share link select specific changed files and create
promotion pull requests into the production repo; `edit` links can change
content but not promote (mint promotion links with
`generate-share-link.ts --role admin`). The feature uses its own scratch clone
and GitHub token; it must not reuse or modify the `relay-git-sync` checkout,
container, or keys.

### Environment

Add these variables to the production `.env` used by
`docker-compose.prod.yaml`:

```bash
PROMOTION_ENABLED=true
PROMOTION_REPO_HOST_DIR=/root/lens-editor-promotion-data/repositories
PROMOTION_SSH_DIR=/root/lens-editor-promotion-data/ssh
PROMOTION_PRODUCTION_REPO_URL=git@github.com-lens-editor-promotion:Lens-Academy/lens-edu-production.git
PROMOTION_STAGING_REPO_URL=git@github.com-lens-editor-promotion:Lens-Academy/lens-edu-staging.git
PROMOTION_REPO_DIR=/data/lens-editor/promotion-repos/lens-edu-production
PROMOTION_MAIN_BRANCH=production
PROMOTION_STAGING_BRANCH=staging
PROMOTION_BRANCH_PREFIX=promote/lens-editor
PROMOTION_MERGE_METHOD=SQUASH
PROMOTION_GITHUB_OWNER=Lens-Academy
PROMOTION_GITHUB_REPO=lens-edu-production
GITHUB_TOKEN=github_pat_that_can_open_and_merge_pull_requests
```

`PROMOTION_ENABLED=false` disables the routes. With
`PROMOTION_ENABLED=true`, all required variables above must be present or the
promotion API returns a configuration error.

`PROMOTION_REPO_HOST_DIR` is mounted into the Lens Editor container at
`/data/lens-editor/promotion-repos`. `PROMOTION_REPO_DIR` is the container path
for the scratch clone and should stay under that mount.

Create a dedicated promotion SSH key and config, separate from relay-git-sync:

```bash
mkdir -p /root/lens-editor-promotion-data/ssh /root/lens-editor-promotion-data/repositories
ssh-keygen -t ed25519 -f /root/lens-editor-promotion-data/ssh/promotion_key -N ''
ssh-keyscan github.com > /root/lens-editor-promotion-data/ssh/known_hosts
cat >/root/lens-editor-promotion-data/ssh/config <<'EOF'
Host github.com-lens-editor-promotion
    HostName github.com
    User git
    IdentityFile /data/lens-editor-promotion-ssh/promotion_key
    UserKnownHostsFile /data/lens-editor-promotion-ssh/known_hosts
    IdentitiesOnly yes
EOF
chmod 700 /root/lens-editor-promotion-data/ssh
chmod 600 /root/lens-editor-promotion-data/ssh/promotion_key /root/lens-editor-promotion-data/ssh/config
chmod 644 /root/lens-editor-promotion-data/ssh/known_hosts
```

Verify GitHub's SSH host key fingerprint out of band before rollout; do not
blindly trust a stale or unexpected `ssh-keyscan` result.

Add `promotion_key.pub` as a read/write deploy key for
`Lens-Academy/lens-edu-production` and as a read-only deploy key for
`Lens-Academy/lens-edu-staging`. This key must not be one of the relay-git-sync
keys. The Lens Editor image includes `git` and `openssh-client`; compose sets
`GIT_SSH_COMMAND=ssh -F /data/lens-editor-promotion-ssh/config` for promotion
Git operations.

The GitHub token is for GitHub API operations: it opens each promotion's pull
request, then merges it at once. When the production branch still requires
something (a required check, a review), it asks for auto-merge instead, which
needs "Allow auto-merge" in the repository settings. A fine-grained token needs
"Contents" and "Pull requests" set to read and write. If the merge fails, the
pull request stays open and the editor says why. The token is not used by
`git clone`/`git push` while the remote uses SSH.

The promotion service never pushes to the staging repository; it only pushes
short-lived branches to the production repository whose names begin with
`PROMOTION_BRANCH_PREFIX`. A write-enabled deploy key cannot enforce
branch-prefix restrictions by itself, so protect production's `production`
branch and staging's `staging` branch with branch protection or rulesets. A
rule that requires a pull request with no approvals still lets promotions merge
at once; a required check or approval makes them wait for auto-merge instead.

Let the promotion service create the scratch clone on first use. It marks that
checkout with local git config and rejects existing checkouts without that
marker, even when the origin URL matches, so it cannot accidentally clean or
reset a relay-git-sync checkout. If `PROMOTION_REPO_DIR` already contains a
manual or old promotion clone, delete that scratch directory before enabling
promotion and let Lens Editor recreate it.

### Rollout Gates

Before setting `PROMOTION_ENABLED=true` in production, confirm that
`relay-git-sync` writes only to `Lens-Academy/lens-edu-staging` and that the
production platform reads `Lens-Academy/lens-edu-production`.

Verify relay-git-sync isolation before rollout:

- `PROMOTION_REPO_HOST_DIR` and `PROMOTION_SSH_DIR` must not be inside
  relay-git-sync's data directory.
- The promotion service must not mount or reuse relay-git-sync's working
  checkout.
- The promotion service must not reuse relay-git-sync's SSH private key.
- The promotion service must not restart, signal, inspect, or modify the
  `relay-git-sync` container.
- Do not run `scripts/start-git-sync.sh` or any Docker command targeting
  `relay-git-sync` as part of promotion setup.
- The only Git writes allowed from promotion are pushes of branches matching
  `PROMOTION_BRANCH_PREFIX`; never `staging`.

Run these checks on the production server:

```bash
set -euo pipefail
set -a
. ./.env
set +a
: "${PROMOTION_REPO_HOST_DIR:?set PROMOTION_REPO_HOST_DIR in .env}"
: "${PROMOTION_SSH_DIR:?set PROMOTION_SSH_DIR in .env}"
test -d "$PROMOTION_REPO_HOST_DIR"
test -d "$PROMOTION_SSH_DIR"
docker inspect relay-git-sync --format '{{json .Mounts}}'
case "$(realpath -e "$PROMOTION_REPO_HOST_DIR")/" in
  /root/relay-git-sync-data/*)
    echo "PROMOTION_REPO_HOST_DIR must not be inside relay-git-sync data" >&2
    exit 1
    ;;
esac
case "$(realpath -e "$PROMOTION_SSH_DIR")/" in
  /root/relay-git-sync-data/*)
    echo "PROMOTION_SSH_DIR must not be inside relay-git-sync data" >&2
    exit 1
    ;;
esac
```

Then manually confirm `PROMOTION_REPO_HOST_DIR` and `PROMOTION_SSH_DIR` are
separate persistent directories owned by the Lens Editor service, not by
relay-git-sync.

## Known Issues

### WebSocket File Descriptor Leak

The relay-server leaks socket file descriptors when WebSocket connections close. Sockets accumulate in CLOSE-WAIT state (~70/hour).

**Root cause:** Bug in relay-server (y-sweet) code — doesn't call close() on its end of TCP connections when the remote side closes.

**Workaround:** Increased FD limit to 65536 (from default 1024). Extends time-to-crash from ~14 hours to ~39 days.

### FD Monitoring

A cron job monitors FD usage every 5 minutes.

- **Log:** `/var/log/relay-fd-monitor.log`
- **Scripts:** `/usr/local/bin/relay-fd-monitor.sh`, `/usr/local/bin/relay-fd-report.sh`

```bash
# Quick report with trends
/usr/local/bin/relay-fd-report.sh

# Watch in real-time
tail -f /var/log/relay-fd-monitor.log
```

## Deploying / Updating

cloudflared, relay-server, and lens-editor are managed via
`docker-compose.prod.yaml` at the repo root. `relay-git-sync` is started
separately (see below):

```bash
# Deploy/update the compose-managed services. Build the relay image with the
# script, never a bare `compose build` / `compose build relay-server`:
# crates/relay-binary is gitignored and may be stale, so that fails on purpose,
# and so does an `up -d` that finds no relay-server:custom image to reuse. The
# script refuses a binary older than the relay source (see AGENTS.md,
# "Deploying to production").
# The editor image is not built here at all: see "Deploying the editor" below.
scripts/prod/build-relay-image.sh
docker compose -f docker-compose.prod.yaml up -d

# relay-git-sync is NOT in compose — (re)start it with its own script.
# Safe to run any time; required after anything that recreated containers.
bash scripts/start-git-sync.sh
```

Because `relay-git-sync` is not in compose, `docker compose down` stops only
cloudflared, relay-server, and lens-editor — it leaves git-sync running. Stop it
explicitly with `docker stop relay-git-sync` when tearing the stack down.

See `.env.example` for required environment variables.

### Deploying the editor

Run on your own machine or on Iris, never on prod:

```bash
scripts/deploy-lens-editor.sh                     # deploy the tip of origin/main
scripts/deploy-lens-editor.sh --build-only [REF]  # try REF's image on prod, leave the live editor alone
```

The script builds the front end and installs the Linux/musl dependencies locally, copies them to
`/root/lens-editor-release`, and runs `scripts/prod/install-lens-editor.sh` there. That script stops before changing
anything if disk or memory is low or `main` has moved on. It then copies the files into an image, checks that the image
can load its native modules and start its programs, tags the running image `lens-editor:rollback-<time>`, and recreates
only the editor container. If the new editor does not serve its page within about a minute, the old image is put back.
The script also fails if the relay restarted meanwhile, or does not answer the editor. The install runs detached: if
your connection drops it finishes by itself, and `/root/lens-editor-deploy.log` on prod says how it ended.

- **Roll back later:** the script ends by printing the command.
- **Deploy lock:** `/root/lens-editor-deploy.lock` keeps two deploys apart. A deploy cut off
  while copying, or a reboot, can leave it behind; remove it once no deploy is running.
- **System packages and the Claude Code CLI** are in `lens-editor/Dockerfile.runtime`, an image of its own. The next
  deploy after a change to that file builds it on prod, in a temporary builder limited to 1 GB of memory, and needs 2 GB available. To update the
  CLI, change its version there.
- **Disk:** after a successful deploy the script keeps the two newest old versions (`lens-editor:rollback-<time>`) and
  deletes the older ones. It leaves images with any other name, and old `lens-editor-runtime` images; remove those by
  hand with `docker rmi`. Root's crontab clears build cache unused for 3 days every night (04:40 UTC, log in `/var/log/docker-cache-prune.log`), never
  images.

## Troubleshooting

- **FD exhaustion:** Run `/usr/local/bin/relay-fd-report.sh`. If high, `docker restart relay-server`.
- **Container not starting:** Check `docker logs <container>`.
- **Connectivity:** `curl -v https://relay.lensacademy.org`. Check tunnel status in Cloudflare Zero Trust dashboard.
- **Git sync not working:** Check `docker logs --tail 50 relay-git-sync`. Test SSH keys from container. Verify deploy keys have write access on GitHub.
