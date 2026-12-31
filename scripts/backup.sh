#!/usr/bin/env bash
# Backup the AutoViewer platform (settings DB + WhatsApp sessions).
#
# Usage:
#   scripts/backup.sh [destination-dir]
#
# The WhatsApp session files are CREDENTIALS — the archive is written with
# owner-only permissions and should be stored somewhere encrypted/private.
#
# Restore: stop the service, unpack the archive over the app directory, then
# start it again (see docs/OPERATIONS.md).

set -euo pipefail
umask 077

APP_DIR="${APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
DEST="${1:-$APP_DIR/backups}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"

tmp="$(mktemp -d)"
partial=''
trap 'rm -rf "$tmp"; if [[ -n "$partial" ]]; then rm -f -- "$partial"; fi' EXIT

# Load the same configuration files as the app, without printing secrets.
SESSION_SOURCE="$(node - "$APP_DIR" <<'NODE'
const path = require('path');
const fs = require('fs');
const app = process.argv[2];
const config = path.join(app, 'config.js');
if (fs.existsSync(config)) require(config);
const source = path.resolve(app, process.env.SESSION_DIR || 'session');
console.log(fs.existsSync(source) ? fs.realpathSync(source) : source);
NODE
)"
if [ ! -d "$SESSION_SOURCE" ]; then
  echo "Session directory does not exist: $SESSION_SOURCE" >&2
  exit 1
fi
# Resolve symlinks before creating anything inside a rejected destination.
DEST_REAL="$(realpath -m -- "$DEST")"
case "$DEST_REAL/" in
  "$SESSION_SOURCE/"*) echo "Backup destination must be outside the session directory." >&2; exit 1 ;;
esac
# umask protects newly created directories. Existing destinations may be shared.
mkdir -p -- "$DEST_REAL"
# Snapshot the entire session tree while excluding transient temp/lock files
# that change during live writes.
mkdir -p "$tmp/session"
tar -C "$SESSION_SOURCE" \
  --exclude='./autoviewer.lock' \
  --exclude='./autoviewer.lock.guard' \
  --exclude='*.tmp.*' \
  --exclude='*.tmp-*' \
  --ignore-failed-read \
  --warning=no-file-changed \
  -cf - . | tar -C "$tmp/session" -xf -

# Publish completed archives only. A second backup in the same second must
# never overwrite a previous archive or leave a partial file under its name.
partial="$(mktemp "$DEST_REAL/.autoviewer-$STAMP.XXXXXXXX")"
OUT="$DEST_REAL/autoviewer-$STAMP-${partial##*.}.tar.gz"
tar -czf "$partial" --force-local -C "$tmp" .
mv -- "$partial" "$OUT"
partial=''

# Optional retention pruning (default: keep last 14 backups; set KEEP_BACKUPS=0 to disable).
KEEP_BACKUPS="${KEEP_BACKUPS:-14}"
if [[ "$KEEP_BACKUPS" =~ ^[1-9][0-9]*$ ]]; then
  mapfile -t archives < <(find "$DEST_REAL" -maxdepth 1 -type f -name 'autoviewer-*.tar.gz' -printf '%T@ %p\n' 2>/dev/null | sort -rn | awk '{ $1=""; sub(/^ /, ""); print }')
  if (( ${#archives[@]} > KEEP_BACKUPS )); then
    for old in "${archives[@]:KEEP_BACKUPS}"; do
      rm -f -- "$old"
    done
  fi
fi

echo "Backup written: $OUT"
echo "Size: $(du -h "$OUT" | cut -f1)"
echo "Restore: stop AutoViewer, extract the archive, then restore its session/ contents into '$SESSION_SOURCE'."
