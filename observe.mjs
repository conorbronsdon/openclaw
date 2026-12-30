// Fork-only observation of two updater RPCs in the disposable upgrade lab.
import { createRequire } from 'node:module';
import { isMainThread } from 'node:worker_threads';
import { appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
if (isMainThread && process.argv.includes('update') && process.env.PROGRESS_PROOF) {
  const emit = (row) => appendFileSync(process.env.PROGRESS_PROOF, JSON.stringify(row) + '\n');
  const fingerprint = id => typeof id === 'string' ? createHash('sha256').update(id).digest('hex') : null;
  const classes = new Set();
  for (const entry of [process.argv[1], join(process.env.PROGRESS_DRIVER, 'package.json')]) {
    try {
      const load = createRequire(entry);
      classes.add(load(join(dirname(load.resolve('ws/package.json')), 'lib/websocket.js')));
    } catch {}
  }
  let count = 0;
  const identities = new WeakMap();
  for (const WS of classes) {
    const original = WS.prototype.send;
    WS.prototype.send = function (data, ...args) {
      const str = typeof data === 'string' ? data : '';
      if (str.includes('"update.run"') || str.includes('"update.runs.get"')) {
        const frame = JSON.parse(str);
        if (frame.type === 'req' && ['update.run','update.runs.get'].includes(frame.method)) {
          if (!identities.has(this)) {
            const socket = process.pid + '-' + (++count);
            const pending = new Map();
            identities.set(this, {socket,pending});
            this.once('close', () => emit({event:'close',socket}));
            this.on('message', raw => {
              if (!pending.size) return;
              let reply;
              try { reply = JSON.parse(raw.toString()); } catch { return; }
              if (reply.type !== 'res' || !pending.has(reply.id)) return;
              const method = pending.get(reply.id);
              pending.delete(reply.id);
              const run = reply.payload?.run;
              emit({event:'reply',socket,method,ok:reply.ok===true,
                run:fingerprint(run?.runId ?? reply.payload?.runId),
                terminal:run?.status==='succeeded'});
            });
          }
          const {socket,pending} = identities.get(this);
          pending.set(frame.id,frame.method);
          emit({event:'sent',socket,method:frame.method,run:fingerprint(frame.params?.runId)});
        }
      }
      return original.call(this, data, ...args);
    };
  }
}
