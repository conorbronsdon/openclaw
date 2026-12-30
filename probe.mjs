import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareSandboxMountSources, closeSkillsWatchers } from "./src/skills/runtime/refresh.ts";
import { resolveSandboxFsPreparation } from "./src/agents/sandbox/fs-paths.ts";
import { createSandboxTestContext } from "./src/agents/sandbox/test-fixtures.ts";

assert.equal(process.platform, "win32");
const canonical = paths => paths.map(p => fs.realpathSync.native(p));
try {
  for (const workspaceAccess of ["none", "rw", "ro"]) {
    const workspaceDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skill-proof-")));
    const skillsWorkspaceDir = path.join(workspaceDir, "materialized");
    fs.mkdirSync(path.join(workspaceDir, ".agents"));
    const sandbox = createSandboxTestContext({
      overrides: { workspaceDir, agentWorkspaceDir: workspaceDir, skillsWorkspaceDir, workspaceAccess },
    });
    const input = {
      workspaceDir, agentWorkspaceDir: workspaceDir, skillsWorkspaceDir,
      workspaceAccess, workdir: sandbox.containerWorkdir,
    };
    const created = await prepareSandboxMountSources(input);
    const { readOnlyWorkspaceSkillMounts } = resolveSandboxFsPreparation({ sandbox, skillUsagePaths: [] });
    const retry = await prepareSandboxMountSources(input);
    const sources = workspaceAccess === "ro" ? [] : [
      path.join(workspaceDir, "skills"),
      path.join(workspaceDir, ".agents", "skills"),
      ...(workspaceAccess === "rw" ? [path.join(skillsWorkspaceDir, "skills")] : []),
    ];
    assert.deepEqual(canonical(created), canonical(workspaceAccess === "rw" ? [...sources, skillsWorkspaceDir] : sources));
    assert.deepEqual(canonical(readOnlyWorkspaceSkillMounts.map(m => m.hostPath)), canonical(sources));
    assert.deepEqual(retry, []);
    console.log(JSON.stringify({workspaceAccess, created: canonical(created).map(p => path.relative(fs.realpathSync.native(workspaceDir), p)),
      overlays: readOnlyWorkspaceSkillMounts.map(m => m.containerPath), retry}));
  }
} finally {
  await closeSkillsWatchers();
}
