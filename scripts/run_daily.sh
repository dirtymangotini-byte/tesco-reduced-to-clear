#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
store="${TESCO_STORE:-new-malden-extra}"
exec python3 tesco_clearance.py scan --store "$store" "$@"
