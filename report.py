import hashlib, json
from pathlib import Path
roots=list(Path('.artifacts/upgrade-survivor').glob('*/progress.jsonl'))
if not roots:
    print('Trace not found. Available receipt types:')
    print(sorted({p.name for p in Path('.artifacts/upgrade-survivor').glob('*/*.json') if p.name in ['update.json','summary.json','recovery-update.json','before-progress.json','after-progress.json']}))
    raise SystemExit(1)
assert len(roots)==1
root=roots[0].parent
def read(n):
    path=root/n
    if not path.is_file(): return {}
    raw=path.read_text()
    return json.loads(raw[raw.index('{'):]) if '{' in raw else {}
s=read('summary.json')
out=read('recovery-update.json')
rows=[json.loads(line) for line in roots[0].read_text().splitlines()]
calls=[r for r in rows if r['event']=='sent']
starts=[r for r in calls if r['method']=='update.run']
polls=[r for r in calls if r['method']=='update.runs.get']
ids=list(dict.fromkeys(p['socket'] for p in polls))
counts=[sum(p['socket']==i for p in polls) for i in ids]
run=hashlib.sha256(out['runId'].encode()).hexdigest() if out.get('runId') else None
print('Baseline:',s.get('baseline',{}).get('version'),'candidate:',s.get('candidate',{}).get('version'),'serving:',s.get('installedVersion'))
print('Restart:',s.get('updateRestartMode'),s.get('updateRestartSource'),'update:',out.get('status'),'trial:',read('after-progress.json'))
print('Before second update:',read('before-progress.json'))
v=out.get('verification') or {}
print('Serving version:',v.get('runningVersion'),'build:',v.get('runningBuildId'),'confirmed:',v.get('versionMatch'),'ready:',v.get('coreReady'))
print('Dispatches:',len(starts),'reads:',len(polls),'per connection:',counts,'reported result matches all polls:',bool(run) and all(p['run']==run for p in polls))
print('Acknowledged run matches:',any(r.get('method')=='update.run' and r.get('run')==run and r['event']=='reply' for r in rows))
print('Terminal progress reply matches:',any(r.get('terminal') and r.get('run')==run for r in rows))
assert len(starts)==1 and run and len(ids)>=2 and counts[0]>=2
assert all(p['run']==run for p in polls)
assert out['status'] in ('ok','succeeded')
assert s['updateRestartMode']=='auto-auth' and s['installedVersion']!=s['candidate']['version']
assert v.get('runningVersion')==s['installedVersion'] and v.get('versionMatch') and v.get('coreReady')
assert any(r.get('method')=='update.run' and r.get('run')==run and r['event']=='reply' for r in rows)
assert any(r.get('terminal') and r.get('run')==run for r in rows)
