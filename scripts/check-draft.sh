#!/usr/bin/env bash
# No implicit mode and no legacy tag-only calls. Only check and approved are
# reachable from this wrapper. Publishing is a separate, explicit workflow step.
set -euo pipefail
[ "$#" -eq 1 ] || exit 2
case "$1" in
  check|approved) exec node scripts/publisher.mjs "$1" ;;
  *) exit 2 ;;
esac
