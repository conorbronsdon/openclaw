from pathlib import Path
import shutil

here = Path(__file__).resolve().parent
lab = Path('scripts/e2e/lib/upgrade-survivor')
for script in ['observe.mjs', 'state-proof.mjs']:
    shutil.copyfile(here/script, lab/script)
runner = lab/'run.sh'
text = runner.read_text()
marker = '  update_env+=(\n    "OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT=$observation_root"'
assert text.count(marker)==1
text = text.replace(marker, '''  if [ "$after_repair" = 1 ]; then
    update_env+=("PROGRESS_PROOF=$ARTIFACT_ROOT/progress.jsonl" "PROGRESS_DRIVER=$(package_root)")
    update_node_options+=" --import=$PWD/scripts/e2e/lib/upgrade-survivor/observe.mjs"
  fi
''' + marker)
marker = '    phase recovery-update-restart update_candidate 1 "file:$restart_fixture_package" "$restart_fixture_version"'
assert text.count(marker)==1
text = text.replace(marker, '''    node scripts/e2e/lib/upgrade-survivor/state-proof.mjs "$ARTIFACT_ROOT" before
''' + marker)
marker = '    [ "$recovery_status" -eq 0 ] || return "$recovery_status"'
assert text.count(marker)==1
text = text.replace(marker, marker + '''
    node scripts/e2e/lib/upgrade-survivor/state-proof.mjs "$ARTIFACT_ROOT" after "$last_update_restart_route"
''')
marker = '  OPENCLAW_NPM_REGISTRY_UPSTREAM="$NPM_CONFIG_REGISTRY"'
pos = text.index(marker,text.index("prepare_restart_fixture() {"))
text = text[:pos] + '  registry_args+=(openclaw "$restart_fixture_version" "$fixture_package")\n' + text[pos:]
marker = '  if [ "$selector_update" = "1" ]; then'
assert text.count(marker)==1
text = text.replace(marker,'''  if [ "$after_repair" = 1 ]; then
    update_args=(update --yes --json)
    update_env+=(-u OPENCLAW_UPDATE_PACKAGE_SPEC)
    update_env+=(OPENCLAW_UPGRADE_SURVIVOR_NPM_REGISTRY_CORE=1)
  elif [ "$selector_update" = "1" ]; then''')
runner.write_text(text)
