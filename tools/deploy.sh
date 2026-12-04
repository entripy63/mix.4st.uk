#!/bin/bash
# Deployment script for mix.4st.uk
# Usage: ./tools/deploy.sh [target]
# Targets: prod, home-test, home-test-t, home-test-p, home-test-f, namecrane, all-prod, all-test

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
CONFIG="$SCRIPT_DIR/deploy-config.sh"

source "$CONFIG"

if [ ! -f "$CONFIG" ]; then
  echo "❌ Config file not found: $CONFIG"
  exit 1
fi

# Valid targets
VALID_TARGETS=("prod" "home-test" "home-test-t" "home-test-p" "home-test-f" "namecrane" "all-prod" "all-test")
TARGET="${1:-home-test}"

# Safety gates (set SKIP_DEPLOY_CHECKS=1 to bypass in emergencies)
if [ "${SKIP_DEPLOY_CHECKS:-0}" != "1" ]; then
  cd "$PROJECT_ROOT"
  echo ""
  echo "🔎 Running pre-deploy checks..."
  if [[ "$TARGET" == "prod" || "$TARGET" == "all-prod" ]]; then
    echo "🧪 Target is production; running full verification (lint + e2e)..."
    npm run verify:full
  else
    echo "🧪 Target is $TARGET; running quick verification (lint)..."
    npm run verify:quick
  fi
else
  echo "⚠️  SKIP_DEPLOY_CHECKS=1 set; skipping pre-deploy verification."
fi

# Validate target
if [[ ! " ${VALID_TARGETS[@]} " =~ " ${TARGET} " ]]; then
  echo "❌ Invalid target: $TARGET"
  echo "Valid targets: ${VALID_TARGETS[*]}"
  exit 1
fi

# Cache-bust: rewrite ?v=... in player.html to content hashes of each asset.
# Backup + EXIT trap so the working tree is restored even on failure.
cd "$PROJECT_ROOT"
echo ""
echo "🔧 Refreshing stream preset manifest and search index..."
python3 "$SCRIPT_DIR/generate-streams-manifest.py"
python3 "$SCRIPT_DIR/generate-search-index.py" --streams-only

CACHE_BUST_BACKUP="$(mktemp -t player.html.bak.XXXXXX)"
cp player.html "$CACHE_BUST_BACKUP"
trap 'cp "$CACHE_BUST_BACKUP" "$PROJECT_ROOT/player.html" && rm -f "$CACHE_BUST_BACKUP"' EXIT
echo ""
echo "🔧 Cache-busting player.html..."
node "$SCRIPT_DIR/cache-bust.js" --write player.html

# Determine which targets to deploy to
if [[ "$TARGET" == "all-prod" ]]; then
  TARGETS=("prod")
elif [[ "$TARGET" == "all-test" ]]; then
  TARGETS=("home-test" "home-test-t" "home-test-p" "home-test-f")
else
  TARGETS=("$TARGET")
fi

# Deploy to each target
for t in "${TARGETS[@]}"; do
  echo ""
  echo "🚀 Deploying to $t..."
  
  BOOKMARK="${SERVERS[$t]}"
  REMOTE_DIR="${REMOTE_DIRS[$t]}"
  MIRROR_CMD="${MIRROR_COMMANDS[$t]}"
  
  if [ -z "$BOOKMARK" ]; then
    echo "❌ No bookmark configured for $t"
    exit 1
  fi
  
  if [ "$REMOTE_DIR" = "/" ]; then
    echo "❌ Refusing to deploy to / — check REMOTE_DIRS for $t"
    exit 1
  fi
  
  cd "$PROJECT_ROOT"
  
  # Build lftp command (skip cd if no remote dir specified)
  if [ -n "$REMOTE_DIR" ]; then
    LFTP_CMD="open $BOOKMARK; cd $REMOTE_DIR; $MIRROR_CMD; quit"
  else
    LFTP_CMD="open $BOOKMARK; $MIRROR_CMD; quit"
  fi
  
  echo "📡 Command: lftp -e \"$LFTP_CMD\""
  # Disable set -e for this one call so the explicit failure banner below
  # always runs; lftp's own exit code is then checked.
  set +e
  lftp -e "$LFTP_CMD"
  LFTP_EXIT=$?
  set -e

  if [ "$LFTP_EXIT" -eq 0 ]; then
    echo "✅ Deploy to $t successful"
  else
    echo ""
    echo "❌❌❌ Deploy to $t FAILED (lftp exit $LFTP_EXIT) ❌❌❌"
    echo "    Aborting before any further targets are touched."
    exit 1
  fi
done

echo ""
echo "✅ All deployments complete! ($(date '+%Y-%m-%d %H:%M:%S'))"
