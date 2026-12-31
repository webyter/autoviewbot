#!/usr/bin/env bash
# Pre-flight check for a production deployment.
#
# Verifies the things that silently break a WhatsApp bot in production:
# Node version, persistent session dir, secrets, proxy/TLS cookie settings,
# port availability, service state and dependency health.
#
# Usage: scripts/preflight.sh

set -uo pipefail

APP_DIR="${APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
cd "$APP_DIR" || { echo "✗ app dir not found: $APP_DIR"; exit 1; }

ok=0; warn=0; fail=0
pass() { printf '  \033[32m✓\033[0m %s\n' "$1"; ok=$((ok+1)); }
caution() { printf '  \033[33m!\033[0m %s\n' "$1"; warn=$((warn+1)); }
error() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail+1)); }
section() { printf '\n\033[1m%s\033[0m\n' "$1"; }

section "Runtime"
if command -v node >/dev/null 2>&1; then
  v="$(node -v)"
  major="${v#v}"; major="${major%%.*}"
  if node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 13) ? 0 : 1)'; then pass "node $v"; else error "node $v is too old (need >= 22.13)"; fi
else
  error "node is not installed"
fi
if [ -d node_modules/baileys ]; then
  pass "dependencies installed"
else
  error "dependencies missing — run: npm ci --omit=dev"
fi

section "Configuration"
# Load the application's exact dotenv and proxy rules once. Secret values
# stay inside Node. NUL separation avoids evaluating any configuration as shell.
mapfile -d '' -t settings < <(CONFIG_ENV_FILES="${ENV_FILE:-${CONFIG_ENV_FILES:-}}" node <<'NODE'
require('./config');
const { trustProxy, secureCookiesEnabled } = require('./lib/proxy-config');
const { getGroqStatus } = require('./lib/groqAI');
const env = process.env;
for (const value of [
  require('path').resolve(env.SESSION_DIR || 'session'), !!env.SESSION_SECRET,
  getGroqStatus().configured, !!env.PUBLIC_URL, !!env.INVITE_CODE,
  env.PORT || 3000, trustProxy() || 0, secureCookiesEnabled(), env.COOKIE_SECURE || ''
]) process.stdout.write(String(value) + '\0');
NODE
)
if [ "${#settings[@]}" -ne 9 ]; then
  error "Could not read application configuration"
  exit 1
fi
SESSION_DIR_ABS="${settings[0]}"
if [ -d "$SESSION_DIR_ABS" ]; then
  pass "session dir exists: $SESSION_DIR_ABS"
  if [ -w "$SESSION_DIR_ABS" ]; then pass "session dir is writable"; else error "session dir is NOT writable"; fi
else
  error "session dir missing: $SESSION_DIR_ABS (must be a persistent disk)"
fi
if [ "${settings[1]}" = true ]; then
  pass "SESSION_SECRET is set"
else
  if [ -f "$SESSION_DIR_ABS/.session_secret" ]; then
    caution "SESSION_SECRET not set — a generated one is persisted at $SESSION_DIR_ABS/.session_secret"
  else
    error "SESSION_SECRET not set (and none persisted) — sessions will not survive a restart"
  fi
fi
if [ "${settings[2]}" = true ]; then
  pass "Groq key configured"
else
  caution "Groq key missing or too short — ChatAI and voice-note transcription stay off"
fi
if [ "${settings[3]}" = true ]; then pass "PUBLIC_URL set"; else caution "PUBLIC_URL not set — invite links fall back to the request host"; fi
if [ "${settings[4]}" = true ] || [ -f "$SESSION_DIR_ABS/invites.json" ]; then
  pass "registration codes configured"
else
  caution "no registration codes — new signups are closed (first account = admin)"
fi

section "Network / TLS"
PORT_ABS="${settings[5]}"
if command -v ss >/dev/null 2>&1 && ss -ltn 2>/dev/null | grep -q ":$PORT_ABS "; then
  pass "port $PORT_ABS is in use (service already running)"
else
  caution "port $PORT_ABS is free"
fi
TRUST_PROXY_ABS="${settings[6]}"
if [ "$TRUST_PROXY_ABS" = "0" ]; then
  caution "TRUST_PROXY=0 — only correct when the app is exposed directly"
else
  pass "TRUST_PROXY=$TRUST_PROXY_ABS (proxy hops trusted)"
fi
if [ "${settings[7]}" = true ]; then
  pass "session cookie: secure"
else
  caution "session cookie: NOT secure — use only over plain HTTP"
fi

section "Service"
SERVICE_ENV=""
UNITS="$(systemctl list-unit-files 2>/dev/null || true)"
if command -v systemctl >/dev/null 2>&1 && printf '%s' "$UNITS" | grep -q "autoviewer.service"; then
  state="$(systemctl is-active autoviewer.service 2>/dev/null || true)"
  if [ "$state" = "active" ]; then pass "autoviewer.service is active"; else caution "autoviewer.service is $state"; fi
  # Read the env the SERVICE actually runs with (it may differ from this shell).
  SERVICE_ENV="$(systemctl show autoviewer.service -p Environment --value 2>/dev/null || true)"
  if command -v curl >/dev/null 2>&1; then
    if curl -fsS --max-time 5 "http://127.0.0.1:$PORT_ABS/health" >/dev/null 2>&1; then
      pass "health endpoint responds"
    else
      error "health endpoint did not respond on port $PORT_ABS"
    fi
  fi
  # The cookie setting that matters is the SERVICE's, not this shell's.
  case "$SERVICE_ENV" in
    *COOKIE_SECURE=true*)  pass "service cookie setting: secure" ;;
    *COOKIE_SECURE=false*) caution "service cookie setting: NOT secure (fine over plain HTTP, wrong behind TLS)" ;;
    *NODE_ENV=production*)
        # The unit sets NODE_ENV=production; COOKIE_SECURE may come from .env.
        if [ "${settings[8],,}" = "false" ]; then
          caution "service cookie setting: NOT secure (NODE_ENV=production, but COOKIE_SECURE=false in .env)"
        else
          pass "service cookie setting: secure (NODE_ENV=production)"
        fi ;;
    *)                      caution "service cookie setting: not pinned" ;;
  esac
elif command -v pm2 >/dev/null 2>&1 && pm2 jlist 2>/dev/null | grep -q '"name":"autoviewer"'; then
  pm2_status="$(pm2 jlist 2>/dev/null | node -e '
    try {
      const list = JSON.parse(require("fs").readFileSync(0, "utf8"));
      const app = list.find(a => a.name === "autoviewer");
      console.log(app ? app.pm2_env.status : "unknown");
    } catch { console.log("unknown"); }
  ')"
  if [ "$pm2_status" = "online" ]; then
    pass "autoviewer is online under PM2"
  else
    caution "autoviewer is $pm2_status under PM2"
  fi
  pm2_unit="pm2-$(id -un).service"
  if systemctl is-enabled "$pm2_unit" >/dev/null 2>&1; then
    pass "PM2 startup enabled on boot ($pm2_unit)"
  else
    caution "PM2 startup not enabled — run: pm2 startup"
  fi
  if command -v curl >/dev/null 2>&1; then
    if curl -fsS --max-time 5 "http://127.0.0.1:$PORT_ABS/health" >/dev/null 2>&1; then
      pass "health endpoint responds"
    else
      error "health endpoint did not respond on port $PORT_ABS"
    fi
  fi
else
  caution "autoviewer service not installed"
fi

section "Duplicate instances"
if command -v ps >/dev/null 2>&1; then
  # `pgrep -f` matches its OWN command line (the pattern is in it), which
  # reports a phantom second instance. Use ps + the [a] trick instead.
  n="$(ps -eo args 2>/dev/null | grep -E '[a]utoviewer\.js' | grep -v 'bot_worker' | wc -l | tr -d ' ')"
  if [ "${n:-0}" -le 1 ]; then pass "single manager process (${n:-0})"; else error "$n manager processes running — kill the extras (they fight for the port)"; fi
fi

printf '\n\033[1mSummary:\033[0m %d ok, %d warnings, %d failures\n' "$ok" "$warn" "$fail"
[ "$fail" -eq 0 ] || exit 1
