#!/usr/bin/env bash
# Turn a copied lens-editor release into an image and, unless told not to, run it.
#
#   install-lens-editor.sh deploy|build-only COMMIT
#
# Runs on prod, from the release directory that scripts/deploy-lens-editor.sh
# copied there; use that script rather than calling this one. It compiles nothing.
# After a successful deploy it deletes all but the two newest old versions.
set -euo pipefail

mode="$1"
commit="$2"
release="$(cd "$(dirname "$0")" && pwd)"
REPO="${LENS_RELAY_DIR:-/root/lens-relay}"
BUILDER=lens-editor-runtime
BUILDER_MB=1000
MIN_DISK_MB=4000
MIN_MEMORY_MB=1000
HEALTH_TRIES="${HEALTH_TRIES:-30}"

die() { echo "install-lens-editor: $*" >&2; exit 1; }
say() { echo "install-lens-editor: $*"; }

disk_mb() { df -Pm / | awk 'NR==2 {print $4}'; }
memory_mb() { free -m | awk '/^Mem:/ {print $7}'; }
need_memory() {
  [ "$(memory_mb)" -ge "$1" ] || die "only $(memory_mb) MB of memory available, need $1. Nothing was changed."
}
relay_start() { docker container inspect relay-server --format '{{.State.StartedAt}}'; }
relay_restarted() {
  [ "$(relay_start)" != "$relay_before" ] || return 1
  echo "install-lens-editor: relay-server restarted during the deploy. See: journalctl -k | grep -i oom" >&2
}
compose_up() {
  docker compose -f "$REPO/docker-compose.prod.yaml" up -d --no-deps --force-recreate lens-editor
}
# Rollback tags older than the two newest old versions. A deploy that was rolled
# back leaves a second tag on the same image, so this counts images, not tags.
old_rollbacks() {
  docker images lens-editor --no-trunc --format '{{.Tag}} {{.ID}}' | sort -r \
    | awk '/^rollback-[0-9]+T[0-9]+Z / { if (!($2 in seen)) { seen[$2]; n++ } if (n > 2) print $1 }'
}
# The editor serves exactly the page given.
healthy() {
  local i
  for ((i = 0; i < HEALTH_TRIES; i++)); do
    ! docker exec lens-editor wget -q -T 5 -O - http://127.0.0.1:3000/ 2>/dev/null | cmp -s - "$1" || return 0
    sleep 2
  done
  return 1
}

[ "$(disk_mb)" -ge "$MIN_DISK_MB" ] || die "only $(disk_mb) MB of disk free, need $MIN_DISK_MB. Nothing was changed."
need_memory "$MIN_MEMORY_MB"
relay_before="$(relay_start)"

if [ "$mode" = deploy ]; then
  git -C "$REPO" fetch --quiet origin main
  [ "$(git -C "$REPO" rev-parse origin/main)" = "$commit" ] \
    || die "origin/main has moved on from ${commit:0:12}. Nothing was changed; run the deploy again."
fi

runtime="lens-editor-runtime:$(sha256sum "$release/Dockerfile.runtime" | cut -c1-12)"
if ! docker image inspect "$runtime" >/dev/null 2>&1; then
  # A builder of its own, so that the kernel stops the build, not the relay.
  need_memory $((BUILDER_MB + MIN_MEMORY_MB))
  say "building $runtime (only when Dockerfile.runtime has changed)"
  docker buildx rm "$BUILDER" >/dev/null 2>&1 || true
  docker buildx create --name "$BUILDER" --driver docker-container \
    --driver-opt "memory=${BUILDER_MB}m" --driver-opt "memory-swap=${BUILDER_MB}m" \
    --driver-opt cpu-period=100000 --driver-opt cpu-quota=100000 >/dev/null
  built=0
  docker buildx build --progress plain --builder "$BUILDER" --load -t "$runtime" - <"$release/Dockerfile.runtime" || built=$?
  docker buildx rm "$BUILDER" >/dev/null
  [ "$built" = 0 ] || die "could not build $runtime. The live editor was not touched."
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

git -C "$REPO" merge --quiet --ff-only "$commit"

# The editor may be down, or its container gone, when a fix is deployed.
rollback="lens-editor:rollback-$(date -u +%Y%m%dT%H%M%SZ)"
# Separate assignments: for a missing container, docker prints an empty line and fails.
old="$(docker container inspect lens-editor --format '{{.Image}}' 2>/dev/null)" \
  || old="$(docker image inspect lens-editor:custom --format '{{.Id}}' 2>/dev/null)" \
  || old=
old_page="$(mktemp)"
trap 'rm -f "$old_page"' EXIT
if [ -n "$old" ]; then
  docker tag "$old" "$rollback"
  docker run --rm --network none "$rollback" cat /app/dist/index.html >"$old_page"
fi

docker tag lens-editor:candidate lens-editor:custom
if ! { compose_up && healthy "$release/dist/index.html"; }; then
  docker logs --tail 40 lens-editor >&2 || true
  relay_restarted || true
  [ -n "$old" ] || die "the new editor did not answer, and there is no old image to go back to. The editor is down."
  docker tag "$rollback" lens-editor:custom
  { compose_up && healthy "$old_page"; } \
    || die "the new editor did not answer, AND NEITHER DOES THE OLD ONE ($rollback). The editor is down."
  die "the new editor did not answer. The old one ($rollback) is back."
fi

! relay_restarted || die "the new editor is live."
docker exec lens-editor wget -q -T 10 -O /dev/null http://relay-server:8080/ready \
  || die "the new editor is live, but the relay does not answer it at /ready. Check the relay; the editor was not rolled back."
[ -n "$old" ] || { say "live. There was no old image to keep."; exit 0; }
say "live. To go back: docker tag $rollback lens-editor:custom && docker compose -f $REPO/docker-compose.prod.yaml up -d --no-deps --force-recreate lens-editor"
for tag in $(old_rollbacks); do
  docker rmi "lens-editor:$tag" >/dev/null || say "could not delete lens-editor:$tag; the deploy itself is fine"
done
say "$(disk_mb) MB of disk free. Editor images kept:"
docker images lens-editor --format '  {{.Tag}}  {{.CreatedSince}}'
