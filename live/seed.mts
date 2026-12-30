import { refreshPersistedInstalledPluginIndexWithReceipt } from "/opt/oc/repo/src/plugins/installed-plugin-index-store-write.ts";
const v = process.env.PLUGIN_VERSION!;
const installPath = process.env.INSTALL_PATH;
await refreshPersistedInstalledPluginIndexWithReceipt({
  reason: "source-changed", config: {}, env: process.env,
  installRecords: { whatsapp: { source: "npm", spec: `@openclaw/whatsapp@${v}`, resolvedName: "@openclaw/whatsapp", resolvedVersion: v, version: v, ...(installPath ? { installPath } : {}) } as never },
} as never);
console.log("seeded whatsapp", v, installPath ? "with install path" : ""); process.exit(0);
