#!/bin/bash
set -euo pipefail
export HOME=$H USER=$U LOGNAME=$U PATH=/opt/oc/live/shim:/opt/oc/node/bin:/usr/bin:/bin LANG=C.UTF-8 NO_COLOR=1 OPENCLAW_NO_RESPAWN=1
cd /opt/oc/repo
L=/opt/oc/live

touch "$XDG_RUNTIME_DIR/bus"
OLD=2026.12.17
NEW=$(node -p 'require("./package.json").version')
oc(){ node --import ./scripts/tsx.mjs src/entry.ts "$@"; }
mkdir -p "$HOME/.openclaw" "$HOME/.openclaw-work" "$HOME/.config/systemd/user"
for d in .openclaw .openclaw-work; do
  echo '{"gateway":{"mode":"local","bind":"loopback","port":19555,"auth":{"mode":"token","token":"isolated-fixture-only"},"controlUi":{"enabled":false}},"plugins":{"allow":["whatsapp"],"entries":{"whatsapp":{"enabled":true}}}}' > "$HOME/$d/openclaw.json"
done
PLUGIN_VERSION="$NEW" node --import ./scripts/tsx.mjs "$L/seed.mts"
UNIT="$HOME/.config/systemd/user/openclaw-gateway.service"
printf '[Unit]\nDescription=OpenClaw Gateway\n[Service]\nExecStart=/opt/oc/node/bin/node /opt/oc/repo/dist/index.js gateway --port 19555\n[Install]\nWantedBy=default.target\n' > "$UNIT"
OPENCLAW_VERSION=$OLD OPENCLAW_SKIP_CHANNELS=1 node --import ./scripts/tsx.mjs src/entry.ts gateway --port 19555 > "$L/gw.log" 2>&1 &
GW=$!
trap 'kill "$GW" 2>/dev/null || true' EXIT
echo "{\"unit\":\"$UNIT\",\"pid\":$GW,\"argv\":[\"/opt/oc/node/bin/node\",\"/opt/oc/repo/dist/index.js\",\"gateway\",\"--port\",\"19555\"]}" > "$L/state.json"
for i in $(seq 250);do
  if curl -fs -m 4 http://127.0.0.1:19555/readyz > "$L/ready.json";then echo "Gateway ready reports $OLD, service package $NEW";break;fi
  if ! kill -0 "$GW";then tail -8 "$L/gw.log";exit 1;fi
  sleep 2
done
test -s "$L/ready.json"
lint(){
 local tag=$1 expected=$2 rc=0
 shift 2
 oc "$@" doctor --lint --only core/doctor/workspace-status --json > "$L/$tag.json" 2> "$L/$tag.err" || rc=$?
 echo "$tag lint status $rc"
 if [[ "$rc" != 1 ]]; then tail -8 "$L/$tag.err"; head -c 800 "$L/$tag.json"; exit 1; fi
 node -e 'const data=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const f=data.findings.find(x=>x.requirement==="plugin-version-gateway-restart");if(!f){console.log(data.findings.map(x=>x.requirement));process.exit(1)}console.log(f.message,f.fixHint);require("assert").equal(f.fixHint,process.argv[2])' "$L/$tag.json" "$expected"
}
use(){
  for f in src/commands/doctor-workspace-status.ts src/flows/doctor-health-contributions-final.ts;do
    cp "/opt/oc/$1/$f" "$f"
  done
}
use base
OPENCLAW_PROFILE=work lint base-default "openclaw gateway restart" --profile default
use fixed
OPENCLAW_PROFILE=work lint fix-default "openclaw --profile default gateway restart" --profile default
lint fix-none "openclaw gateway restart"
OPENCLAW_PROFILE=work oc --profile default doctor --non-interactive >"$L/noninteractive.txt" 2>&1 || echo "noninteractive exit $?"
grep -iE 'gateway restart|running Gateway is' "$L/noninteractive.txt"|head -6 || true
