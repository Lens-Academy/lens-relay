#!/usr/bin/env bash
# Deploy lens-editor: build it on this machine, copy the result to prod, swap it in.
#
#   scripts/deploy-lens-editor.sh                      deploy the tip of origin/main
#   scripts/deploy-lens-editor.sh --build-only [REF]   build REF's image on prod as
#                                                      lens-editor:candidate; the live
#                                                      editor is not touched
#
# Prod runs the relay in the same small memory, so nothing is compiled or
# installed there: scripts/prod/install-lens-editor.sh only copies files into an
# image. It keeps the previous image as a rollback and puts it back if the new
# editor does not answer.
#
# Needs node, npm, git, rsync and ssh access (RELAY_PROD_HOST, default relay-prod).
set -euo pipefail

cd "$(dirname "$0")/.."

HOST="${RELAY_PROD_HOST:-relay-prod}"
RELEASE_DIR=/root/lens-editor-release
LOCK=/root/lens-editor-deploy.lock
LOG=/root/lens-editor-deploy.log
URL="${EDITOR_URL:-https://editor.lensacademy.org}"

die() { echo "deploy-lens-editor: $*" >&2; exit 1; }
say() { echo "deploy-lens-editor: $*"; }

mode=deploy
ref=origin/main
case "${1:-}" in
  '') ;;
  --build-only) mode=build-only; ref="${2:-origin/main}" ;;
  *) die "unknown argument '$1' (see the top of this script)" ;;
esac

git fetch --quiet origin main
commit="$(git rev-parse --verify --quiet "$ref^{commit}")" || die "no commit '$ref'"

work="$(mktemp -d)"
locked=
cleanup() {
  rm -rf "$work"
  [ -z "$locked" ] || ssh "$HOST" "rm -rf $LOCK" || echo "deploy-lens-editor: could not remove $LOCK on $HOST" >&2
}
trap cleanup EXIT

# From the commit, not the working tree, and without this shell's variables:
# Vite writes any VITE_* it finds, and .env files, into the public bundle.
say "building ${commit:0:12} ($ref)"
mkdir "$work/src" "$work/release"
git archive "$commit" lens-editor scripts/prod/install-lens-editor.sh | tar -x -C "$work/src"
src="$work/src/lens-editor"
release="$work/release"
clean() { env -i PATH="$PATH" HOME="$HOME" "$@"; }

cp "$src/package.json" "$src/package-lock.json" "$release/"
# The image is Alpine (musl) on x86_64, whatever this machine is. No package needs
# its install script there: the native parts come as prebuilt packages.
(cd "$release" && clean npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
  --os=linux --cpu=x64 --libc=musl) >"$work/deps.log" 2>&1 &
deps=$!
(cd "$src" && clean npm ci --no-audit --no-fund && clean npx vite build) >"$work/build.log" 2>&1 \
  || { tail -40 "$work/build.log" >&2; die "the build failed"; }
wait "$deps" || { tail -40 "$work/deps.log" >&2; die "installing the dependencies failed"; }

cp -R "$src/dist" "$src/server" "$src/shared" "$src/Dockerfile.runtime" "$src/Dockerfile.release" "$release/"
cp "$work/src/scripts/prod/install-lens-editor.sh" "$release/"

ssh "$HOST" "mkdir $LOCK" \
  || die "could not take the deploy lock. Another deploy is running, or one was cut off: check, then remove $LOCK on $HOST."
locked=1

say "copying to $HOST"
rsync -rlptz --delete "$release/" "$HOST:$RELEASE_DIR/"
# Detached, so that a dropped connection or Ctrl-C here cannot stop it halfway
# through the swap. From here on it is prod that frees the lock, when it is done.
locked=
pid="$(ssh "$HOST" "rm -f $LOG.status
  setsid nohup sh -c 'bash $RELEASE_DIR/install-lens-editor.sh $mode $commit; echo \$? >$LOG.status; rm -rf $LOCK' >$LOG 2>&1 </dev/null &
  echo \$!")" || die "lost the connection while starting the install. See $LOG on $HOST; $LOCK is there until it is done."
status="$(ssh "$HOST" "tail -n +1 -f --pid=$pid $LOG >&2; cat $LOG.status")" \
  || die "lost the connection. The install goes on without it: see $LOG on $HOST."
[ "$status" = 0 ] || die "the install failed (above, and in $LOG on $HOST)"

if [ "$mode" = deploy ]; then
  # The page names its hashed bundle, so this tells the new version from the old one.
  curl -fsS -m 20 "$URL/" | cmp -s - "$release/dist/index.html" \
    || die "${commit:0:12} runs on $HOST, but $URL does not serve its page. Check the tunnel."
  say "${commit:0:12} is live at $URL"
fi
