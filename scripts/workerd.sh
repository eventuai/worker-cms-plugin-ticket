#!/bin/sh
# Serve the plugin on plain workerd, next to a self-hosted CMS.
#
# Run `npm run selfhost:build` first; it writes config.capnp. Run this
# from the repo root (systemd WorkingDirectory). It keeps workerd running
# without a resident Node/Miniflare process and:
#   - exits with workerd's status if workerd exits (let systemd restart it);
#   - with CRON_SECONDS > 0, POSTs to workerd's cron socket on that cadence,
#     aligned to the clock, running the configured cron triggers (scheduled
#     if configured). Default 0: wrangler.selfhost.toml ships with no crons;
#   - on SIGUSR2, restarts workerd in place (frees its memory);
#   - on SIGTERM or SIGINT, stops workerd and exits.
set -eu

cron_port=${CRON_PORT:-8819}
cron_seconds=${CRON_SECONDS:-0}
workerd=$(node -p "require('workerd').default")

wpid=""
cpid=""
action=""
trap 'action=restart; kill -TERM "$wpid" 2>/dev/null || true' USR2
trap 'action=stop; kill -TERM "$wpid" 2>/dev/null || true' TERM INT

start_workerd() {
  "$workerd" serve --experimental config.capnp &
  wpid=$!
}

if [ "$cron_seconds" -gt 0 ]; then
  (
    while :; do
      sleep $(( cron_seconds - $(date +%s) % cron_seconds ))
      curl --fail --silent --show-error -X POST "http://127.0.0.1:$cron_port/" >/dev/null \
        || echo "[cron] scheduled jobs failed" >&2
    done
  ) &
  cpid=$!
fi

start_workerd
echo "worker-cms-plugin-ticket serving on workerd (pid $wpid)"

while :; do
  # A trapped signal interrupts wait; wait again for workerd to finish exiting.
  status=0
  wait "$wpid" || status=$?
  if [ -n "$action" ]; then
    wait "$wpid" 2>/dev/null || true
  fi
  case $action in
    restart)
      action=""
      start_workerd
      echo "Restarted the workerd runtime (pid $wpid)"
      ;;
    stop)
      [ -n "$cpid" ] && kill "$cpid" 2>/dev/null || true
      exit 0
      ;;
    *)
      echo "workerd exited with status $status" >&2
      [ -n "$cpid" ] && kill "$cpid" 2>/dev/null || true
      exit "$status"
      ;;
  esac
done
