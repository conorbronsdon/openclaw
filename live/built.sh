#!/bin/bash
# Simulated: systemd (stand-in busctl/systemctl), the plugin install record, and the running version.
# Doctor only inspects the service when HOME is the account's own home, so this uses the disposable runner's real one.
set -euo pipefail
export HOME=$H USER=$U LOGNAME=$U PATH=/opt/oc/live/shim:/opt/oc/node/bin:/usr/bin:/bin LANG=C.UTF-8 NO_COLOR=1
cd /opt/oc/repo
L=/opt/oc/live
touch "$XDG_RUNTIME_DIR/bus"
OLD=2026.12.17
NEW=$(node -p 'require("./package.json").version')
oc(){ node openclaw.mjs "$@"; }
mkdir -p "$HOME/.openclaw" "$HOME/.openclaw-work" "$HOME/.config/systemd/user"
for d in .openclaw .openclaw-work; do
  echo '{"gateway":{"mode":"local","bind":"loopback","port":19555,"auth":{"mode":"token","token":"isolated-fixture-only"},"controlUi":{"enabled":false}},"plugins":{"allow":["whatsapp"],"entries":{"whatsapp":{"enabled":true}}}}' > "$HOME/$d/openclaw.json"
done
# The record and diagnostics always use the default profile; only the doctor command sees OPENCLAW_PROFILE.
seed(){ env -u OPENCLAW_PROFILE PLUGIN_VERSION="$NEW" INSTALL_PATH="${1:-}" node --import ./scripts/tsx.mjs "$L/seed.mts"; }
diag(){ env -u OPENCLAW_PROFILE node --import ./scripts/tsx.mjs "$L/diag.mts" "$@" 2>&1 | grep '^diag' || echo "diag $1 printed nothing"; }
seed
diag after-seed
UNIT="$HOME/.config/systemd/user/openclaw-gateway.service"
printf '[Unit]\nDescription=OpenClaw Gateway\n[Service]\nExecStart=/opt/oc/node/bin/node /opt/oc/repo/dist/index.js gateway --port 19555\n[Install]\nWantedBy=default.target\n' > "$UNIT"
OPENCLAW_NO_RESPAWN=1 OPENCLAW_VERSION=$OLD OPENCLAW_SKIP_CHANNELS=1 node openclaw.mjs gateway --port 19555 > "$L/gw.log" 2>&1 &
GW=$!
trap 'kill "$GW" 2>/dev/null || true' EXIT
echo "{\"unit\":\"$UNIT\",\"pid\":$GW,\"argv\":[\"/opt/oc/node/bin/node\",\"/opt/oc/repo/dist/index.js\",\"gateway\",\"--port\",\"19555\"]}" > "$L/state.json"
for i in $(seq 150); do
  curl -fs -m 4 http://127.0.0.1:19555/readyz > "$L/ready.json" && break
  kill -0 "$GW" || { tail -20 "$L/gw.log"; exit 1; }
  sleep 2
done
test -s "$L/ready.json"
echo "Gateway ready. Running version set to $OLD, installed version $NEW"
diag gateway-ready full
time oc gateway status --json > "$L/status.json" 2> "$L/status.err" || true
node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log("status rpc",JSON.stringify(s.rpc)?.slice(0,600));console.log("gateway",JSON.stringify(s.gateway)?.slice(0,300))' "$L/status.json" || head -c 1500 "$L/status.err"
check(){
  local label=$1 expected=$2 try rc; shift 2
  for try in 1 2 3 4 5; do
    if [ "$try" -le 2 ]; then seed; else seed "$PWD/extensions/whatsapp"; fi
    rc=0; oc "$@" doctor --lint --only core/doctor/workspace-status --json > "$L/$label.json" 2> "$L/$label.err" || rc=$?
    if node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const f=d.findings.find(x=>x.requirement==="plugin-version-gateway-restart");if(!f){console.log("no restart finding;",JSON.stringify(d.findings).slice(0,500));process.exit(3)}console.log("message:",f.message);console.log("fixHint:",f.fixHint);process.exit(f.fixHint===process.argv[2]?0:4)' "$L/$label.json" "$expected"; then
      echo "$label: exit $rc, attempt $try, as expected"; return 0
    fi
    diag "$label-$try-after" full
    echo "$label: exit $rc, attempt $try, not as expected"; head -c 600 "$L/$label.err"; sleep 3
  done
  return 1
}
for i in $(seq 45); do grep -q 'post-ready.startup-maintenance' "$L/gw.log" && break; sleep 2; done; sleep 15
diag gateway-settled
echo '$ OPENCLAW_PROFILE=work openclaw --profile default doctor --lint --only core/doctor/workspace-status --json'
OPENCLAW_PROFILE=work check profile-default "$HINT" --profile default
echo '$ openclaw doctor --lint --only core/doctor/workspace-status --json'
check no-profile "openclaw gateway restart"
