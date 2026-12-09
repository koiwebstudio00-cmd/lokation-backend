#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
modo=${1:-manual}
case "$modo" in manual|e2e|test) ;; *) echo "Usá manual, e2e o test"; exit 2;; esac
if [[ "$modo" != test && ! -s ../app-dashboard/.next/BUILD_ID ]]; then
  echo "Compilá app-dashboard con npm run build -- --webpack antes de iniciar Martina." >&2
  exit 1
fi
if [[ "$modo" == manual ]]; then export HANDOFF_TIMEOUT_MIN=15; fi
for herramienta in initdb pg_ctl createdb openssl; do
  command -v "$herramienta" >/dev/null || { echo "Falta $herramienta en PATH." >&2; exit 1; }
done
tmp=$(mktemp -d "${TMPDIR:-/tmp}/cubiko-manual.XXXXXXXX")
puerto=${MARTINA_PG_PORT:-56379}
clave=$(openssl rand -hex 24)
export DATABASE_URL_TEST="postgresql://martina_test:$clave@127.0.0.1:$puerto/martina_test"
export DATABASE_URL="$DATABASE_URL_TEST" JWT_SECRET="$(openssl rand -hex 32)" DOTENV_CONFIG_PATH=/dev/null
export AGENT_CHAT_WEBHOOK_URL= BETTER_AUTH_URL=http://127.0.0.1:56381 AGENT_CODE_TENANT_IDS= HANDOFF_WORKER_TENANT_IDS=
export COOKIE_SECURE=false OPENAI_API_KEY= RESEND_API_KEY= SMTP_HOST= ZERNIO_API_KEY= NEXT_TELEMETRY_DISABLED=1
initdb -D "$tmp/data" --no-locale --encoding=UTF8 --auth-local=trust --auth-host=scram-sha-256 -U martina_test --pwfile=<(echo "$clave") > "$tmp/init.log"
pg_ctl -D "$tmp/data" -l "$tmp/postgres.log" -o "-h 127.0.0.1 -p $puerto -k $tmp" -w start
trap 'pg_ctl -D "$tmp/data" -m fast -w stop' EXIT
createdb -h "$tmp" -p "$puerto" -U martina_test martina_test
npm run test:prepare > "$tmp/migraciones.log"
case "$modo" in
  test) shift; npm test -- "$@" ;;
  e2e) npm run test:bandeja:e2e ;;
  manual) npm run test:bandeja:e2e -- --manual ;;
esac
