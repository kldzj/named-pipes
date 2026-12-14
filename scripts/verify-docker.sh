#!/usr/bin/env bash
# Runs the compiled test suite inside Docker on other Node.js versions (developer helper, not published).
#
# Usage: scripts/verify-docker.sh [TEST_GLOB ...]
#   TEST_GLOB defaults to "build/test/**/*.test.js" (paths relative to the repository root).
#
# Builds the tests on the host (`pnpm pretest`), then runs them in one container at a time, each started with --rm,
# --init (so the test runner's child processes are reaped), a memory and CPU cap and no network. The repository is
# mounted read-only; the container copies build/ and package.json into a private directory and runs `node --test`
# there. ffmpeg is not in the default images, so the ffmpeg end-to-end tests skip themselves with a visible reason.
#
# Environment (all optional):
#   NP_DOCKER_IMAGES       images run as the unprivileged `node` user (uid 1000 in the official images)
#                          (default: "node:22-bookworm-slim node:26-bookworm-slim")
#   NP_DOCKER_ROOT_IMAGES  images also run as root, as containers that run ffmpeg often are; empty to skip
#                          (default: "node:22-bookworm-slim")
#   NP_DOCKER_MEMORY       memory limit per container (default: 2g)
#   NP_DOCKER_CPUS         CPU limit per container (default: 4)
#   NP_TEST_CONCURRENCY    node --test concurrency (default: 4)
#   NP_LOG_DIR             if set, each run's full output is kept in NP_LOG_DIR/docker-<image>-<user>.log
#
# An image that is not present locally is pulled; `docker pull` it yourself to refresh a tag.
#
# Exit status: 0 if every run passed, 1 if any run failed, 2 if the runs could not start (no docker, the build or a
# pull failed). A summary of each run's counts is printed at the end.
set -euo pipefail

die() {
  echo "verify-docker: $*" >&2
  exit 2
}

cd "$(dirname "${BASH_SOURCE[0]}")/.."

images=${NP_DOCKER_IMAGES-node:22-bookworm-slim node:26-bookworm-slim}
root_images=${NP_DOCKER_ROOT_IMAGES-node:22-bookworm-slim}
memory=${NP_DOCKER_MEMORY:-2g}
cpus=${NP_DOCKER_CPUS:-4}
concurrency=${NP_TEST_CONCURRENCY:-4}
log_dir=${NP_LOG_DIR:-}

if [ "$#" -gt 0 ]; then globs=("$@"); else globs=('build/test/**/*.test.js'); fi

command -v docker >/dev/null || die "docker is not installed"
[ -n "$images$root_images" ] || die "NP_DOCKER_IMAGES and NP_DOCKER_ROOT_IMAGES are both empty"
if [ -n "$log_dir" ]; then mkdir -p "$log_dir" || die "cannot create $log_dir"; fi

echo "== building the tests on the host (pnpm pretest)"
pnpm --reporter=silent run pretest || die "the build failed"

# The container's command: copy the build into the user's home (the mount is read-only) and run the globs there.
# The globs reach it as positional parameters, so they are never re-parsed by a shell.
# shellcheck disable=SC2016 # expanded inside the container, not here
inner='mkdir -p "$HOME/w" && cp -r /src/build /src/package.json "$HOME/w/" && cd "$HOME/w" && node --version &&
  exec node --test --test-reporter=spec --test-concurrency="$NP_CONCURRENCY" --test-timeout=60000 "$@"'

summary=()
failed=0
tmp_logs=$(mktemp -d) || die "cannot create a temporary directory"
trap 'rm -rf "$tmp_logs"' EXIT

run() { # run IMAGE USER
  local image=$1 user=$2 log status counts
  log=${log_dir:-$tmp_logs}/docker-${image//[:\/]/-}-$user.log
  echo
  echo "== $image as $user"
  docker image inspect "$image" >/dev/null 2>&1 || docker pull --quiet "$image" >/dev/null || die "cannot pull $image"
  set +e
  docker run --rm --init --network none --memory="$memory" --memory-swap="$memory" --cpus="$cpus" --user "$user" \
    -e NP_CONCURRENCY="$concurrency" -v "$PWD:/src:ro" "$image" sh -c "$inner" sh "${globs[@]}" 2>&1 | tee "$log"
  status=${PIPESTATUS[0]}
  set -e
  counts=$(grep -E '^ℹ (tests|pass|fail|cancelled|skipped) ' "$log" | sed 's/^ℹ //' | paste -sd ' ' - || true)
  [ "$status" -eq 0 ] || failed=1
  summary+=("$image as $user: exit $status${counts:+, $counts}${log_dir:+ ($log)}")
}

for image in $images; do run "$image" node; done
for image in $root_images; do run "$image" root; done

echo
echo "== summary"
printf '%s\n' "${summary[@]}"
exit "$failed"
