import { refreshPersistedInstalledPluginIndexWithReceipt } from "/opt/oc/repo/src/plugins/installed-plugin-index-store-write.ts";
const v = process.env.PLUGIN_VERSION!;
await refreshPersistedInstalledPluginIndexWithReceipt({
  reason: "source-changed", config: {}, env: process.env,
  installRecords: { whatsapp: { source: "npm", spec: `@openclaw/whatsapp@${v}`, resolvedName: "@openclaw/whatsapp", resolvedVersion: v, version: v } as never },
} as never);
console.log("seeded whatsapp", v); process.exit(0);
