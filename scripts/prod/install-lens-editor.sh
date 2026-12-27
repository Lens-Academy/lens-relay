#!/usr/bin/env bash
# Turn a copied lens-editor release into an image and, unless told not to, run it.
#
#   install-lens-editor.sh deploy|build-only COMMIT
#
# Runs on prod, from the release directory that scripts/deploy-lens-editor.sh
# copied there; use that script rather than calling this one. It compiles nothing.
# It never deletes an image.
set -euo pipefail

mode="$1"
commit="$2"
release="$(cd "$(dirname "$0")" && pwd)"
REPO="${LENS_RELAY_DIR:-/root/lens-relay}"
BUILDER=gentle
MIN_DISK_MB=4000
MIN_MEMORY_MB=1000
HEALTH_TRIES="${HEALTH_TRIES:-30}"

die() { echo "install-lens-editor: $*" >&2; exit 1; }
say() { echo "install-lens-editor: $*"; }

disk_mb() { df -Pm / | awk 'NR==2 {print $4}'; }
memory_mb() { free -m | awk '/^Mem:/ {print $7}'; }
relay_start() { docker inspect relay-server --format '{{.State.StartedAt}}'; }
compose_up() {
  docker compose -f "$REPO/docker-compose.prod.yaml" up -d --no-deps --force-recreate lens-editor
}
# The editor serves exactly the page given, and reaches the relay.
healthy() {
  local i
  for ((i = 0; i < HEALTH_TRIES; i++)); do
    if docker exec lens-editor wget -q -T 5 -O - http://127.0.0.1:3000/ 2>/dev/null | cmp -s - "$1" \
      && docker exec lens-editor wget -q -T 5 -O /dev/null http://relay-server:8080/ready 2>/dev/null; then
      return 0
    fi
    sleep 2
  done
  return 1
}

[ "$(disk_mb)" -ge "$MIN_DISK_MB" ] || die "only $(disk_mb) MB of disk free, need $MIN_DISK_MB. Nothing was changed."
[ "$(memory_mb)" -ge "$MIN_MEMORY_MB" ] || die "only $(memory_mb) MB of memory available, need $MIN_MEMORY_MB. Nothing was changed."
relay_before="$(relay_start)"

runtime="lens-editor-runtime:$(sha256sum "$release/Dockerfile.runtime" | cut -c1-12)"
if ! docker image inspect "$runtime" >/dev/null 2>&1; then
  docker buildx inspect "$BUILDER" >/dev/null 2>&1 \
    || die "no memory-limited builder '$BUILDER'. Create it: docker buildx create --name $BUILDER --driver docker-container --driver-opt memory=3g --driver-opt memory-swap=3g --driver-opt cpu-quota=100000 --driver-opt cpu-period=100000"
  say "building $runtime (only when Dockerfile.runtime has changed)"
  docker buildx build --builder "$BUILDER" --load -t "$runtime" - <"$release/Dockerfile.runtime"
fi

say "making the image"
docker build --quiet --build-arg RUNTIME_IMAGE="$runtime" \
  --label org.opencontainers.image.revision="$commit" \
  -t lens-editor:candidate -f "$release/Dockerfile.release" "$release" >/dev/null

# What a release built on another machine could get wrong: native modules, and
# the programs the server starts.
docker run --rm --init --network none --memory 512m lens-editor:candidate sh -ec '
  node -e "require(\"sharp\"); require(\"@resvg/resvg-js\")"
  npx tsx -e "const ok: boolean = true"
  claude --version; pandoc --version | head -1; command -v pdftoppm git ssh bash
' >/dev/null || die "the new image fails its check. The live editor was not touched."

if [ "$mode" = build-only ]; then
  say "built lens-editor:candidate from ${commit:0:12}; the live editor was not touched"
  exit 0
fi

git -C "$REPO" fetch --quiet origin main
git -C "$REPO" merge --quiet --ff-only "$commit"

old="$(docker inspect lens-editor --format '{{.Image}}')"
rollback="lens-editor:rollback-$(date -u +%Y%m%dT%H%M%SZ)"
docker tag "$old" "$rollback"
old_page="$(mktemp)"
trap 'rm -f "$old_page"' EXIT
docker exec lens-editor cat /app/dist/index.html >"$old_page"

docker tag lens-editor:candidate lens-editor:custom
if ! { compose_up && healthy "$release/dist/index.html"; }; then
  docker logs --tail 40 lens-editor >&2 || true
  docker tag "$rollback" lens-editor:custom
  compose_up && healthy "$old_page" || die "the new editor did not answer, AND NEITHER DOES THE OLD ONE ($rollback). The editor is down."
  die "the new editor did not answer. The old one ($rollback) is back."
fi

[ "$(relay_start)" = "$relay_before" ] || die "the editor is live, but relay-server restarted during the deploy. See: journalctl -k | grep -i oom"
say "live. To go back: docker tag $rollback lens-editor:custom && docker compose -f $REPO/docker-compose.prod.yaml up -d --no-deps --force-recreate lens-editor"
say "$(disk_mb) MB of disk free. Editor images kept:"
docker images lens-editor --format '  {{.Tag}}  {{.CreatedSince}}'
