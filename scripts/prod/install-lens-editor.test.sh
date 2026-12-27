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
  "inspect relay-server"*) cat "$d/relay_start" ;;
  "inspect lens-editor"*) cat "$d/running" ;;
  "image inspect"*) [ -f "$d/has_runtime" ] ;;
  "buildx inspect"*) [ ! -f "$d/no_builder" ] ;;
  "buildx build"*) cat >/dev/null ;;
  "build "*) echo new > "$d/tag-candidate" ;;
  "run "*) [ ! -f "$d/check_fails" ] ;;
  "tag "*)
    from="${2#lens-editor:}"; to="${3#lens-editor:}"
    case "$to" in rollback-*) to=rollback ;; esac
    case "$from" in rollback-*) from=rollback ;; esac
    if [ -f "$d/tag-$from" ]; then cp "$d/tag-$from" "$d/tag-$to"; else echo "$from" > "$d/tag-$to"; fi ;;
  "compose "*) cp "$d/tag-custom" "$d/running"; [ ! -f "$d/relay_dies" ] || echo later > "$d/relay_start" ;;
  "exec lens-editor cat"*) echo "page of $(cat "$d/running")" ;;
  "exec lens-editor wget"*127.0.0.1*)
    ! grep -qx "$(cat "$d/running")" "$d/broken" || exit 1
    echo "page of $(cat "$d/running")" ;;
esac
EOF
printf '#!/usr/bin/env bash\necho x\necho "/ 1 1 $(cat "$STUB/disk")"\n' > "$T/bin/df"
printf '#!/usr/bin/env bash\necho "Mem: 1 1 1 1 1 $(cat "$STUB/memory")"\n' > "$T/bin/free"
printf '#!/usr/bin/env bash\necho "git $*" >> "$STUB/calls"\n' > "$T/bin/git"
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
  echo start > "$STUB/relay_start"
  echo 9000 > "$STUB/disk"; echo 3000 > "$STUB/memory"
  touch "$STUB/has_runtime" "$STUB/calls" "$STUB/broken"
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
never "deletes nothing and does not rebuild the runtime" "rmi|prune|image rm|^buildx build"
setup; echo new > "$STUB/broken"; check "puts the old image back when the new one does not answer" 1 old "is back"
setup; printf 'new\nold\n' > "$STUB/broken"; check "says so when neither answers" 1 old "The editor is down"
setup; check "build-only leaves the live editor alone" 0 old "not touched" build-only
never "build-only does not move prod's checkout" "^git "
setup; touch "$STUB/check_fails"; check "an image that fails its check is not deployed" 1 old "not touched"
setup; echo 3999 > "$STUB/disk"; check "stops on low disk" 1 old "Nothing was changed"
setup; echo 999 > "$STUB/memory"; check "stops on low memory" 1 old "Nothing was changed"
setup; rm "$STUB/has_runtime"; touch "$STUB/no_builder"; check "never builds the runtime without the limited builder" 1 old "memory-limited"
setup; touch "$STUB/relay_dies"; check "reports a relay restart" 1 new "relay-server restarted"

[ "$failures" = 0 ] && echo "all passed" || { echo "$failures failed"; exit 1; }
