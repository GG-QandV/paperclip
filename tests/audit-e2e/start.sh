#!/bin/bash
# Throwaway instance with an empty environment, its own HOME, port and embedded Postgres.
set -eu
H=$1; PORT=${2:-3299}
cd "$(dirname "$0")/../.."
mkdir -p "$H"
exec env -i PATH="$PWD/tests/audit-e2e/bin:$PATH" HOME="$H" LANG=C.UTF-8 NODE_ENV=test PORT="$PORT" \
  PAPERCLIP_HOME="$H/paperclip" PAPERCLIP_INSTANCE_ID=audit-e2e \
  PAPERCLIP_CONFIG="$H/paperclip/instances/audit-e2e/config.json" \
  PAPERCLIP_E2E_BUILD_UI="${BUILD_UI:-0}" PAPERCLIP_UI_DEV_MIDDLEWARE=false PAPERCLIP_OPEN_ON_LISTEN=false \
  PAPERCLIP_API_URL="http://127.0.0.1:$PORT" PAPERCLIP_AGENT_JWT_SECRET=audit-e2e-jwt-secret-0123456789-abcdefgh \
  PAPERCLIP_DECISION_SIGNING_SECRET=audit-e2e-decision-secret-0123456789-abcdefgh PAPERCLIP_TOOL_ACTION_SIGNING_SECRET=audit-e2e-tool-secret-0123456789-abcdefgh \
  PAPERCLIP_BIND=loopback PAPERCLIP_DEPLOYMENT_MODE=local_trusted PAPERCLIP_DEPLOYMENT_EXPOSURE=private \
  HEARTBEAT_SCHEDULER_INTERVAL_MS=5000 \
  node cli/node_modules/tsx/dist/cli.mjs tests/e2e/start-e2e-server.ts
