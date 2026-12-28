/* @vitest-environment jsdom */
import { beforeEach, expect, it, vi } from "vitest";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { listChatOutboxAttention } from "../../lib/chat/outbox-attention.ts";
import * as outboxProjection from "../../lib/chat/outbox-store-projection.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import { useMockCleanup } from "../../test-helpers/mock-cleanup.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { subscribeChatOutboxQueue } from "./chat-outbox-queue.ts";
import { parkedChatQueueRows, setChatQueuePaused } from "./chat-queue-pause.ts";
import { loadChatComposerState } from "./composer-draft-storage.ts";
import {
  admitStoredChatComposerQueueItemResult,
  updateStoredChatComposerQueueItems,
} from "./composer-queue-persistence.ts";

const scope = { sessionKey: "agent:writer:review", agentId: "writer" };
function hostFor(recoveryScope = "owner-a") {
  return {
    settings: { gatewayUrl: "ws://outbox-attention.test" },
    client: { recoveryScope, recoveryScopeReady: true },
    connected: true,
    agentsList: { defaultId: "writer", mainKey: "main", scope: "per-sender" },
    sessionKey: scope.sessionKey,
    chatQueue: [] as ChatQueueItem[],
  };
}
function item(id: string, sendState: ChatQueueItem["sendState"]): ChatQueueItem {
  return {
    id,
    text: "Private message must not be copied to Inbox",
    createdAt: 1,
    ...scope,
    sendRunId: `run-${id}`,
    sendState,
  };
}
function admit(host: ReturnType<typeof hostFor>, row: ChatQueueItem) {
  expect(
    admitStoredChatComposerQueueItemResult(
      host,
      captureChatOutboxAdmission(host, host.sessionKey),
      row,
    ),
  ).toBe("admitted");
}
beforeEach(() => vi.stubGlobal("sessionStorage", createStorageMock()));
useMockCleanup({ unstubGlobals: true });

it("projects only actionable submissions, without message or diagnostic content", () => {
  const host = hostFor();
  for (const state of [
    undefined,
    "waiting-idle",
    "waiting-reconnect",
    "sending",
    "submitting",
    "failed",
    "held",
  ] as const) {
    const row = { ...item(String(state), state), sendError: "private diagnostic" };
    admit(host, row);
  }
  const attention = listChatOutboxAttention(host);
  expect(attention.map((row) => row.id)).toEqual(["failed", "held"]);
  expect(JSON.stringify(attention)).not.toMatch(/Private message|private diagnostic/);
  expect(attention[1]).toMatchObject({ held: true, command: false, ...scope });
  expect(listChatOutboxAttention({ ...host, settings: { gatewayUrl: "ws://other.test" } })).toEqual(
    [],
  );
});

it.each(["selected", "background"])(
  "keeps attention aligned with live delivery in the %s pane",
  (pane) => {
    const host = hostFor();
    const reader = outboxProjection.createStoredChatOutboxReader();
    let summary = reader.read(host);
    const stopReader = reader.subscribe(() => {
      summary = reader.read(host);
    });
    const owner = chatOutboxOwner(host);
    const stop = owner.subscribe(host);
    const other = { ...host, chatQueue: [] as ChatQueueItem[] };
    const stopOther = owner.subscribe(other);
    const sender = pane === "selected" ? host : other;
    const expectAttention = (ids: string[]) => {
      expect(listChatOutboxAttention(host).map((entry) => entry.id)).toEqual(ids);
      expect(summary.attentionCountForSession(scope.sessionKey)).toBe(ids.length);
      expect(summary.sessions).toEqual(
        ids.length ? [{ ...scope, hasComposerDraft: false, outboxAttentionCount: ids.length }] : [],
      );
    };
    const setDelivery = (id: string, sendState: ChatQueueItem["sendState"]) =>
      owner.update(sender, [{ id, update: (current) => ({ ...current, sendState }) }]);
    try {
      const row = item("settings", "waiting-model");
      expect(owner.admit(sender, captureChatOutboxAdmission(sender, scope.sessionKey), row)).toBe(
        "admitted",
      );
      if (pane === "background") {
        sender.sessionKey = "agent:writer:other";
        owner.syncHost(sender);
      }
      expectAttention([]);
      setDelivery(row.id, "failed");
      expectAttention([row.id]);
      setDelivery(row.id, "executing-command");
      expectAttention([]);
      setDelivery(row.id, "held");
      expectAttention([row.id]);
      expect(host.chatQueue).toMatchObject([{ id: row.id, sendState: "held" }]);
      expect(
        outboxProjection.createStoredChatOutboxReader().read(hostFor("owner-b")).sessions,
      ).toEqual([]);
      expect(owner.remove(sender, row.id)).not.toBeNull();
      expect(summary.total).toBe(0);
    } finally {
      stop();
      stopOther();
      stopReader();
    }
  },
);

it.each([
  { count: 1, stored: 1, inFlight: false },
  { count: 50, stored: 50, inFlight: false },
  { count: 3, stored: 0, inFlight: false },
  { count: 3, stored: 2, inFlight: false },
  { count: 3, stored: 3, inFlight: true },
])(
  "publishes final bulk pause state without redundant work ($count rows, stored=$stored, in-flight=$inFlight)",
  ({ count, stored, inFlight }) => {
    const host = hostFor();
    const owner = chatOutboxOwner(host);
    const ids = Array.from({ length: count }, (_, index) => `queued-${index}`);
    const liveId = inFlight ? ids.at(-1) : undefined;
    const updateIds = ids.filter((id) => id !== liveId);
    for (const [index, id] of ids.entries()) {
      const row = item(id, id === liveId ? "sending" : "waiting-idle");
      if (id === liveId) {
        row.sendAttempts = 1;
        row.sessionId = "live-session";
      }
      if (index < stored) {
        admit(host, row);
      } else {
        owner.keep(host, scope, row, true);
      }
    }
    const stop = owner.subscribe(host);
    if (liveId) {
      expect(
        owner.update(host, [
          {
            id: liveId,
            update: (current) => ({ ...current, sendState: "sending" }),
          },
        ]),
      ).not.toBeNull();
      expect(host.chatQueue.find((row) => row.id === liveId)?.sendState).toBe("sending");
    }
    const published = vi.fn(() => [...(parkedChatQueueRows(host) ?? [])]);
    const stopQueue = subscribeChatOutboxQueue(host, published);
    const projectedReads = vi.spyOn(outboxProjection, "listStoredChatOutboxesResult");
    const batchPublications = stored ? 2 + count - stored : count;
    try {
      for (const sendPaused of [true, undefined] as const) {
        published.mockClear();
        projectedReads.mockClear();
        expect(
          owner.update(
            host,
            updateIds.map((id) => ({
              id,
              update: (current: ChatQueueItem) => ({ ...current, sendPaused }),
            })),
          ),
        ).not.toBeNull();
        expect(
          host.chatQueue.map(({ id, sendPaused: paused }) => ({ id, sendPaused: paused })),
        ).toEqual(ids.map((id) => ({ id, sendPaused: id === liveId ? undefined : sendPaused })));
        expect(published).toHaveBeenCalledTimes(batchPublications);
        expect(projectedReads).toHaveBeenCalledTimes(stored ? 2 : 1);
        const settledRows = host.chatQueue;
        const repeated = owner.snapshot(host, scope);
        const changedIdentities = repeated.filter(
          (row, index) => row !== settledRows[index],
        ).length;
        console.info(
          "OUTBOX_ROW_IDENTITY",
          JSON.stringify({
            count,
            stored,
            inFlight,
            paused: sendPaused === true,
            observedRows: repeated.length,
            changedIdentities,
          }),
        );
        expect(repeated).toHaveLength(settledRows.length);
        expect(changedIdentities, "fresh snapshot must retain unchanged row identities").toBe(0);
      }
      published.mockClear();
      expect(setChatQueuePaused(host, true)).toBe(true);
      const stopPublications = batchPublications + (stored === count && !inFlight ? 0 : 1);
      expect(parkedChatQueueRows(host)).toEqual(new Set(updateIds));
      expect(published).toHaveBeenCalledTimes(stopPublications);
      expect(published.mock.results.map((result) => result.value)).toEqual(
        Array.from({ length: stopPublications }, () => updateIds),
      );
      published.mockClear();
      expect(setChatQueuePaused(host, true)).toBe(true);
      expect(published).toHaveBeenCalledExactlyOnceWith();
      expect(parkedChatQueueRows(host)).toEqual(new Set(updateIds));
      published.mockClear();
      expect(setChatQueuePaused(host, false)).toBe(true);
      expect(published).toHaveBeenCalledTimes(batchPublications + 1);
      expect(published.mock.results.at(-1)?.value).toEqual([]);
      expect(parkedChatQueueRows(host)).toBeUndefined();
      if (liveId) {
        expect(host.chatQueue.find((row) => row.id === liveId)).toMatchObject({
          sendState: "sending",
          sendAttempts: 1,
        });
      }
    } finally {
      stopQueue();
      stop();
    }
  },
);

it("retains incidents through failed removal and clears them only after canonical retirement", () => {
  const host = hostFor();
  admit(host, item("review", "failed"));
  const row = loadChatComposerState(host, host.sessionKey).snapshot!.queue[0]!;
  expect(listChatOutboxAttention(host)).toHaveLength(1);
  const write = vi.spyOn(sessionStorage, "setItem").mockImplementation(() => {
    throw new Error("quota");
  });
  const remove = vi.spyOn(sessionStorage, "removeItem").mockImplementation(() => {
    throw new Error("storage unavailable");
  });
  const retire = () =>
    updateStoredChatComposerQueueItems(host, scope.sessionKey, [{ expected: row, next: null }]);
  expect(retire()).toBe("failed");
  expect(listChatOutboxAttention(host)).toHaveLength(1);
  write.mockRestore();
  remove.mockRestore();
  expect(retire()).toBe("committed");
  expect(listChatOutboxAttention(host)).toEqual([]);
});

it("preserves existing attachment ownership and remembered offline access without claiming text isolation", () => {
  const host = hostFor();
  const attachment = {
    ...item("attachment", "failed"),
    attachmentPayload: { key: "payload-a", tabId: "tab-a", recoveryScope: "owner-a" },
    attachments: [{ id: "file", mimeType: "text/plain", fileName: "private.txt" }],
  };
  admit(host, attachment);
  expect(listChatOutboxAttention(host)).toHaveLength(1);
  host.connected = false;
  host.client.recoveryScopeReady = false;
  expect(listChatOutboxAttention(host)).toHaveLength(1);
  expect(listChatOutboxAttention(hostFor("owner-b"))).toEqual([]);
  expect(listChatOutboxAttention({ ...host, client: null })).toEqual([]);
  host.connected = true;
  expect(listChatOutboxAttention(host)).toEqual([]);
});
