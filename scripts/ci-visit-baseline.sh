#!/usr/bin/env bash
# Independent Linux guest checks.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
[[ $(uname -s) == Linux && $(uname -m) == x86_64 ]]
[[ -n ${CI_SOURCE_SHA:-} && $(git rev-parse HEAD) == "$CI_SOURCE_SHA" ]]
source_status=$(git status --porcelain)
[[ -z $source_status ]]
missing() {
  printf 'Autarch CI prerequisite: %s\n' "$*" >&2
  exit 1
}
[[ $(id -u) -ne 0 ]] || missing "run the recipe as the unprivileged guest runner"
# The Ubuntu guest image owner supplies the distro bwrap and its userns policy.
# A private extraction cannot supply the Ubuntu AppArmor executable profile.
bwrap_version=0.9.0-1ubuntu0.3
[[ $(command -v bwrap) == /usr/bin/bwrap && ! -u /usr/bin/bwrap &&
   $(dpkg-query -W -f='${Version}' bubblewrap 2>/dev/null) == "$bwrap_version" ]] ||
  missing "guest image owner must provide non-setuid /usr/bin/bwrap (Ubuntu bubblewrap $bwrap_version)"
bwrap --dev-bind / / --unshare-net --die-with-parent true ||
  missing "guest image owner must provide working unprivileged bwrap user and network namespaces"
# Legacy installer and restore fixtures exercise scripts with a fixed /usr/bin:/bin PATH.
PATH=/usr/bin:/bin sqlite3 -json :memory: 'select 1 as ready;' >/dev/null ||
  missing "guest image owner must provide sqlite3 with -json on /usr/bin:/bin for the legacy install and restore fixtures"
PATH=/usr/bin:/bin jq --version ||
  missing "guest image owner must provide jq on /usr/bin:/bin for the legacy install and restore fixtures"
PATH=/usr/bin:/bin command -v fuser >/dev/null ||
  missing "guest image owner must provide fuser (psmisc) on /usr/bin:/bin for the database-holder fixtures"

visit_tools=$(mktemp -d)
trap 'rm -rf "$visit_tools" "${visit_home:-}"' EXIT
flock --no-fork --nonblock "$visit_tools/flock-probe" true ||
  missing "guest image owner must provide util-linux flock with --no-fork for the lock-holder fixtures"
# The root launcher fixtures require non-writable-by-others ancestors, so
# their private home must be under the runner's home rather than /tmp.
visit_home=$(mktemp -d "$HOME/.autarch-ci.XXXXXX")
export HOME="$visit_home"
unset XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME XDG_CACHE_HOME HOME_BB_DATA
fetch() {
  curl --fail --location --retry 3 --silent --show-error "$1" -o "$2"
  printf '%s  %s\n' "$3" "$2" | sha256sum --check -
}
fetch https://go.dev/dl/go1.26.4.linux-amd64.tar.gz "$visit_tools/go.tgz" 1153d3d50e0ac764b447adfe05c2bcf08e889d42a02e0fe0259bd47f6733ad7f
tar -xzf "$visit_tools/go.tgz" -C "$visit_tools"
# Extract exact Ubuntu 24.04 packages privately; the guest image is unchanged.
# Fetched from an immutable snapshot: archive.ubuntu.com drops superseded versions (libevent 9ubuntu2.1 went 404).
ubuntu_snapshot=https://snapshot.ubuntu.com/ubuntu/20261001T000000Z/pool/main
fetch "$ubuntu_snapshot/t/tmux/tmux_3.4-1ubuntu0.1_amd64.deb" "$visit_tools/tmux.deb" 2913e17aa61879d1f905aab6f374f153f1ece63aefba1b996e387325d1d5338d
fetch "$ubuntu_snapshot/libe/libevent/libevent-core-2.1-7t64_2.1.12-stable-9ubuntu2.2_amd64.deb" "$visit_tools/event.deb" 2a5264b572f5fe50fc9d63e115d308c79b9fb746d13cc55b5ea1f0f01a78daa7
fetch "$ubuntu_snapshot/libu/libutempter/libutempter0_1.2.1-3build1_amd64.deb" "$visit_tools/utempter.deb" 46c0dfbfeca19ba0773398d654b7e7225b178f26b414f0e2f8250519551bfb32
fetch "$ubuntu_snapshot/f/fakeroot/fakeroot_1.33-1_amd64.deb" "$visit_tools/fakeroot.deb" d58b7fc73f0b7ae8b9441b0aa41e44ead0d7e4deedf5aaf5696db182eac71031
fetch "$ubuntu_snapshot/f/fakeroot/libfakeroot_1.33-1_amd64.deb" "$visit_tools/libfakeroot.deb" a78087f50586595375f850b4445261f7a47a83005b05ce521331929fab49df4b
fetch "${ubuntu_snapshot%/main}/universe/s/shellcheck/shellcheck_0.9.0-1_amd64.deb" "$visit_tools/shellcheck.deb" eadf78f4dfcb1a271f47a9be5e38d124dffe9d4fea74956fab34e8c3e322a854
fetch https://nodejs.org/dist/v22.22.2/node-v22.22.2-linux-x64.tar.xz "$visit_tools/node.txz" 88fd1ce767091fd8d4a99fdb2356e98c819f93f3b1f8663853a2dee9b438068a
fetch https://registry.npmjs.org/bb-app/-/bb-app-0.49.0.tgz "$visit_tools/bb.tgz" 7298f3cedf0efdea13d0d1b8bff38f2ff88f6dcf59c759b5618ac9346a2f537e
tar -xJf "$visit_tools/node.txz" -C "$visit_tools"
for package in tmux event utempter fakeroot libfakeroot shellcheck; do dpkg-deb -x "$visit_tools/$package.deb" "$visit_tools/root"; done
# bb's bundled CLI handles --help without a daemon or an npm dependency install.
tar -xzf "$visit_tools/bb.tgz" -C "$visit_tools"
export AUTARCH_REAL_BB="$visit_tools/package/dist/bb.js"
unset HOME_BB_BIN
cat >"$visit_tools/root/usr/bin/fakeroot" <<'EOF'
#!/bin/sh
bin=$(dirname "$0")
exec "$bin/fakeroot-sysv" -f "$bin/faked-sysv" -l "$bin/../lib/x86_64-linux-gnu/libfakeroot/libfakeroot-sysv.so" "$@"
EOF
chmod +x "$visit_tools/root/usr/bin/fakeroot"
export PATH="$visit_tools/node-v22.22.2-linux-x64/bin:$visit_tools/go/bin:$visit_tools/root/usr/bin:/usr/bin:/bin"
export LD_LIBRARY_PATH="$visit_tools/root/usr/lib/x86_64-linux-gnu${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export GOWORK=off GOTOOLCHAIN=local GOENV=off GOFLAGS=-modcacherw CGO_ENABLED=1 GOMAXPROCS=4
export GOCACHE="$visit_tools/go-cache" GOPATH="$visit_tools/gopath" TMUX_TMPDIR="$visit_tools"
export MAKEFLAGS=-j4 npm_config_jobs=4 OXLINT_THREADS=4
unset TMUX TMUX_PANE
fakeroot_probe=$(mktemp "$visit_home/fakeroot.XXXXXX")
if ! fakeroot sh -es -- "$fakeroot_probe" <<'EOF'
test "$(id -u)" = 0
chown 0:0 "$1"
test "$(stat -c %u:%g "$1")" = 0:0
EOF
then
  missing "pinned fakeroot must simulate UID 0 and chown under the unprivileged runner for the root-launcher fixtures"
fi
shellcheck --version || missing "pinned ShellCheck must start"
"$AUTARCH_REAL_BB" plugin list --help >/dev/null || missing "pinned bb CLI must support offline --help"
for command in gcc make python3; do
  command -v "$command" >/dev/null || missing "guest image owner must provide $command for native builds"
done
[[ -w /var/tmp ]] || missing "guest runner needs a writable /var/tmp for the Go namespace fixture"
go version
go env CGO_ENABLED CC
tmux -V
tmux -f /dev/null -S "$visit_tools/tmux.sock" new-session -d 'sleep 60' ||
  missing "the guest runner must be able to start an isolated tmux server"
tmux -S "$visit_tools/tmux.sock" kill-server

# Keep running independent checks after a baseline failure and retain their output
# in the guest transcript. pipefail preserves a failure on either side of tee.
failed=0
check() {
  local name=$1
  shift
  printf '\n=== %s ===\n' "$name"
  if "$@" 2>&1 | tee "$visit_tools/$name.log"; then
    printf 'PASS %s\n' "$name"
  else
    printf 'FAIL %s (exit %s)\n' "$name" "$?" >&2
    failed=1
  fi
}
home_tests() {
  local test_status=0
  ./node_modules/.bin/vitest run --maxWorkers=4 --minWorkers=1 --maxConcurrency=4 \
    --allowOnly=false --testTimeout=60000 --reporter=default --reporter=json --outputFile.json="$visit_tools/home-tests.json" || test_status=$?

  # A green Vitest exit can include skipped cases. Require a passing result
  # for every normal tracked test file and every case in those files.
  git ls-files -z -- ':(glob)__tests__/**/*.test.ts' ':(glob)__tests__/**/*.test.tsx' ':(exclude,glob)__tests__/e2e/**' |
    jq -Rs 'split("\u0000") | map(select(length > 0)) | sort' >"$visit_tools/home-expected.json" || return 1
  if ! jq -e --slurpfile expected "$visit_tools/home-expected.json" --arg root "$PWD/" '
    .success and (.numTotalTests > 0) and (.numPassedTests == .numTotalTests)
    and (([.testResults[].name | ltrimstr($root)] | sort) == $expected[0])
  ' "$visit_tools/home-tests.json" >/dev/null; then
    echo "Home tests failed, skipped cases, or did not report every normal tracked test file" >&2
    if [[ -s "$visit_tools/home-tests.json" ]]; then
      jq -r --slurpfile expected "$visit_tools/home-expected.json" --arg root "$PWD/" '
        ($expected[0] - [.testResults[].name | ltrimstr($root)] | .[] | "missing test file: " + .),
        (.testResults[].assertionResults[] | select(.status != "passed" and .status != "failed") | "\(.status): \(.fullName)")
      ' "$visit_tools/home-tests.json" >&2
    fi
    return 1
  fi
  return "$test_status"
}
check go-build go build -mod=readonly -p 4 ./...
check go-vet go vet -mod=readonly -p 4 ./...
check go-race go test -mod=readonly -p 4 -parallel 4 -race ./...
# Home plugin: no merge-conflict markers in tracked source, then typecheck, lint (oxlint plus the escape ratchet) and unit tests.
# git grep exits 0 on a match, 1 on none; only 1 is clean, any other status (an error) fails.
marker_rc=0
git grep -nE '^(<<<<<<< |>>>>>>> |=======$)' -- integrations/bb-plugin-autarch ':!*/node_modules/*' ':!*.md' || marker_rc=$?
if [[ $marker_rc -ne 1 ]]; then
  echo "conflict markers in the Home plugin, or the scan failed (git grep exit $marker_rc)" >&2
  failed=1
fi
node --version
# npm reads no user or global config and keeps its cache under visit_tools; dev dependencies are installed explicitly.
# The tests run from the installed binary with the guest's environment, which some of them assert on.
mkdir -p "$visit_tools/npm"
npm_cfg=(npm_config_cache="$visit_tools/npm/cache" npm_config_userconfig="$visit_tools/npm/user.npmrc" npm_config_globalconfig="$visit_tools/npm/global.npmrc" npm_config_include=dev npm_config_update_notifier=false)
pushd integrations/bb-plugin-autarch >/dev/null
if env "${npm_cfg[@]}" npm ci --no-audit --no-fund 2>&1 | tee "$visit_tools/home-install.log"; then
  check home-typecheck env "${npm_cfg[@]}" npm run typecheck
  check home-lint env -u LINT_RATCHET_ROOT -u LINT_RATCHET_NO_OXLINT "${npm_cfg[@]}" npm run lint
  check home-tests home_tests
else
  echo "FAIL Home lockfile install; typecheck, lint and tests require it" >&2
  failed=1
fi
popd >/dev/null
check tracked-diff git diff --exit-code
git status --porcelain | tee "$visit_tools/status.log"
[[ ! -s "$visit_tools/status.log" ]] || failed=1
sha256sum go.mod go.sum integrations/bb-plugin-autarch/package-lock.json "$visit_tools/"*.log
if [[ $failed -ne 0 ]]; then
  printf 'FAIL Autarch guest checks source=%s\n' "$CI_SOURCE_SHA" >&2
  exit 1
fi
printf 'PASS Autarch read-only Go build, vet and race suite and Home typecheck, lint and tests source=%s\n' "$CI_SOURCE_SHA"
