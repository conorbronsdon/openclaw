import json
import os
import shlex
import subprocess
import tempfile
from pathlib import Path

sha = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
print(sha)
failed = []
with tempfile.TemporaryDirectory() as home:
    env = dict(HOME=home, PATH=os.environ["PATH"], LANG="C.UTF-8", NO_COLOR="1")
    state = Path(home) / ".openclaw"
    state.mkdir(mode=0o700)
    config = {"agents": {"ownership": "explicit", "entries": {"main": {}, "ops": {}}}}
    (state / "openclaw.json").write_text(json.dumps(config))
    for name in ("客服", "---", "ops 中文", " OPS "):
        for as_json in (False, True):
            cmd = ["node", "openclaw.mjs", "status", "--usage", "--agent", name]
            if as_json:
                cmd.append("--json")
            print("$", shlex.join(cmd), flush=True)
            p = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=100)
            print("stdout:", p.stdout.replace(home, "<HOME>") or "(empty)")
            print("stderr:", p.stderr.replace(home, "<HOME>") or "(empty)")
            print("exit:", p.returncode)
            refusal = sha.startswith("b38cc185") and name != " OPS "
            if refusal:
                hint = "Invalid --agent id. Run openclaw agents list"
                ok = p.returncode == 1 and hint in p.stderr
                if as_json:
                    error = json.loads(p.stdout)
                    ok = (ok and error.get("ok") is False and "usage" not in error
                          and error["error"]["type"] == "cli_error"
                          and hint in error["error"]["message"])
                else:
                    ok = ok and not p.stdout
            else:
                ok = p.returncode == 0 and ("usage" in json.loads(p.stdout) if as_json else "Usage" in p.stdout)
            print("RESULT", repr(name), as_json, p.returncode, len(p.stdout), repr(p.stderr[:200]), ok)
            if not ok:
                failed.append(cmd)
if failed:
    raise SystemExit(str(failed))
