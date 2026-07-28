#!/bin/sh
set -eu

umask 077
token_file=/tmp/nexus-metrics-token
printf '%s' "$METRICS_TOKEN" > "$token_file"

exec /bin/prometheus \
  --config.file=/etc/prometheus/prometheus.yml \
  --storage.tsdb.path=/prometheus \
  --storage.tsdb.retention.time=15d
