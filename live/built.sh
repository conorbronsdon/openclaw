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
# lint LABEL REQUIREMENT EXPECTED [openclaw args]: the finding's hint must contain EXPECTED.
lint(){
  local label=$1 requirement=$2 expected=$3 rc=0; shift 3
  oc "$@" doctor --lint --only core/doctor/workspace-status --json > "$L/$label.json" 2> "$L/$label.err" || rc=$?
  node -e 'const [,file,req,want]=process.argv;const d=JSON.parse(require("fs").readFileSync(file,"utf8"));const f=d.findings.find(x=>x.requirement===req);if(!f){console.log("no such finding;",JSON.stringify(d.findings).slice(0,900));process.exit(3)}console.log("message:",f.message);console.log("fixHint:",f.fixHint);process.exit(f.fixHint.includes(want)?0:4)' "$L/$label.json" "$requirement" "$expected" \
    && echo "[$label] exit $rc, as expected" || { echo "[$label] exit $rc, NOT as expected"; head -c 600 "$L/$label.err"; return 1; }
}
# guided LABEL MARKER EXPECTED [openclaw args]: print Doctor's own rendered lines from MARKER on. Line wrapping is ignored when comparing.
guided(){
  local label=$1 marker=$2 expected=$3 rc=0; shift 3
  COLUMNS=200 timeout 240 node openclaw.mjs "$@" doctor --non-interactive > "$L/$label.txt" 2>&1 || rc=$?
  node -e 'const [,file,marker,want]=process.argv;const lines=require("fs").readFileSync(file,"utf8").split("\n");const flat=s=>s.replace(/[\s│|]/g,"");const i=lines.findIndex((l,n)=>flat(lines.slice(n,n+3).join("")).includes(flat(marker))&&flat(l).length>0&&flat(marker).startsWith(flat(l).replace(/^[-•◇]+/,"").replace(/^\[?warning\]?:?/i,"").slice(0,12)));const from=i<0?lines.findIndex((l,n)=>flat(lines.slice(n,n+3).join("")).includes(flat(marker))):i;if(from<0){console.log("marker not found; output tail:");console.log(lines.slice(-60).join("\n"));process.exit(3)}const shown=lines.slice(from,from+9);console.log(shown.join("\n"));process.exit(flat(shown.join("")).includes(flat(want))?0:4)' "$L/$label.txt" "$marker" "$expected" \
    && echo "[$label] exit $rc, as expected" || { echo "[$label] exit $rc, NOT as expected"; return 1; }
}
FAILED=0
case_(){ "$@" || FAILED=1; }
unit(){ # unit ENTRYPOINT: what the simulated service would start after a restart
  printf '[Unit]\nDescription=OpenClaw Gateway\n[Service]\nExecStart=/opt/oc/node/bin/node %s gateway --port 19555\n[Install]\nWantedBy=default.target\n' "$1" > "$UNIT"
  echo "{\"unit\":\"$UNIT\",\"pid\":$GW,\"argv\":[\"/opt/oc/node/bin/node\",\"$1\",\"gateway\",\"--port\",\"19555\"]}" > "$L/state.json"
}
for i in $(seq 45); do grep -q 'post-ready.startup-maintenance' "$L/gw.log" && break; sleep 2; done; sleep 15
diag gateway-settled

echo; echo "===== 1. Gateway still runs $OLD, a restart loads $NEW"
echo '$ OPENCLAW_PROFILE=work openclaw --profile default doctor --lint --only core/doctor/workspace-status --json'
seed; OPENCLAW_PROFILE=work case_ lint restart-lint plugin-version-gateway-restart "$RESTART" --profile default
echo '$ openclaw doctor --lint --only core/doctor/workspace-status --json'
seed; case_ lint restart-lint-no-selector plugin-version-gateway-restart "openclaw gateway restart"
echo '$ OPENCLAW_PROFILE=work openclaw --profile default doctor --non-interactive'
seed; OPENCLAW_PROFILE=work case_ guided restart-guided "Active official plugins match post-restart" "$RESTART" --profile default

echo; echo "===== 2. The service's restart target can't be resolved (its entry point is not in an OpenClaw package)"
mkdir -p "$L/orphan"; echo '' > "$L/orphan/index.js"
unit "$L/orphan/index.js"
echo '$ OPENCLAW_PROFILE=work openclaw --profile default doctor --lint --only core/doctor/workspace-status --json'
seed; OPENCLAW_PROFILE=work case_ lint unresolved-lint plugin-version-restart-readiness "then rerun $RETRY before restarting" --profile default
echo '$ OPENCLAW_PROFILE=work openclaw --profile default doctor --non-interactive'
seed; OPENCLAW_PROFILE=work case_ guided unresolved-guided "Could not check plugin restart readiness" "then rerun $RETRY before restarting" --profile default
unit /opt/oc/repo/dist/index.js

echo; echo "===== 3. The plugin is older and the npm registry can't be reached (blocked in /etc/hosts)"
export PLUGIN=$OLD
seed(){ env -u OPENCLAW_PROFILE PLUGIN_VERSION="$PLUGIN" INSTALL_PATH="" node --import ./scripts/tsx.mjs "$L/seed.mts"; }
echo '$ OPENCLAW_PROFILE=work openclaw --profile default doctor --lint --only core/doctor/workspace-status --json'
seed; OPENCLAW_PROFILE=work case_ lint registry-lint plugin-version-drift "retry $RETRY after checking registry availability" --profile default
echo '$ OPENCLAW_PROFILE=work openclaw --profile default doctor --non-interactive'
seed; OPENCLAW_PROFILE=work case_ guided registry-guided "Repair target resolution failed" "retry $RETRY after checking registry availability" --profile default
[ "$FAILED" = 0 ] && echo "All cases as expected"
exit "$FAILED"
