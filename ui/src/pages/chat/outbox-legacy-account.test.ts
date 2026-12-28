/* @vitest-environment jsdom */
import { assert, beforeEach, expect, it, vi } from "vitest";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import * as durableStore from "../../lib/chat/composer-draft-store.runtime.ts";
import {
  captureChatOutboxRecoveryDestination as destinationFor,
  restoreChatOutboxRecovery as restore,
} from "../../lib/chat/outbox-recovery-mutations.runtime.ts";
import { readChatOutboxRecovery as recovery } from "../../lib/chat/outbox-recovery.ts";
import {
  INTERRUPTED_SETTINGS_WAIT_ERROR,
  normalizeStoredQueueItem,
} from "../../lib/chat/outbox-store-codec.ts";
import { listStoredChatOutboxes as outboxes } from "../../lib/chat/outbox-store-projection.ts";
import {
  captureChatOutboxAdmission as capture,
  readRetiredOutboxFailureRuns,
  readStoredOutboxStore,
  storageTargetForComposer,
  storageTargetForGateway,
  storedChatOutboxScopeKey,
  subscribeStoredChatOutboxChanges,
  writeStoredOutboxStore,
} from "../../lib/chat/outbox-store.ts";
import { useMockCleanup } from "../../test-helpers/mock-cleanup.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { makeChatHost, requestCalls } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { removeQueuedMessage } from "./chat-queue.ts";
import {
  resumeChatQueue,
  resumeStoredChatOutboxes as resume,
  retryQueuedChatMessage as retry,
} from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import {
  loadChatComposerState,
  persistChatComposerState as persist,
} from "./composer-draft-storage.ts";
import { ChatComposerPersistence } from "./composer-persistence.ts";
import {
  admitStoredChatComposerQueueItemResult as admit,
  updateStoredChatComposerQueueItems,
} from "./composer-queue-persistence.ts";

beforeEach(() => vi.stubGlobal("sessionStorage", createStorageMock()));
useMockCleanup({ unstubGlobals: true });
const legacy = { id: "legacy", text: "legacy private input", createdAt: 1 };
function fixture(requestHandlers: Record<string, unknown> = {}) {
  const host = makeChatHost({
    settings: { gatewayUrl: "wss://gateway.example" },
    agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [] },
    sessionKey: "agent:main:shared",
    chatMessage: "",
    requestHandlers,
  });
  let account = "account-a";
  Object.defineProperty(host.client, "recoveryScope", { get: () => account });
  return {
    host,
    switchAccount: (next = "account-b") => {
      account = next;
    },
  };
}
function seedUnowned(host: ReturnType<typeof fixture>["host"], account?: string) {
  const key = storageTargetForGateway(host.settings.gatewayUrl, account).key;
  const raw = JSON.stringify({
    version: 4,
    gatewayOwner: host.settings.gatewayUrl,
    recovery: {},
    sessions: {
      [storedChatOutboxScopeKey({ sessionKey: host.sessionKey })]: {
        draft: "legacy draft",
        queue: [legacy],
        updatedAt: 1,
      },
    },
  });
  sessionStorage.setItem(key, raw);
  return { key, raw };
}

it.each(["recovery", "direct"])(
  "stamps %s admission before a subscriber replaces its account",
  async (mode) => {
    const { host, switchAccount } = fixture();
    const captured = capture(host, host.sessionKey);
    if (mode === "recovery") {
      const source = seedUnowned(host);
      await resume(host);
      expect(outboxes(host)).toEqual([]);
      expect(loadChatComposerState(host, host.sessionKey).snapshot).toBeNull();
      expect(recovery(host).entries).toMatchObject([
        { session: { draft: "legacy draft", queue: [{ id: "legacy" }] } },
      ]);
      expect(sessionStorage.getItem(source.key)).toBe(source.raw);
    }
    const [entry] = recovery(host).entries;
    const destination = destinationFor(host, { sessionKey: host.sessionKey });
    if (mode === "recovery") {
      expect(entry?.session.queue?.[0]?.storageScope).toBeUndefined();
      expect(destination).not.toBeNull();
    }
    let recoveredIds: string[] = [];
    const unsubscribe = subscribeStoredChatOutboxChanges(() => {
      host.chatQueue = loadChatComposerState(host, host.sessionKey).snapshot?.queue ?? [];
      recoveredIds = host.chatQueue.map((item) => item.id);
      switchAccount();
      chatOutboxOwner(host).syncHost(host);
    });
    try {
      expect(
        mode === "recovery"
          ? restore(host, entry!, destination!)
          : admit(host, captured, { id: "fresh", text: "A input", createdAt: 1 }),
      ).toBe(mode === "recovery" ? "restored" : "admitted");
    } finally {
      unsubscribe();
    }
    expect(host.chatQueue).toEqual([]);
    if (mode === "direct") {
      expect(outboxes(fixture().host)[0]?.queue[0]).toMatchObject({
        id: "fresh",
        storageScope: JSON.stringify([host.settings.gatewayUrl, "account-a"]),
      });
      return;
    }
    await resume(host);
    await retry(host, "legacy", { source: "user" });
    expect(requestCalls(host.request, "chat.send")).toEqual([]);
    expect(recovery(host).entries).toEqual([]);
    expect(recoveredIds).toEqual(["legacy"]);
    switchAccount("account-a");
    await resume(host);
    expect(requestCalls(host.request, "chat.send")).toEqual([]);
    expect(host.chatQueue).toMatchObject([
      {
        id: "legacy",
        text: "legacy private input",
        sendState: "failed",
        storageScope: JSON.stringify([host.settings.gatewayUrl, "account-a"]),
      },
    ]);
  },
);

it("never projects or drains unowned rows from an account-qualified bucket", async () => {
  const { host } = fixture();
  const source = seedUnowned(host, "account-a");
  host.chatQueue = [{ ...legacy }];
  await resume(host);
  expect(host.chatQueue).toEqual([]);
  expect(outboxes(host)).toEqual([]);
  expect(requestCalls(host.request, "chat.send")).toEqual([]);
  expect(sessionStorage.getItem(source.key)).toBe(source.raw);
});

it("delivers a stored v4 input that predates failure retirement markers", async () => {
  const { host } = fixture({
    "chat.send": { status: "started", runId: "legacy-run" },
  });
  const target = storageTargetForGateway(host.settings.gatewayUrl, "account-a");
  const scope = capture(host, host.sessionKey).scope;
  sessionStorage.setItem(
    target.key,
    JSON.stringify({
      version: 4,
      gatewayOwner: target.gatewayOwner,
      recovery: {},
      sessions: {
        [storedChatOutboxScopeKey(scope)]: {
          updatedAt: 1,
          queue: [
            {
              ...legacy,
              ...scope,
              storageScope: JSON.stringify([target.gatewayOwner, "account-a"]),
              sendRunId: "legacy-run",
              sendState: "failed",
            },
          ],
        },
      },
    }),
  );
  await resume(host);
  expect(host.chatQueue).toMatchObject([{ id: legacy.id, text: legacy.text, sendState: "failed" }]);
  expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
  const beforePause = host.chatQueue[0]!;
  expect(beforePause.sendPaused).toBeUndefined();
  expect(
    updateStoredChatComposerQueueItems(
      host,
      scope.sessionKey,
      [{ expected: beforePause, next: { ...beforePause, sendPaused: true } }],
      scope.agentId,
    ),
  ).toBe("committed");
  const saved = sessionStorage.getItem(target.key)!;
  expect(JSON.parse(saved)).toMatchObject({
    version: 4,
    sessions: {
      [storedChatOutboxScopeKey(scope)]: {
        queue: [{ id: legacy.id, sendState: "held", sendPaused: "failed" }],
      },
    },
  });
  vi.stubGlobal("sessionStorage", createStorageMock());
  sessionStorage.setItem(target.key, saved);
  const restored = loadChatComposerState(host, host.sessionKey).snapshot!.queue[0]!;
  expect(restored).toMatchObject({
    id: legacy.id,
    text: legacy.text,
    sendRunId: "legacy-run",
    sendState: "failed",
    sendPaused: true,
  });
  expect(
    updateStoredChatComposerQueueItems(
      host,
      scope.sessionKey,
      [{ expected: restored, next: { ...restored, sendPaused: undefined } }],
      scope.agentId,
    ),
  ).toBe("committed");
  await retry(host, legacy.id, { source: "user" });
  expect(requestCalls(host.request, "chat.send")).toEqual([
    ["chat.send", expect.objectContaining({ message: legacy.text }), expect.anything()],
  ]);
});

it.each([
  { state: undefined, restored: undefined, marker: "unset", error: undefined },
  { state: "waiting-idle", restored: "waiting-idle", marker: "waiting-idle", error: undefined },
  {
    state: "waiting-reconnect",
    restored: "waiting-reconnect",
    marker: "waiting-reconnect",
    error: undefined,
  },
  { state: "failed", restored: "failed", marker: "failed", error: "Existing failure" },
  { state: "held", restored: "held", marker: "held", error: "Existing review" },
  {
    state: "waiting-model",
    restored: "failed",
    marker: "failed",
    error: INTERRUPTED_SETTINGS_WAIT_ERROR,
  },
] as const)(
  "writes a paused $state as a compatible hold without losing its logical state",
  ({ state, restored, marker, error }) => {
    const { host } = fixture();
    const captured = capture(host, host.sessionKey);
    const scopeKey = storedChatOutboxScopeKey(captured.scope);
    const target = storageTargetForComposer(host);
    const attachments = [
      {
        id: "notes",
        mimeType: "text/plain",
        fileName: "notes.txt",
        dataUrl: "data:text/plain;base64,bm90ZXM=",
      },
    ];
    const input: ChatQueueItem = {
      id: "paused",
      text: "Keep the meeting notes",
      createdAt: 1,
      orderKey: 4,
      sendRunId: "queued-run",
      sendAttempts: 0,
      sendState: state,
      sendPaused: true,
      sendError: state === "waiting-model" ? undefined : error,
      sessionId: "physical-session",
      routingSessionKey: host.sessionKey,
      replyToId: "previous-message",
      attachments,
    };
    expect(admit(host, captured, input)).toBe("admitted");
    const store = readStoredOutboxStore(sessionStorage, target);
    const row = store.sessions[scopeKey]!.queue![0]!;
    expect(row).toMatchObject({
      id: "paused",
      text: "Keep the meeting notes",
      orderKey: 4,
      sendRunId: "queued-run",
      sendAttempts: 0,
      sendPaused: true,
      sessionId: "physical-session",
      routingSessionKey: host.sessionKey,
      replyToId: "previous-message",
      attachments,
    });
    expect(row.sendState).toBe(restored);
    expect(row.sendError).toBe(error);
    expect(input.sendState).toBe(state);
    store.sessions[scopeKey]!.draft = "A separate draft";
    store.recovery.retained = {
      sourceVersion: 4,
      sourceScopeKey: scopeKey,
      session: { updatedAt: 1, queue: [{ ...row, id: "recovery" }] },
    };
    writeStoredOutboxStore(sessionStorage, target, store);
    const raw = JSON.parse(sessionStorage.getItem(target.key)!);
    expect(raw.sessions[scopeKey]).toMatchObject({
      draft: "A separate draft",
      queue: [{ id: "paused", sendState: "held", sendPaused: marker }],
    });
    expect(raw.recovery.retained.session.queue).toMatchObject([
      { id: "recovery", sendState: "held", sendPaused: marker },
    ]);
    expect(normalizeStoredQueueItem(raw.sessions[scopeKey].queue[0], captured.scope)).toEqual(row);
    expect(row.sendState).toBe(restored);
    expect(row.sendPaused).toBe(true);
    const writes = vi.spyOn(sessionStorage, "setItem");
    const first = recovery(host).entries.find((entry) => entry.id === "retained");
    expect(first).toMatchObject({
      sourceVersion: 4,
      sourceScopeKey: scopeKey,
      session: { queue: [{ id: "recovery", sendPaused: true }] },
    });
    expect(first?.session.queue?.[0]?.sendState).toBe(restored);
    expect(first?.session.queue?.[0]?.sendError).toBe(error);
    expect(recovery(host).entries.find((entry) => entry.id === "retained")).toEqual(first);
    expect(writes).not.toHaveBeenCalled();
  },
);

it.each(["stored", "no-op", "refused", "unreadable"] as const)(
  "verifies conversion of boolean-paused rows before accepting storage (%s)",
  (outcome) => {
    const { host } = fixture();
    const target = storageTargetForComposer(host);
    const scopeKey = storedChatOutboxScopeKey(capture(host, host.sessionKey).scope);
    const raw = JSON.stringify({
      version: 4,
      gatewayOwner: target.gatewayOwner,
      recovery: {
        retained: {
          sourceVersion: 4,
          sourceScopeKey: scopeKey,
          session: {
            updatedAt: 1,
            queue: [{ ...legacy, id: "recovery", sendState: "waiting-idle", sendPaused: true }],
          },
        },
      },
      sessions: {
        [scopeKey]: {
          updatedAt: 1,
          queue: [
            { ...legacy, id: "paused", sendState: "waiting-reconnect", sendPaused: true },
            { ...legacy, id: "ordinary", sendState: "waiting-idle" },
            { ...legacy, id: "review", sendState: "held" },
          ],
        },
      },
    });
    sessionStorage.setItem(target.key, raw);
    const get = sessionStorage.getItem.bind(sessionStorage);
    const set = sessionStorage.setItem.bind(sessionStorage);
    let written = false;
    const reads = vi.spyOn(sessionStorage, "getItem").mockImplementation((key) => {
      if (outcome === "unreadable" && written && key === target.key) {
        throw new DOMException("Storage is unavailable", "SecurityError");
      }
      return get(key);
    });
    const writes = vi.spyOn(sessionStorage, "setItem").mockImplementation((key, value) => {
      if (outcome === "no-op") {
        return;
      }
      if (outcome === "refused") {
        throw new DOMException("Storage is full", "QuotaExceededError");
      }
      set(key, value);
      written = true;
    });
    const notified = vi.fn();
    const unsubscribe = subscribeStoredChatOutboxChanges(notified);
    try {
      if (outcome === "stored") {
        const first = readStoredOutboxStore(sessionStorage, target);
        expect(first.sessions[scopeKey]?.queue).toMatchObject([
          { id: "paused", sendState: "waiting-reconnect", sendPaused: true },
          { id: "ordinary", sendState: "waiting-idle" },
          { id: "review", sendState: "held" },
        ]);
        expect(first.recovery.retained?.session.queue).toMatchObject([
          { id: "recovery", sendState: "waiting-idle", sendPaused: true },
        ]);
        expect(readStoredOutboxStore(sessionStorage, target).recovery).toEqual(first.recovery);
      } else {
        expect(() => readStoredOutboxStore(sessionStorage, target)).toThrow();
      }
      expect(writes).toHaveBeenCalledTimes(1);
      expect(notified).not.toHaveBeenCalled();
      if (outcome === "no-op" || outcome === "refused") {
        expect(get(target.key)).toBe(raw);
      }
    } finally {
      unsubscribe();
      reads.mockRestore();
      writes.mockRestore();
    }
    const recovered = readStoredOutboxStore(sessionStorage, target).sessions[scopeKey]!.queue!;
    expect(recovered[0]).toMatchObject({
      id: "paused",
      sendState: "waiting-reconnect",
      sendPaused: true,
    });
    expect(recovered.slice(1).map((row) => row.sendPaused)).toEqual([undefined, undefined]);
    expect(JSON.parse(sessionStorage.getItem(target.key)!).sessions[scopeKey].queue).toMatchObject([
      { id: "paused", sendState: "held", sendPaused: "waiting-reconnect" },
      { id: "ordinary", sendState: "waiting-idle" },
      { id: "review", sendState: "held" },
    ]);
  },
);

it("keeps recovered paused input behind review after Restore and Resume", async () => {
  const { host } = fixture({ "chat.send": { status: "started", runId: "recovered-run" } });
  const target = storageTargetForComposer(host);
  const scope = capture(host, host.sessionKey).scope;
  const scopeKey = storedChatOutboxScopeKey(scope);
  writeStoredOutboxStore(sessionStorage, target, {
    version: 4,
    gatewayOwner: target.gatewayOwner,
    sessions: {},
    recovery: {
      retained: {
        sourceVersion: 4,
        sourceScopeKey: scopeKey,
        session: {
          updatedAt: 1,
          queue: [
            {
              ...legacy,
              ...scope,
              routingSessionKey: host.sessionKey,
              storageScope: JSON.stringify([target.gatewayOwner, "account-a"]),
              sendState: "waiting-idle",
              sendPaused: true,
              sendAttempts: 0,
              sendRunId: "recovered-run",
            },
          ],
        },
      },
    },
  });
  const [entry] = recovery(host).entries;
  assert(entry);
  expect(entry.session.queue).toMatchObject([
    { id: "legacy", sendState: "waiting-idle", sendPaused: true },
  ]);
  const destination = destinationFor(host, scope);
  assert(destination);
  expect(restore(host, entry, destination)).toBe("restored");
  await resume(host);
  expect(host.chatQueue).toMatchObject([
    { id: "legacy", sendState: "failed", sendPaused: true, sendAttempts: 0 },
  ]);
  expect(requestCalls(host.request, "chat.send")).toEqual([]);
  resumeChatQueue(host);
  await resume(host);
  expect(host.chatQueue).toMatchObject([{ id: "legacy", sendState: "failed" }]);
  expect(host.chatQueue[0]?.sendPaused).toBeUndefined();
  expect(requestCalls(host.request, "chat.send")).toEqual([]);
  await retry(host, "legacy", { source: "user" });
  await resume(host);
  expect(requestCalls(host.request, "chat.send")).toEqual([
    ["chat.send", expect.objectContaining({ message: legacy.text }), expect.anything()],
  ]);
});

it.each([
  { sendState: "held", sendPaused: "sending" },
  { sendState: "held", sendPaused: "waiting-model" },
  { sendState: "held", sendPaused: { state: "waiting-idle" } },
  { sendState: "held", sendPaused: false },
  { sendState: "waiting-idle", sendPaused: "waiting-idle" },
])("does not unlock an invalid pause marker: %j", (stored) => {
  const row = normalizeStoredQueueItem({ ...legacy, ...stored });
  expect(row).toMatchObject({ id: "legacy", sendState: "held" });
  expect(row?.sendPaused).toBeUndefined();
});

it("keeps destination review stricter than a valid pause marker", () => {
  const row = normalizeStoredQueueItem(
    {
      ...legacy,
      sendState: "held",
      sendPaused: "waiting-idle",
      routingSessionKey: "agent:other:chat",
    },
    { sessionKey: "agent:main:chat", agentId: "main" },
  );
  expect(row).toMatchObject({
    sendState: "held",
    sendPaused: true,
    routingSessionKey: "agent:other:chat",
    sendError: expect.any(String),
  });
});

it("keeps a rejected send's discarded failure retired across 21 distinct chats", async () => {
  const { host, switchAccount } = fixture({
    "chat.send": () => {
      throw new GatewayRequestError({ code: "INVALID_REQUEST", message: "Synthetic rejection" });
    },
  });
  for (let i = 0; i < 21; i++) {
    host.sessionKey = "agent:main:retire-" + i;
    host.chatRunError = { runId: "failed-" + i, summary: "The reply failed." };
    host.chatMessage = "A new request";
    await handleSendChat(host);
    const rejected = host.chatQueue[0];
    assert(rejected);
    expect(rejected).toMatchObject({ sendState: "failed", supersededFailureRunId: "failed-" + i });
    expect(removeQueuedMessage(host, rejected.id, { discard: true })).toBe("removed");
  }
  expect(requestCalls(host.request, "chat.send")).toHaveLength(21);
  const { host: reopened } = fixture();
  reopened.sessionKey = "agent:main:retire-0";
  const scope = capture(reopened, reopened.sessionKey).scope;
  expect(readRetiredOutboxFailureRuns(reopened, scope)).toEqual(["failed-0"]);
  switchAccount("account-b");
  expect(readRetiredOutboxFailureRuns(host, scope)).toEqual([]);
});

it("keeps legacy run IDs and admitted inline facts readable after the queue settles", () => {
  const { host, switchAccount } = fixture();
  const captured = capture(host, host.sessionKey, undefined, [
    "inline-one",
    "inline-two",
    "inline-one",
  ]);
  const target = storageTargetForComposer(host);
  const scopeKey = storedChatOutboxScopeKey(captured.scope);
  const otherKey = storedChatOutboxScopeKey(capture(host, "agent:main:other").scope);
  sessionStorage.setItem(
    target.key,
    JSON.stringify({
      version: 4,
      gatewayOwner: target.gatewayOwner,
      sessions: {},
      recovery: {},
      retiredFailureRuns: {
        [scopeKey]: ["legacy-rich", "inline-one", { runId: "malformed", inline: false }],
        [otherKey]: ["other-rich"],
      },
    }),
  );
  expect(
    admit(host, captured, {
      id: "next",
      text: "Continue the review",
      createdAt: 1,
      sendState: "failed",
      supersededFailureRunId: "inline-one",
    }),
  ).toBe("admitted");
  const expected = [
    "legacy-rich",
    { runId: "inline-one", inline: true },
    { runId: "inline-two", inline: true },
  ];
  const readStoredFacts = () => JSON.parse(sessionStorage.getItem(target.key)!).retiredFailureRuns;
  expect(readStoredFacts()).toEqual({ [scopeKey]: expected, [otherKey]: ["other-rich"] });
  const queued = loadChatComposerState(host, host.sessionKey).snapshot?.queue?.[0];
  assert(queued);
  expect(
    updateStoredChatComposerQueueItems(
      host,
      host.sessionKey,
      [{ expected: queued, next: null }],
      captured.scope.agentId,
      true,
    ),
  ).toBe("committed");
  const reopened = fixture().host;
  expect(loadChatComposerState(reopened, reopened.sessionKey).snapshot?.queue ?? []).toEqual([]);
  expect(readStoredFacts()).toEqual({ [scopeKey]: expected, [otherKey]: ["other-rich"] });
  expect(readRetiredOutboxFailureRuns(reopened, captured.scope)).toEqual(expected);
  switchAccount();
  expect(readRetiredOutboxFailureRuns(host, captured.scope)).toEqual([]);
});

const accountState = (account = "account-a") => ({
  client: { recoveryScope: account, recoveryScopeReady: true },
  connected: true,
  settings: { gatewayUrl: "wss://gateway.example" },
  sessionKey: "agent:main:shared",
  chatMessage: "private draft",
  chatQueue: [],
});
type AccountHost = Parameters<typeof admit>[0] & { sessionKey: string };
const snapshot = (host: AccountHost) => loadChatComposerState(host, host.sessionKey).snapshot;
const item = (id: string, text: string, createdAt = 1) => ({ id, text, createdAt });
const offline = () => ({
  ...accountState(),
  connected: false,
  client: { recoveryScope: "", recoveryScopeReady: false, offlineRecoveryScope: "account-a" },
});

it("never exposes or overwrites another account's text draft and queue", () => {
  const alice = accountState();
  expect(persist(alice)).toBe(true);
  expect(admit(alice, capture(alice, alice.sessionKey), item("alice", "private queued text"))).toBe(
    "admitted",
  );
  const bob = accountState("account-b");
  expect(snapshot(bob)).toBeNull();
  bob.chatMessage = "Bob draft";
  expect(persist(bob)).toBe(true);
  expect(snapshot(alice)).toMatchObject({ draft: "private draft", queue: [{ id: "alice" }] });
});

it("restores account text and attachment drafts before any connection", async () => {
  expect(persist(accountState())).toBe(true);
  const host = {
    ...offline(),
    chatMessage: "",
    chatAttachments: [],
    selectedChatSessionIncognito: false,
  };
  expect(snapshot(host)?.draft).toBe("private draft");
  vi.spyOn(durableStore, "prepareDurableComposerRecovery").mockResolvedValue({
    status: "ready",
    entries: [],
  });
  const read = vi.spyOn(durableStore, "readDurableComposerDraft").mockResolvedValue({
    status: "found",
    draft: {
      text: "attachment draft",
      writeId: "stored-account-a-draft",
      revision: Date.now() + 10,
      attachments: [{ blob: new Blob(["hi"], { type: "text/plain" }), mimeType: "text/plain" }],
    },
  });
  const persistence = new ChatComposerPersistence(() => host);
  persistence.restore();
  persistence.start();
  await vi.dynamicImportSettled();
  await vi.waitFor(() => expect(host.chatMessage).toBe("attachment draft"));
  expect(read).toHaveBeenCalledWith(expect.objectContaining({ recoveryScope: "account-a" }));
  expect(host.chatAttachments).toHaveLength(1);
  persistence.stop();
});

it("keeps offline queue under its captured account through recovery and account replacement", () => {
  const host = offline();
  const captured = capture(host, host.sessionKey);
  expect(admit(host, captured, item("offline", "local"))).toBe("admitted");
  host.connected = true;
  expect(snapshot(host)).toBeNull();
  host.client.recoveryScope = "account-b";
  host.client.recoveryScopeReady = true;
  expect(snapshot(host)).toBeNull();
  expect(admit(host, captured, item("late", "old account", 2))).toBe("storage-failed");
  const owner = chatOutboxOwner(host);
  expect(owner.admit(host, captured, item("late", "old account", 2))).toBe("storage-failed");
  expect(host.chatQueue).toEqual([]);
  expect(owner.allItems(host)).toEqual([]);
  expect(snapshot(accountState())?.queue.map((queued) => queued.id)).toEqual(["offline"]);
});

it("retired offline admission cannot revive drafts or queue from a remembered client", () => {
  const client = new GatewayBrowserClient({
    url: "wss://gateway.example",
    offlineRecoveryScope: "account-a",
  });
  const host = { ...accountState(), connected: false, client };
  expect(persist(host)).toBe(true);
  const captured = capture(host, host.sessionKey);
  client.retireOfflineRecoveryScope();
  expect(snapshot(host)).toBeNull();
  expect(persist(host)).toBe(false);
  expect(admit(host, captured, item("retired", "never send"))).toBe("storage-failed");
  expect(snapshot(accountState())?.draft).toBe("private draft");
});
