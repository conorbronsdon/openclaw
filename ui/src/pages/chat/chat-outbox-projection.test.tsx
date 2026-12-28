/* @vitest-environment jsdom */
import { expect, it, onTestFinished, vi } from "vitest";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { projectChatOutboxItem } from "./chat-outbox-owner.projection.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { createTestPageState } from "./chat-page-state.test-support.ts";
import { keepVolatileQueuedMessage } from "./chat-queue.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

useChatSendBrowserFixture();

it("publishes queue transitions without a redraw callback and preserves synchronous reads", () => {
  const host = createTestPageState(makeChatHost({ requestHandlers: {} }));
  const owner = chatOutboxOwner(host);
  onTestFinished(owner.subscribe(host));
  const read = vi.fn(() =>
    host.chatQueue.map((item) => `${item.text}: ${item.sendState}`).join(";"),
  );
  const view = mountSolid(() => <output>{read()}</output>);
  onTestFinished(view.unmount);
  const initialReads = read.mock.calls.length;

  owner.syncHost(host);
  flush();
  expect(read).toHaveBeenCalledTimes(initialReads);

  keepVolatileQueuedMessage(host, host.sessionKey, {
    id: "queued-input",
    text: "Keep this input",
    createdAt: 1,
    sendState: "held",
  });
  const held = host.chatQueue[0];
  expect(held?.sendState).toBe("held");
  flush();
  expect(view.container.textContent).toBe("Keep this input: held");
  expect(host.chatQueue[0]).toBe(held);

  owner.change(host, "queued-input", (item) => ({ ...item, sendState: "failed" }));
  expect(host.chatQueue[0]?.sendState).toBe("failed");
  flush();
  expect(view.container.textContent).toBe("Keep this input: failed");

  owner.remove(host, "queued-input");
  expect(host.chatQueue).toEqual([]);
  flush();
  expect(view.container.textContent).toBe("");

  keepVolatileQueuedMessage(host, host.sessionKey, {
    id: "previous-gateway-input",
    text: "Previous Gateway input",
    createdAt: 2,
    sendState: "held",
  });
  flush();
  expect(view.container.textContent).toBe("Previous Gateway input: held");
  host.settings.gatewayUrl = "https://replacement.example";
  chatOutboxOwner(host).syncHost(host);
  expect(host.chatQueue).toEqual([]);
  flush();
  expect(view.container.textContent).toBe("");
});

it("keeps durable values and overlays only local attachments and valid attempt timing", () => {
  const durable: ChatQueueItem = Object.freeze({
    id: "queued-input",
    text: "New saved text",
    createdAt: 1,
    sendAttempts: 1,
    attachments: [{ id: "saved-file", fileName: "saved.txt", mimeType: "text/plain" }],
  });
  const local: ChatQueueItem = {
    ...durable,
    text: "Older local text",
    attachments: [
      { id: "saved-file", mimeType: "text/plain", dataUrl: "data:text/plain,contents" },
      { id: "other-file", mimeType: "text/plain", fileName: "other.txt" },
    ],
    sendSubmittedAtMs: 10,
    sendRequestStartedAtMs: 20,
  };
  const projected = projectChatOutboxItem(durable, local);
  expect(projected).not.toBe(durable);
  expect(projected).toMatchObject({
    text: "New saved text",
    sendSubmittedAtMs: 10,
    sendRequestStartedAtMs: 20,
    attachments: [{ id: "saved-file", fileName: "saved.txt", dataUrl: "data:text/plain,contents" }],
  });
  expect(projected.attachments).toHaveLength(1);
  expect(durable.attachments?.[0]).not.toHaveProperty("dataUrl");
  expect(durable).not.toHaveProperty("sendSubmittedAtMs");
  expect(durable).not.toHaveProperty("sendRequestStartedAtMs");

  const staleAttempt = { ...local, attachments: undefined, sendAttempts: 0 };
  const submitted = projectChatOutboxItem(durable, staleAttempt);
  expect(submitted).not.toBe(durable);
  expect(submitted.sendSubmittedAtMs).toBe(10);
  expect(submitted.sendRequestStartedAtMs).toBeUndefined();
  expect(projectChatOutboxItem(durable, { ...staleAttempt, sendSubmittedAtMs: undefined })).toBe(
    durable,
  );
  expect(projectChatOutboxItem(durable, { ...durable, attachments: undefined })).toBe(durable);
});
