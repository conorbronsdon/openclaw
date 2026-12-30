import { loadInstalledPluginIndexInstallRecords } from "/opt/oc/repo/src/plugins/installed-plugin-index-record-reader.ts";
import { hasOfficialPluginVersionCandidates } from "/opt/oc/repo/src/plugins/plugin-version-drift.ts";
import { shouldManageGatewayService } from "/opt/oc/repo/src/commands/doctor-service-repair-policy.ts";
import { gatherDaemonStatus } from "/opt/oc/repo/src/cli/daemon-cli/status.gather.ts";
import { isDefaultInstallIdentity } from "/opt/oc/repo/src/config/paths.ts";
import { readFileSync } from "node:fs";
const label = process.argv[2];
const show = (k: string, v: unknown) => console.log(`diag ${label} ${k}: ${JSON.stringify(v)?.slice(0, 500)}`);
const attempt = async (k: string, f: () => unknown) => { try { show(k, await f()); } catch (e) { show(`${k} threw`, String(e)); } };
const config = JSON.parse(readFileSync(`${process.env.HOME}/.openclaw/openclaw.json`, "utf8"));
show("default install identity", isDefaultInstallIdentity(process.env));
show("plugins config", config.plugins);
await attempt("records", async () => await loadInstalledPluginIndexInstallRecords({ env: process.env }));
await attempt("official candidate", async () => hasOfficialPluginVersionCandidates({ installRecords: await loadInstalledPluginIndexInstallRecords({ env: process.env }), config }));
if (process.argv[3] === "full") {
  await attempt("manages service", () => shouldManageGatewayService());
  await attempt("gather", async () => {
    const s = await gatherDaemonStatus({ rpc: { timeout: "10000", json: true }, probe: true, probeForPluginVersionOnly: true, requireRpc: false, deep: false, allowExecSecretRefs: false, pluginVersionTarget: "restart" } as never) as any;
    return { readiness: s.pluginVersionRestartReadiness, loaded: s.service?.loaded, command: s.service?.command?.programArguments, rpcOk: s.rpc?.ok };
  });
}
process.exit(0);
