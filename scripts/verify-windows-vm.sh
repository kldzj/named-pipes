#!/usr/bin/env bash
# Runs the compiled test suite on a Windows virtual machine (libvirt), once per Node.js version installed there
# (developer helper, not published).
#
# Usage: scripts/verify-windows-vm.sh [TEST_GLOB ...]
#   TEST_GLOB defaults to "build/test/**/*.test.js" (paths relative to the repository root).
#
# Builds the tests on the host (`pnpm pretest`), starts the VM if it is shut off, waits for SSH, replaces the guest's
# copy of build/ and package.json in NP_VM_WORKDIR, and runs `node --test` there with each Node.js version. A VM this
# script started is shut down again when it exits, whatever happened (never forced off); a VM that was already running
# is left running. Snapshots are never touched. The guest needs an OpenSSH server whose default shell is cmd.exe; it
# needs no network access beyond SSH from this host. Node.js and ffmpeg are not installed in the guest: unpack the
# official zip archives into NP_VM_DIR (Windows 10 has `tar -xf`).
#
# Environment (required):
#   NP_VM_NAME            libvirt domain name of the VM
#   NP_VM_SSH             SSH destination, user@host
#   NP_VM_NODE_DIRS       space-separated directory names in NP_VM_DIR, each holding a node.exe,
#                         for example "node-v22.23.5-win-x64 node-v24.23.0-win-x64"
# Environment (optional):
#   NP_VM_SSH_KEY         identity file; when set, only this key is offered (no agent)
#   NP_VM_KNOWN_HOSTS     known_hosts file for the VM (default: ssh's own); an unknown host key fails the connection
#   NP_VM_LIBVIRT_URI     libvirt connection URI (default: qemu:///system)
#   NP_VM_DIR             guest directory holding the Node.js directories (default: C:\np-test)
#   NP_VM_WORKDIR         guest directory the build is copied to, replaced on every run (default: NP_VM_DIR\named-pipes)
#   NP_VM_FFMPEG          guest path of ffmpeg.exe, passed to the tests as FFMPEG; unset, the ffmpeg tests skip
#   NP_VM_BOOT_TIMEOUT    seconds to wait for SSH after starting the VM (default: 300)
#   NP_VM_TEST_TIMEOUT    seconds one test run may take (default: 1800)
#   NP_TEST_CONCURRENCY   node --test concurrency (default: 4)
#   NP_LOG_DIR            if set, each run's full output is kept in NP_LOG_DIR/windows-<node dir>.log
#
# Exit status: 0 if every run passed, 1 if one failed, 2 for a setup problem. A summary is printed at the end.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

die() {
  echo "verify-windows-vm: $*" >&2
  exit 2
}

vm=${NP_VM_NAME:-}
dest=${NP_VM_SSH:-}
node_dirs=${NP_VM_NODE_DIRS:-}
[ -n "$vm" ] || die "set NP_VM_NAME to the VM's libvirt domain name"
[ -n "$dest" ] || die "set NP_VM_SSH to the VM's SSH destination (user@host)"
[ -n "$node_dirs" ] || die "set NP_VM_NODE_DIRS to the Node.js directory names in NP_VM_DIR (space-separated)"
uri=${NP_VM_LIBVIRT_URI:-qemu:///system}
guest_dir=${NP_VM_DIR:-'C:\np-test'}
workdir=${NP_VM_WORKDIR:-"$guest_dir\\named-pipes"}
ffmpeg=${NP_VM_FFMPEG:-}
boot_timeout=${NP_VM_BOOT_TIMEOUT:-300}
test_timeout=${NP_VM_TEST_TIMEOUT:-1800}
concurrency=${NP_TEST_CONCURRENCY:-4}
log_dir=${NP_LOG_DIR:-}

# cmd.exe quoting is not shell quoting: refuse what it would misread instead of escaping it.
for value in "$guest_dir" "$workdir" "$ffmpeg" "$node_dirs"; do
  case $value in *[\"%\&\|\<\>^]*) die "guest paths must not contain any of: \" % & | < > ^ ($value)" ;; esac
done
if [ "$#" -gt 0 ]; then globs=("$@"); else globs=('build/test/**/*.test.js'); fi
for glob in "${globs[@]}"; do
  case $glob in *[\"%\&\|\<\>^]*) die "test globs must not contain any of: \" % & | < > ^ ($glob)" ;; esac
done

for tool in virsh ssh scp pnpm; do command -v "$tool" >/dev/null || die "$tool is not installed"; done
if [ -n "$log_dir" ]; then mkdir -p "$log_dir" || die "cannot create $log_dir"; fi

# A busy Windows guest can take well over 10 s to answer a new connection (sshd starts a process for each one).
ssh_opts=(-o BatchMode=yes -o ConnectTimeout=30 -o ServerAliveInterval=30)
if [ -n "${NP_VM_SSH_KEY:-}" ]; then ssh_opts+=(-i "$NP_VM_SSH_KEY" -o IdentitiesOnly=yes -o IdentityAgent=none); fi
if [ -n "${NP_VM_KNOWN_HOSTS:-}" ]; then ssh_opts+=(-o UserKnownHostsFile="$NP_VM_KNOWN_HOSTS"); fi

retry() { # retry STATUS CMD...: runs CMD; if it fails with STATUS (any if "any"), tries twice more
  local want=$1 try status
  shift
  for try in 1 2 3; do
    status=0
    "$@" || status=$?
    if [ "$status" -eq 0 ] || { [ "$want" != any ] && [ "$status" -ne "$want" ]; } || [ "$try" -eq 3 ]; then
      return "$status"
    fi
    echo "verify-windows-vm: $1 failed (exit $status); retrying" >&2
    sleep 5
  done
}

guest() { # guest CMD: runs CMD with the guest's cmd.exe (built here on purpose); a failed connection is retried
  retry 255 ssh "${ssh_opts[@]}" "$dest" "$1"
}

exists() { # exists GUEST_PATH: whether it exists in the guest; exits when the guest cannot be reached
  local status=0
  guest "if not exist \"$1\" exit 1" || status=$?
  [ "$status" -ne 255 ] || die "lost the SSH connection to $dest"
  return "$status"
}

state() {
  LC_ALL=C virsh -c "$uri" domstate "$vm" 2>/dev/null | head -n 1
}

started=0
tmp_logs=
cleanup() {
  local status=$? waited=0
  trap - EXIT INT TERM
  if [ -n "$tmp_logs" ]; then rm -rf "$tmp_logs"; fi
  if [ "$started" -eq 1 ]; then
    echo
    echo "== shutting down $vm (this script started it)"
    LC_ALL=C virsh -c "$uri" shutdown "$vm" >/dev/null || true
    while [ "$(state)" != "shut off" ] && [ "$waited" -lt 180 ]; do
      sleep 5
      waited=$((waited + 5))
    done
    if [ "$(state)" = "shut off" ]; then
      echo "$vm is shut off"
    else
      echo "verify-windows-vm: $vm did not shut down within 3 minutes (state: $(state)); shut it down yourself" >&2
      [ "$status" -ne 0 ] || status=2
    fi
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

echo "== building the tests on the host (pnpm pretest)"
pnpm --reporter=silent run pretest || die "the build failed"

case $(state) in
  "shut off")
    echo "== starting $vm"
    started=1
    LC_ALL=C virsh -c "$uri" start "$vm" >/dev/null || die "could not start $vm"
    ;;
  running) echo "== $vm is already running; it is left running" ;;
  "") die "no VM named $vm at $uri" ;;
  *) die "$vm is $(state); start it or shut it down first" ;;
esac

echo "== waiting for SSH ($dest)"
deadline=$((SECONDS + boot_timeout))
until guest 'ver' >/dev/null 2>&1; do
  [ "$SECONDS" -lt "$deadline" ] || die "no SSH connection to $dest within ${boot_timeout}s"
  sleep 5
done
guest 'ver' | tr -d '\r' | grep -v '^$' || true

echo "== copying build/ and package.json to $workdir"
guest "if exist \"$workdir\" rmdir /s /q \"$workdir\"" >/dev/null || true
# rmdir reports success even when a file it could not delete is still open in the guest: check
if exists "$workdir"; then
  die "could not remove the guest's previous $workdir; a process may still use it (one left by an interrupted run?)"
fi
guest "mkdir \"$workdir\"" >/dev/null || die "could not create $workdir in the guest"
retry any scp -q -r "${ssh_opts[@]}" build package.json "$dest:${workdir//\\//}/" || die "could not copy the build to the guest"

if [ -n "$ffmpeg" ]; then
  exists "$ffmpeg" || die "NP_VM_FFMPEG: $ffmpeg does not exist in the guest"
  # Never start a cmd.exe line with a quote: `cmd /c` may strip the first and the last one.
  # sed -n 1p, not head -n 1: head would leave the pipe early, and under pipefail the writer's SIGPIPE fails the line
  guest "cd /d \"$guest_dir\" && \"$ffmpeg\" -hide_banner -version" | tr -d '\r' | sed -n 1p ||
    die "NP_VM_FFMPEG: $ffmpeg does not run in the guest"
  ffmpeg_env="set \"FFMPEG=$ffmpeg\" && "
else
  echo "NP_VM_FFMPEG is not set: the ffmpeg tests will skip"
  ffmpeg_env=
fi

quoted_globs=
for glob in "${globs[@]}"; do quoted_globs+=" \"$glob\""; done

summary=()
failed=0
tmp_logs=$(mktemp -d) || die "cannot create a temporary directory"
for dir in $node_dirs; do
  node="$guest_dir\\$dir\\node.exe"
  log=${log_dir:-$tmp_logs}/windows-$dir.log
  echo
  echo "== $dir"
  exists "$node" || die "$node does not exist in the guest"
  set +e
  {
    guest "ver" | tr -d '\r' | grep -v '^$'
    timeout "$test_timeout" ssh "${ssh_opts[@]}" "$dest" \
      "cd /d \"$workdir\" && ${ffmpeg_env}\"$node\" --version && \"$node\" --test --test-reporter=spec --test-concurrency=$concurrency --test-timeout=60000$quoted_globs" 2>&1
    echo "exit status: $?"
  } | tr -d '\r' | tee "$log"
  set -e
  status=$(sed -n 's/^exit status: //p' "$log" | tail -n 1)
  counts=$(grep -E '^ℹ (tests|pass|fail|cancelled|skipped) ' "$log" | sed 's/^ℹ //' | paste -sd ' ' - || true)
  [ "$status" = 0 ] || failed=1
  if [ "$status" = 124 ]; then
    counts="timed out after ${test_timeout}s; its node.exe may still be running in the guest"
  elif [ "$status" = 255 ] && [ -z "$counts" ]; then
    counts="the SSH connection failed"
  fi
  summary+=("$dir: exit $status${counts:+, $counts}${log_dir:+ ($log)}")
done

echo
echo "== summary"
printf '%s\n' "${summary[@]}"
[ "$failed" -eq 0 ] || exit 1
