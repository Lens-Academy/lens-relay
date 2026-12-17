#!/usr/bin/env bash
#
# Start (or restart) the relay-git-sync container on the production box.
#
# Why this is not in docker-compose.prod.yaml:
#   relay-git-sync needs its SSH deploy key as the SSH_PRIVATE_KEY env var. The
#   key is a multi-line value that does not interpolate reliably through compose
#   (${VAR} from a multi-line .env), so a compose-created container starts
#   without the key and crash-loops — which silently breaks GitHub sync. This
#   script injects the key (and the other secrets) at runtime instead, reading
#   them from files on the box. No secret is baked into the image or this file.
#
# Run on the box after a deploy that recreated containers, or any time
# relay-git-sync is down:
#   bash scripts/start-git-sync.sh
#
# It joins the same Docker network as relay-server and applies the same log cap
# as the compose services (json-file, 50m x 5).
#
# File mounts over the stock image: persistence.py and webhook_handler.py carry
# our custom sync logic; app.py carries the COMMIT_INTERVAL env-var support;
# sync_engine.py carries the stale-export fix (record document hash only after
# a successful write - Lens-Academy/relay-git-sync#5); operations_queue.py and
# persistence.py also carry the commit-timer race fix (edits landing during a
# slow commit+push were left uncommitted, and failed pushes were never
# retried - Lens-Academy/relay-git-sync fix/commit-timer-race). sync_engine.py,
# operations_queue.py and relay_client.py additionally carry the sweep-NOOP +
# per-doc retry fixes (folder sweeps no longer re-fetch every markdown doc,
# and failed per-doc syncs are retried with capped backoff instead of being
# dropped - Lens-Academy/relay-git-sync fix/sweep-noop-and-retry); models.py,
# app.py, sync_engine.py and operations_queue.py also carry the periodic
# forced reconcile sweep (daily safety net re-fetching docs whose webhook or
# retry was lost - same PR). models.py MUST be mounted alongside them: it adds
# SyncRequest.force, which the other overrides read on every sweep.
# authorship.py and yjs_attribution.py are new modules (not in the stock image)
# that persistence.py imports for per-line authorship: one commit per author so
# git blame shows who wrote each line (Lens-Academy/relay-git-sync#8). Without
# them mounted the container fails at import. log_redaction.py is a new module
# (Lens-Academy/relay-git-sync#11) that masks the relay API key and GitHub
# tokens in logs and stdout; app.py, relay_client.py, git_config.py and cli.py
# import it, so it must be mounted or the container fails at import (the same
# PR also moves persistence.py's credential-bearing print()s to the logger so
# the filter catches them). http_timeout.py, which app.py and cli.py also
# import, is not mounted because the image already ships it, identical to
# relay-git-sync main. git_config.py and cli.py carry the rest of that PR
# (connector-URL credentials registered as exact-match secrets; cli.py installs
# the log filter for `docker exec ... cli.py` runs, which would otherwise print
# the key in plain text). The container's import path is /app only - an
# override that sits in $DATA_DIR but is not mounted here is not seen, and a
# new mount takes effect only when this script recreates the container, not
# on `docker restart`. COMMIT_INTERVAL
# sets the git commit+push cadence in seconds (default 10 upstream; we run 5
# for snappier GitHub sync). private_content.py (a new module persistence.py
# and sync_engine.py import) seals a private video's transcript and timings
# with PRIVATE_VIDEO_KEY before they reach git (docs/server-ops.md, "Private
# videos"); it is mounted, and required, once persistence.py imports it.
# relay_client.py and sync_engine.py also read a folder's file list from the
# relay's GET /d/<doc>/filemeta instead of decoding the whole folder doc, and
# let an ordinary folder sync skip files it already applied (Lens-Academy/
# relay-git-sync, Dec 2026; docs/server-ops.md "Git Sync"); against a relay
# without that route they fall back to the old way. These
# override files must be present in $DATA_DIR on the box.
set -euo pipefail

DATA_DIR=/root/relay-git-sync-data
KEY_FILE="$DATA_DIR/ssh/git_sync_key"
ENV_FILE=/root/lens-relay/.env
NETWORK=lens-relay_default
IMAGE=docker.system3.md/relay-git-sync:latest

[[ -r "$KEY_FILE" ]] || { echo "ERROR: SSH key not readable: $KEY_FILE" >&2; exit 1; }
[[ -r "$ENV_FILE" ]] || { echo "ERROR: env file not readable: $ENV_FILE" >&2; exit 1; }

# A missing override file would make Docker mount an empty directory in its
# place and crash-loop the container - fail fast instead.
for override in webhook_handler.py persistence.py app.py sync_engine.py operations_queue.py relay_client.py models.py authorship.py yjs_attribution.py log_redaction.py git_config.py cli.py; do
  [[ -f "$DATA_DIR/$override" ]] || { echo "ERROR: override file missing: $DATA_DIR/$override" >&2; exit 1; }
done
docker network inspect "$NETWORK" >/dev/null 2>&1 \
  || { echo "ERROR: docker network '$NETWORK' not found (is the compose stack up?)" >&2; exit 1; }

# Pull just the two values this service needs out of .env, without sourcing the
# whole file (it also holds a multi-line SSH_PRIVATE_KEY that would break a
# naive `source`). Strips an optional pair of surrounding quotes.
read_env() {
  local val
  val=$(grep -E "^$1=" "$ENV_FILE" | head -1 | cut -d= -f2-)
  # Strip one pair of surrounding quotes only if both ends match.
  if [[ "$val" == \"*\" || "$val" == \'*\' ]]; then
    val=${val:1:${#val}-2}
  fi
  printf '%s' "$val"
}

RELAY_SERVER_API_KEY=$(read_env RELAY_SERVER_API_KEY)
WEBHOOK_SECRET=$(read_env WEBHOOK_SECRET)
[[ -n "$RELAY_SERVER_API_KEY" ]] || { echo "ERROR: RELAY_SERVER_API_KEY missing from $ENV_FILE" >&2; exit 1; }
[[ -n "$WEBHOOK_SECRET" ]] || { echo "ERROR: WEBHOOK_SECRET missing from $ENV_FILE" >&2; exit 1; }
# Optional: without it a private video's transcript reaches GitHub as its
# frontmatter only, and the platform cannot show the video to anyone.
PRIVATE_VIDEO_KEY=$(read_env PRIVATE_VIDEO_KEY)

# Sealing private videos (private_content.py) is on once the persistence.py in
# $DATA_DIR imports it. Until relay-git-sync's sealing is deployed there it does
# not, and this script must still start the container as before.
SEALING=()
if grep -q '^import private_content' "$DATA_DIR/persistence.py"; then
  [[ -f "$DATA_DIR/private_content.py" ]] \
    || { echo "ERROR: persistence.py imports private_content, but $DATA_DIR/private_content.py is missing" >&2; exit 1; }
  SEALING=(-v "$DATA_DIR/private_content.py:/app/private_content.py")
  [[ -n "$PRIVATE_VIDEO_KEY" ]] || echo "WARNING: PRIVATE_VIDEO_KEY missing from $ENV_FILE: private videos will sync as frontmatter only" >&2
fi

# Remove any existing container (running or stopped) before recreating.
docker rm -f relay-git-sync 2>/dev/null || true

docker run -d \
  --name relay-git-sync \
  --restart unless-stopped \
  --network "$NETWORK" \
  -p 127.0.0.1:8001:8000 \
  --log-opt max-size=50m \
  --log-opt max-file=5 \
  -v "$DATA_DIR:/data" \
  -v "$DATA_DIR/webhook_handler.py:/app/webhook_handler.py" \
  -v "$DATA_DIR/persistence.py:/app/persistence.py" \
  -v "$DATA_DIR/app.py:/app/app.py" \
  -v "$DATA_DIR/sync_engine.py:/app/sync_engine.py" \
  -v "$DATA_DIR/operations_queue.py:/app/operations_queue.py" \
  -v "$DATA_DIR/relay_client.py:/app/relay_client.py" \
  -v "$DATA_DIR/models.py:/app/models.py" \
  -v "$DATA_DIR/authorship.py:/app/authorship.py" \
  -v "$DATA_DIR/yjs_attribution.py:/app/yjs_attribution.py" \
  -v "$DATA_DIR/log_redaction.py:/app/log_redaction.py" \
  -v "$DATA_DIR/git_config.py:/app/git_config.py" \
  -v "$DATA_DIR/cli.py:/app/cli.py" \
  ${SEALING[@]+"${SEALING[@]}"} \
  -e RELAY_GIT_DATA_DIR=/data \
  -e RELAY_SERVER_URL=http://relay-server:8080 \
  -e RELAY_SERVER_API_KEY="$RELAY_SERVER_API_KEY" \
  -e WEBHOOK_SECRET="$WEBHOOK_SECRET" \
  -e PRIVATE_VIDEO_KEY="$PRIVATE_VIDEO_KEY" \
  -e COMMIT_INTERVAL=5 \
  -e SSH_PRIVATE_KEY="$(cat "$KEY_FILE")" \
  "$IMAGE"

echo "relay-git-sync started on network $NETWORK. Check: docker logs --tail 20 relay-git-sync"
