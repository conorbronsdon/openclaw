import { afterEach, expect, it, vi } from "vitest";
import { clearAgentHarnesses, registerAgentHarness } from "../../agents/harness/registry.js";
import type { AgentHarness } from "../../agents/harness/types.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.js";
import { createOperatorRecoveryFixture } from "../../gateway/operator-run-recovery.test-support.js";
import {
  createCronFixture,
  SESSION,
  SESSION_ID,
  stateDir,
} from "../../gateway/server-methods/requester-cron-authority.test-support.js";
import { connectUserModelAccount } from "../../state/user-model-accounts.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { createGatewaySchedulerClock } from "../../test-utils/gateway-scheduler-clock.js";
import type { CronManualRunRequester } from "../types.js";
import {
  createControlUiDevice,
  installOperatorRunFixture,
} from "./run.authority-fixture.test-support.js";
import { prepareAuthorityConfig } from "./run.authority.test-support.js";
import { createOperatorContinuationService } from "./run.operator-continuation.test-support.js";
import {
  loadRunCronIsolatedAgentTurn,
  resolveSessionAuthSelectionMock,
  runEmbeddedAgentMock,
} from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();
const { resolveSessionAuthSelection } = await vi.importActual<
  typeof import("../../agents/auth-profiles/session-override.js")
>("../../agents/auth-profiles/session-override.js");
const alice = () => ensureProfileForEmail("alice@example.test").id;
const bob = () => ensureProfileForEmail("bob@example.test").id;
const accountOf = (owner: string) =>
  connectUserModelAccount({
    ownerProfileId: owner,
    credential: { type: "api_key", provider: "openai", key: "synthetic-key" },
    assertCurrent() {},
  }).authProfileId;

await installOperatorRunFixture(() => ({ type: "human", source: "profile", id: alice() }));

afterEach(clearAgentHarnesses);

it.each([
  { name: "the owner's account from the authorizing chat", runsAs: alice, used: true },
  {
    name: "the owner's account after the owner saved it on the Automations page",
    runsAs: alice,
    pageSignIn: true,
    used: true,
  },
  {
    name: "another person's account on the authorizing chat",
    runsAs: alice,
    chatAccount: bob,
    used: false,
  },
  { name: "a sign-in by someone other than the owner", runsAs: bob, used: false },
  {
    name: "the owner's account, started by its owner",
    runsAs: alice,
    startedBy: (): CronManualRunRequester => ({ admin: false, profileId: alice() }),
    used: true,
  },
  {
    name: "the owner's account, started by an administrator",
    runsAs: alice,
    startedBy: (): CronManualRunRequester => ({ admin: true, profileId: "administrator" }),
    used: true,
  },
  {
    name: "the owner's account, started by a teammate",
    runsAs: alice,
    startedBy: (): CronManualRunRequester => ({ admin: false, profileId: bob() }),
    used: "refused",
  },
  {
    name: "the owner's account, started without a requester",
    runsAs: alice,
    startedBy: () => undefined,
    used: "refused",
  },
])(
  "own-session app automation with $name: used=$used",
  async ({ runsAs, chatAccount = alice, pageSignIn = false, startedBy, used }) => {
    const profileId = accountOf(chatAccount());
    const config = await prepareAuthorityConfig({
      agents: {
        defaults: {
          skipBootstrap: true,
          workspace: stateDir,
          model: "openai/gpt-4.1",
          models: { "openai/gpt-4.1": { agentRuntime: { id: "codex" } } },
        },
        entries: { main: { workspace: stateDir } },
      },
    });
    registerAgentHarness({
      id: "codex",
      label: "Codex",
      supports: () => ({ supported: true, priority: 100 }),
      runAttempt: async () => {
        throw new Error("The runner is mocked");
      },
    } satisfies AgentHarness);
    const { context } = createCronFixture(undefined, config);
    context.resolveGatewayContext = () => context;
    const owner = alice();
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    const { snapshot } = await createOperatorRecoveryFixture({
      stateDir,
      context,
      config,
      profileId: runsAs(),
      sessionKey: SESSION,
      sessionId: SESSION_ID,
      device: createControlUiDevice(),
    });
    replaceSessionEntrySync(
      { sessionKey: SESSION },
      {
        sessionId: SESSION_ID,
        updatedAt: Date.now(),
        authProfileOverride: profileId,
        authProfileOverrideSource: "user-link",
        createdActor: { type: "human", source: "profile", id: owner },
      },
    );
    const added = await context.cron.add(
      {
        name: "Morning calendar",
        enabled: true,
        agentId: "main",
        schedule: { kind: "every", everyMs: 180_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        owner: { agentId: "main", sessionKey: SESSION, accountId: "default" },
        payload: { kind: "agentTurn", message: "Read my calendar", toolsAllow: ["read"] },
        delivery: { mode: "none" },
      },
      {
        createdActor: { type: "human", source: "profile", id: owner },
        operatorSource: pageSignIn
          ? { version: 1, kind: "gateway", agentId: "main", sourceRunId: "page-save", snapshot }
          : { version: 1, agentId: "main", sessionKey: SESSION, sourceRunId: "chat", snapshot },
        sourceConversation: { sessionKey: SESSION, sessionId: SESSION_ID },
        scheduledToolPolicy: {
          version: 1,
          mode: "account",
          ownerSessionKey: SESSION,
          ownerAccountId: "default",
        },
        captureRuntimeAuthority: () => ({
          version: 1,
          runtimeId: "codex",
          namespace: "codex.apps",
          payload: { account: profileId },
        }),
      },
    );
    const job = "job" in added ? added.job : added;
    expect(job.operatorSource?.source.snapshot.profileId).toBe(runsAs());
    expect(job.runtimeAuthority).toBeDefined();
    context.cron.stop();

    resolveSessionAuthSelectionMock.mockImplementation(resolveSessionAuthSelection);
    runEmbeddedAgentMock.mockResolvedValue({
      payloads: [{ text: "Calendar read" }],
      meta: { agentMeta: {} },
    });
    const events: unknown[] = [];
    const clock = createGatewaySchedulerClock(Date.now());
    const { cron } = createOperatorContinuationService({
      config,
      stateDir,
      clock: clock.clock,
      resolveGatewayContext: () => context,
      runIsolated: runCronIsolatedAgentTurn,
      onEvent: (event) => events.push(event),
    });
    try {
      await cron.start();
      if (startedBy) {
        const requester = startedBy();
        const queued = await cron.enqueueRun(
          job.id,
          "force",
          requester ? { requester } : undefined,
        );
        expect(queued).toMatchObject({ enqueued: true });
        await cron.waitForManualRun("runId" in queued ? queued.runId : "", 60_000);
      } else {
        await cron.run(job.id, "force");
      }
      await cron.waitForIdle();
    } finally {
      cron.stop();
      await cron.waitForIdle();
    }
    if (used === "refused") {
      expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
      expect(JSON.stringify(events)).toContain(
        "This automation runs on its owner's personal account.",
      );
      return;
    }
    expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
    expect(runEmbeddedAgentMock.mock.lastCall?.[0]?.authProfileId).toBe(
      used ? profileId : undefined,
    );
  },
);
