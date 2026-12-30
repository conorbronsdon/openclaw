import {DatabaseSync} from 'node:sqlite';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const [root,stage,route] = process.argv.slice(2);
const state = process.env.OPENCLAW_STATE_DIR;
const file = join(state,'state/openclaw.sqlite');
const receipt = {stage,route};
if (existsSync(file)) {
  const db = new DatabaseSync(file,{readOnly:true});
  receipt.schema = db.prepare('pragma user_version').get().user_version;
  db.close();
}
const trial = join(state,'git-install/releases/.trial');
if(existsSync(trial)) receipt.trial = JSON.parse(readFileSync(trial,'utf8')).phase;
receipt.identity = existsSync(join(process.env.OPENCLAW_TEST_WORKSPACE_DIR,'IDENTITY.md'));
writeFileSync(join(root,stage+'-progress.json'),JSON.stringify(receipt));
