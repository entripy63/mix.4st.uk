#!/bin/bash
# Compatibility entry point; keep setup-home-test.sh beside this file.
set -euo pipefail
exec bash "$(dirname -- "${BASH_SOURCE[0]}")/setup-home-test.sh" t "$@"
