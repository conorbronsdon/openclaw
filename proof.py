import json, os, subprocess, tempfile
from pathlib import Path

head = subprocess.check_output(["git","rev-parse","HEAD"],text=True).strip()
fixed = head == "2011248b97e4df028be17741572e3b1420cc21fe"
assert fixed or head == "8f47cadf0a1c2c1da03de1d1a59943c909287836"
config = {"gateway":{"mode":"local","port":29114},"agents":{"ownership":"explicit","entries":{"main":{"tools":{"profile":"messaging"}},"support":{"tools":{"profile":"full"}}}}}
with tempfile.TemporaryDirectory() as home:
    env = dict(HOME=home, PATH=os.environ["PATH"], LANG="C.UTF-8", NO_COLOR="1")
    state = Path(home) / ".openclaw"
    state.mkdir(mode=0o700)
    (state / "openclaw.json").write_text(json.dumps(config))
    for name,session in [("客服",False),("---",False),("support 中文",False),("客服",True),(" SUPPORT ",False)]:
        for js in (False,True):
            cmd = ["node","openclaw.mjs","exec-policy","show","--agent",name]
            if session:
                cmd.extend(["--session","agent:main:main"])
            if js:
                cmd.append("--json")
            p = subprocess.run(cmd,env=env,capture_output=True,text=True,timeout=90)
            print(cmd, "exit", p.returncode, "stdout",p.stdout.replace(home,"<HOME>"),"stderr",p.stderr.replace(home,"<HOME>"),flush=True)
            if fixed and name != " SUPPORT ":
                assert p.returncode == 1 and "openclaw agents list" in p.stderr
                if js:
                    obj=json.loads(p.stdout)
                    assert obj["ok"] is False and "openclaw agents list" in obj["error"]["message"] and "toolAccess" not in p.stdout
                else:
                    assert not p.stdout
            else:
                expected = "support" if "support" in name.lower() else "main"
                assert p.returncode == 0
                if js:
                    assert '"agentId":"'+expected+'"' in json.dumps(json.loads(p.stdout),separators=(",",":"))
                else:
                    assert "TERMINAL ACCESS · "+expected in p.stdout
