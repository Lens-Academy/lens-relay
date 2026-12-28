#!/usr/bin/env bash
# Tests install-lens-editor.sh against stubs for docker, git, df, free and sleep.
# Run: scripts/prod/install-lens-editor.test.sh
set -euo pipefail

SCRIPT="$(cd "$(dirname "$0")" && pwd)/install-lens-editor.sh"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"

# The stub keeps each tag in a file and serves the page of whatever `custom` was
# when the container was last recreated.
cat > "$T/bin/docker" <<'EOF'
#!/usr/bin/env bash
d="$STUB"
echo "$*" >> "$d/calls"
case "$*" in
  "container inspect relay-server"*) cat "$d/relay_start" ;;
  # Like the real one, inspect prints an empty line for something missing.
  "container inspect lens-editor"*) [ ! -f "$d/no_container" ] || { echo; exit 1; }; cat "$d/running" ;;
  "image inspect lens-editor:custom"*) [ -f "$d/tag-custom" ] || { echo; exit 1; }; cat "$d/tag-custom" ;;
  "image inspect"*) [ -f "$d/has_runtime" ] ;;
  "buildx build"*) cat >/dev/null; [ ! -f "$d/runtime_fails" ] ;;
  "run "*" cat "*) echo "page of $(cat "$d/tag-rollback")" ;;
  "build "*) echo new > "$d/tag-candidate" ;;
  "run "*) [ ! -f "$d/check_fails" ] ;;
  "tag "*)
    [[ "$2" != *$'\n'* ]] || exit 1
    from="${2#lens-editor:}"; to="${3#lens-editor:}"
    case "$to" in rollback-*) to=rollback ;; esac
    case "$from" in rollback-*) from=rollback ;; esac
    if [ -f "$d/tag-$from" ]; then cp "$d/tag-$from" "$d/tag-$to"; else echo "$from" > "$d/tag-$to"; fi ;;
  "images lens-editor --no-trunc"*) cat "$d/images" ;;
  "rmi "*) [ ! -f "$d/rmi_fails" ] ;;
  "compose "*) rm -f "$d/no_container"; cp "$d/tag-custom" "$d/running"; [ ! -f "$d/relay_dies" ] || echo later > "$d/relay_start" ;;
  "exec lens-editor wget"*127.0.0.1*)
    ! grep -qx "$(cat "$d/running")" "$d/broken" || exit 1
    echo "page of $(cat "$d/running")" ;;
  "exec lens-editor wget"*/ready) [ ! -f "$d/relay_silent" ] ;;
esac
EOF
printf '#!/usr/bin/env bash\necho x\necho "/ 1 1 $(cat "$STUB/disk")"\n' > "$T/bin/df"
printf '#!/usr/bin/env bash\necho "Mem: 1 1 1 1 1 $(cat "$STUB/memory")"\n' > "$T/bin/free"
printf '#!/usr/bin/env bash\necho "git $*" >> "$STUB/calls"\ncase "$*" in *rev-parse*) cat "$STUB/main" ;; esac\n' > "$T/bin/git"
printf '#!/usr/bin/env bash\n' > "$T/bin/sleep"
chmod +x "$T/bin/"*

failures=0
setup() {
  export STUB="$T/stub"
  rm -rf "$STUB" "$T/release"
  mkdir -p "$STUB" "$T/release/dist"
  cp "$SCRIPT" "$T/release/"
  echo "FROM x" > "$T/release/Dockerfile.runtime"
  echo "page of new" > "$T/release/dist/index.html"
  echo old > "$STUB/running"; echo old > "$STUB/tag-custom"
  echo start > "$STUB/relay_start"; echo abc123 > "$STUB/main"
  echo 9000 > "$STUB/disk"; echo 3000 > "$STUB/memory"
  touch "$STUB/has_runtime" "$STUB/calls" "$STUB/broken" "$STUB/images"
}
# check <name> <expected exit code> <image that must be running> [text in the output] [mode]
check() {
  local rc=0 out
  out="$(PATH="$T/bin:$PATH" HEALTH_TRIES=2 bash "$T/release/install-lens-editor.sh" "${5:-deploy}" abc123 2>&1)" || rc=$?
  if [ "$rc" = "$2" ] && [ "$(cat "$STUB/running")" = "$3" ] && [[ "$out" == *"${4:-}"* ]]; then
    echo "ok   $1"
  else
    echo "FAIL $1: exit $rc, running $(cat "$STUB/running")"; echo "$out"; failures=$((failures + 1))
  fi
}
never() { # never <name> <pattern no call may match>
  if grep -qE "$2" "$STUB/calls"; then echo "FAIL $1"; failures=$((failures + 1)); else echo "ok   $1"; fi
}

setup; check "deploys the new image" 0 new "live. To go back"
[ "$(cat "$STUB/tag-rollback")" = old ] && echo "ok   keeps the old image as a rollback" || { echo "FAIL no rollback"; failures=$((failures + 1)); }
never "recreates only the editor" "^compose .* up -d( [^ ]+)* relay-server|^compose .* up -d *$"
never "deletes nothing when there is nothing old, and does not rebuild the runtime" "rmi|prune|image rm|^buildx build"
versions() { printf '%s\n' "custom new" "candidate new" "pre-something e" "rollback-before-x f" "rollback-20260101T000000Z a" "rollback-20260104T000000Z c" "rollback-20260102T000000Z b" "rollback-20260103T000000Z c" > "$STUB/images"; }
setup; versions; check "deletes old versions after a deploy" 0 new "live. To go back"
[ "$(grep "^rmi" "$STUB/calls")" = "rmi lens-editor:rollback-20260101T000000Z" ] \
  && echo "ok   all but the two newest, counting images and leaving other tags" || { echo "FAIL deleted: $(grep "^rmi" "$STUB/calls")"; failures=$((failures + 1)); }
setup; versions; touch "$STUB/rmi_fails"; check "a failed deletion does not fail the deploy" 0 new "the deploy itself is fine"
setup; versions; echo new > "$STUB/broken"; check "a deploy that is rolled back" 1 old "is back"
never "deletes nothing" "^rmi"
setup; versions; check "build-only" 0 old "not touched" build-only
never "deletes nothing either" "^rmi"
setup; echo new > "$STUB/broken"; check "puts the old image back when the new one does not answer" 1 old "is back"
setup; printf 'new\nold\n' > "$STUB/broken"; check "says so when neither answers" 1 old "The editor is down"
setup; check "build-only leaves the live editor alone" 0 old "not touched" build-only
never "build-only does not move prod's checkout" "^git "
setup; touch "$STUB/check_fails"; check "an image that fails its check is not deployed" 1 old "not touched"
setup; echo 3999 > "$STUB/disk"; check "stops on low disk" 1 old "Nothing was changed"
setup; echo 999 > "$STUB/memory"; check "stops on low memory" 1 old "Nothing was changed"
setup; echo def456 > "$STUB/main"; check "refuses a commit that main has moved on from" 1 old "moved on"
setup; touch "$STUB/no_container"; echo gone > "$STUB/running"; check "deploys when the container is gone" 0 new "live. To go back"
setup; touch "$STUB/no_container"; echo gone > "$STUB/running"; rm "$STUB/tag-custom"; check "deploys when there is no old image either" 0 new "no old image to keep"
setup; echo old > "$STUB/broken"; check "deploys when the old editor is down" 0 new "live. To go back"
setup; rm "$STUB/has_runtime"; check "builds a changed runtime" 0 new
grep -q "^buildx create .*memory=1000m .*memory-swap=1000m" "$STUB/calls" && [ "$(grep -c "^buildx rm" "$STUB/calls")" = 2 ] \
  && echo "ok   in a limited builder that it removes" || { echo "FAIL runtime builder"; failures=$((failures + 1)); }
setup; rm "$STUB/has_runtime"; echo 1999 > "$STUB/memory"; check "a runtime build needs room for its builder" 1 old "need 2000"
setup; rm "$STUB/has_runtime"; touch "$STUB/runtime_fails"; check "a failed runtime build changes nothing" 1 old "not touched"
setup; touch "$STUB/relay_silent"; check "a silent relay does not roll back a good editor" 1 new "Check the relay"
setup; touch "$STUB/relay_dies"; check "reports a relay restart" 1 new "relay-server restarted"
setup; touch "$STUB/relay_dies"; echo new > "$STUB/broken"; check "reports a relay restart on the way back too" 1 old "relay-server restarted"

[ "$failures" = 0 ] && echo "all passed" || { echo "$failures failed"; exit 1; }
