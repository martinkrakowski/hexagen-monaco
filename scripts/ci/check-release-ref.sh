#!/usr/bin/env bash
# Decides whether the checked-out commit may be built by publish.yml.
#
# Env: EVENT_NAME, REF_TYPE, REF_NAME (from the workflow's github context).
#
# A tag push must name the version of both published packages and point at a
# commit that is in origin/main. A manual run (workflow_dispatch) publishes
# nothing, so it has no tag to match and may build any branch.
set -euo pipefail

SYNC=$(node -p "require('./packages/sync/package.json').version")
ARCH=$(node -p "require('./tools/arch-linter/package.json').version")
if [[ "$SYNC" != "$ARCH" ]]; then
  echo "::error::Co-release version mismatch: sync=$SYNC, arch-linter=$ARCH"
  exit 1
fi

if [[ "$EVENT_NAME" == "workflow_dispatch" ]]; then
  echo "Build only: no tag or ancestor check. Package version: $SYNC"
  exit 0
fi
if [[ "$EVENT_NAME" != "push" || "$REF_TYPE" != "tag" || "$REF_NAME" != v* ]]; then
  echo "::error::Expected a v* tag push or a manual run, got $EVENT_NAME on $REF_TYPE $REF_NAME"
  exit 1
fi

TAG="${REF_NAME#v}"
if [[ "$SYNC" != "$TAG" ]]; then
  echo "::error::Tag $REF_NAME (version $TAG) does not match package version $SYNC"
  exit 1
fi

# Exit 1 means "not an ancestor"; anything else means git could not tell.
status=0
git merge-base --is-ancestor HEAD origin/main || status=$?
if [[ "$status" -eq 1 ]]; then
  echo "::error::Tag $REF_NAME points at a commit that is not in origin/main"
  exit 1
fi
if [[ "$status" -ne 0 ]]; then
  echo "::error::Could not compare $REF_NAME with origin/main (git exit $status)"
  exit 1
fi
echo "Tag, package versions and origin/main agree: $TAG"
