import { createSignal, type ComponentProps } from "solid-js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { subagentCompletionMessage } from "../../../../src/shared/subagent-completion.js";
import type { ChatQueueItem, HumanMention } from "../../lib/chat/chat-types.ts";
import { replaceSlashCommands, SLASH_COMMANDS } from "../../lib/chat/commands.ts";
import { readComposerSkillReferences } from "../../lib/chat/skill-references.ts";
import { isApplePlatform } from "../../lib/keyboard-shortcut-contract.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import {
  renderComposerFixture,
  renderComposerInto,
  resetComposerFixture,
} from "./chat-composer.test-support.ts";
import { buildPendingInputQueueItems } from "./chat-pending-inputs.ts";
import { renderChatQueueSolid as ChatQueue } from "./components/chat-composer-queue.tsx";
import "../../test-helpers/load-styles.ts";

vi.mock("../../lib/chat/skill-references.ts", { spy: true });

const historyModifier = isApplePlatform() ? "Meta" : "Control";

function drawQueue(
  editingId: string | null = null,
  overrides: Partial<ComponentProps<typeof ChatQueue>> = {},
) {
  const [editing, setEditing] = createSignal(editingId);
  const onEdit = vi.fn((id: string) => setEditing(id));
  const { container } = mountSolid(() => (
    <ChatQueue
      queue={[
        { id: "first", text: "First queued prompt", createdAt: 1, sendState: "waiting-idle" },
        { id: "second", text: "Second queued prompt", createdAt: 2, sendState: "waiting-idle" },
      ]}
      {...overrides}
      queuedEdit={{ editingId: editing(), onEdit, onCancel: () => setEditing(null) }}
      onQueueRemove={vi.fn()}
    />
  ));
  flush();
  return {
    container,
    onEdit,
    row: container.querySelector<HTMLElement>('[data-chat-queue-item="first"]')!,
    trigger: container.querySelector<HTMLButtonElement>(".chat-queue__more")!,
  };
}

it("keeps a focused draft independent of queued prompts while still announcing new progress", async () => {
  let visits = 0;
  const items = ["first", "second", "third"].map((id, createdAt) => ({
    id,
    text: id,
    createdAt,
    sessionKey: "main",
    sendState: "waiting-idle" as const,
  }));
  const queue = new Proxy(items, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) {
        visits++;
      }
      return Reflect.get(target, key, receiver);
    },
  });
  const { container, props } = renderComposerFixture({ queue, draft: "ab" });
  document.body.append(container);
  onTestFinished(() => resetComposerFixture());
  await expect
    .poll(() => container.querySelectorAll("[data-chat-queue-item]").length)
    .toBe(items.length);
  const input = container.querySelector("textarea")!;
  input.focus();
  input.setSelectionRange(1, 1);
  visits = 0;
  await userEvent.keyboard("x");
  flush();
  expect(props.draft).toBe("axb");
  expect(visits).toBe(0);
  const last = { ...items[2]!, sendState: "sending" as const, sendRunId: "run" };
  const updated = { ...props, queue: [...items.slice(0, 2), last] };
  const announcement = container.querySelector(".agent-chat__run-status-announcement")!;
  renderComposerInto(container, updated);
  expect(announcement.textContent).toBe("Sending message");
  renderComposerInto(container, {
    ...updated,
    runStatus: { phase: "done", sessionKey: "main", runId: "run", occurredAt: 1 },
  });
  expect(announcement.textContent).toBe("Done");
  expect(document.activeElement).toBe(input);
  expect(input.selectionStart).toBe(2);
});

it("retains unchanged row presentation across durable pause refreshes", async () => {
  const originalCommands = [...SLASH_COMMANDS];
  onTestFinished(() => replaceSlashCommands(originalCommands));
  replaceSlashCommands([
    ...originalCommands,
    {
      key: "review-queue",
      name: "review-queue",
      description: "Review queued work",
      source: "skill",
      skillDisplayName: "Queue review",
      skillReferenceable: true,
    },
  ]);
  const preview = (color: string) =>
    `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><path fill="${color}" d="M0 0h1v1H0z"/></svg>`)}`;
  const queue: ChatQueueItem[] = Array.from({ length: 50 }, (_, index) => ({
    id: `queued-${index}`,
    text: `@Alex $review-queue ${index}`,
    createdAt: index + 1,
    sendState: index === 49 ? "failed" : "waiting-idle",
    sender: { id: "alex", name: "Alex" },
    mentions: [{ profileId: "alex", start: 0, end: 5 }],
    attachments:
      index === 0
        ? [{ id: "preview", mimeType: "image/svg+xml", previewUrl: preview("red") }]
        : undefined,
  }));
  const parsed = vi.mocked(readComposerSkillReferences);
  const parserCalls = () =>
    parsed.mock.calls.filter(([raw]) => raw.includes("$review-queue")).length;
  parsed.mockClear();
  const onQueueResume = vi.fn();
  const onQueueRetry = vi.fn();
  const onQueueRemove = vi.fn();
  const onQueueSteer = vi.fn();
  const onQueueEdit = vi.fn();
  const { container, props } = renderComposerFixture({
    queue,
    onQueueResume,
    onQueueRetry,
    onQueueRemove,
    onQueueSteer,
    canAbort: true,
    onAbort: vi.fn(),
    queuedEdit: { editingId: null, onEdit: onQueueEdit, onCancel: vi.fn() },
  });
  document.body.append(container);
  onTestFinished(() => resetComposerFixture());
  const rows = () => Array.from(container.querySelectorAll<HTMLElement>("[data-chat-queue-item]"));
  await expect.poll(() => rows().length).toBe(50);
  expect(container.querySelectorAll(".chat-composer-skill")).toHaveLength(50);
  const originalRows = rows();
  const menuItems = () =>
    container.querySelectorAll('.chat-queue__overflow [role="menuitem"][data-value="edit"]');
  const mountedMenuItems = menuItems().length;
  expect.soft(mountedMenuItems, "unopened queue menus must not construct action items").toBe(0);
  const mountedCalls = parserCalls();
  expect(mountedCalls).toBeGreaterThan(0);
  const controls = () =>
    rows().flatMap((row) =>
      Array.from(
        row.querySelectorAll<HTMLButtonElement>(
          ".chat-queue__steer, .chat-queue__retry, .chat-queue__remove, .chat-queue__more",
        ),
      ),
    );
  const changedControls = (previous: readonly HTMLButtonElement[]) => {
    const next = controls();
    return (
      previous.filter((node, index) => node !== next[index]).length +
      Math.max(0, next.length - previous.length)
    );
  };
  expect(container.querySelectorAll(".chat-queue__steer")).toHaveLength(49);
  expect(container.querySelectorAll(".chat-queue__retry")).toHaveLength(1);
  expect(container.querySelectorAll(".chat-queue__remove")).toHaveLength(50);
  expect(container.querySelectorAll(".chat-queue__more")).toHaveLength(50);
  const beforePause = controls();
  const focusedSteer = originalRows[0]!.querySelector<HTMLButtonElement>(".chat-queue__steer")!;
  focusedSteer.focus();

  const paused = queue.map((item) => ({ ...structuredClone(item), sendPaused: true as const }));
  parsed.mockClear();
  renderComposerInto(container, {
    ...props,
    queue: paused,
    pausedQueueIds: new Set(paused.map((item) => item.id)),
  });
  await expect.element(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
  expect(container.querySelectorAll(".chat-queue__state")).toHaveLength(50);
  rows().forEach((row, index) => expect(row).toBe(originalRows[index]));
  const pauseCalls = parserCalls();
  expect.soft(pauseCalls, "pause-only replacement must not reparse unchanged queue text").toBe(0);
  const pauseControlChanges = changedControls(beforePause);
  expect.soft(pauseControlChanges, "pause must retain still-offered queue controls").toBe(0);
  expect.soft(document.activeElement).toBe(focusedSteer);
  const pausedMenuItems = menuItems().length;
  expect.soft(pausedMenuItems, "pause must leave unopened queue menu bodies unconstructed").toBe(0);

  await page.getByRole("button", { name: "Resume", exact: true }).click();
  expect(onQueueResume).toHaveBeenCalledOnce();
  const beforeResume = controls();
  const focusedRetry = originalRows[49]!.querySelector<HTMLButtonElement>(".chat-queue__retry")!;
  focusedRetry.focus();

  parsed.mockClear();
  renderComposerInto(container, {
    ...props,
    queue: structuredClone(queue),
    pausedQueueIds: new Set(),
  });
  expect(container.querySelector(".chat-queue__paused")).toBeNull();
  const resumeCalls = parserCalls();
  expect.soft(resumeCalls, "resume-only replacement must not reparse unchanged queue text").toBe(0);
  const resumeControlChanges = changedControls(beforeResume);
  expect.soft(resumeControlChanges, "Resume must retain still-offered queue controls").toBe(0);
  expect.soft(document.activeElement).toBe(focusedRetry);
  const resumedMenuItems = menuItems().length;
  expect
    .soft(resumedMenuItems, "Resume must leave unopened queue menu bodies unconstructed")
    .toBe(0);
  console.info(
    "QUEUE_MENU_WORK",
    JSON.stringify({ mountedMenuItems, pausedMenuItems, resumedMenuItems }),
  );

  const menuRow = originalRows[1]!;
  const menuTrigger = menuRow.querySelector<HTMLButtonElement>(".chat-queue__more")!;
  const menuSurface = menuRow.querySelector<HTMLElement>('[role="menu"]')!;
  await page.elementLocator(menuTrigger).click();
  await expect.element(page.elementLocator(menuTrigger)).toHaveAttribute("aria-expanded", "true");
  await expect
    .poll(() => menuRow.querySelector('[role="menuitem"][data-value="edit"]'))
    .not.toBeNull();
  const retainedMenuItem = menuRow.querySelector<HTMLElement>(
    '[role="menuitem"][data-value="edit"]',
  )!;
  await expect.element(page.elementLocator(retainedMenuItem)).toBeVisible();
  expect(retainedMenuItem.textContent).toContain("Edit queued message");
  const firstOpenedMenuItems = menuItems().length;
  expect
    .soft(firstOpenedMenuItems, "opening one menu constructs only that queue menu body")
    .toBe(1);
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => menuSurface.matches(":popover-open")).toBe(false);
  expect(retainedMenuItem.isConnected).toBe(true);
  expect(menuRow.querySelector('[role="menuitem"][data-value="edit"]')).toBe(retainedMenuItem);

  const changed = structuredClone(queue);
  changed[0] = {
    ...changed[0]!,
    text: "@Blair $review-queue revised",
    sender: { id: "blair", name: "Blair" },
    mentions: [{ profileId: "blair", start: 0, end: 6 }],
    attachments: [{ id: "next-preview", mimeType: "image/svg+xml", previewUrl: preview("blue") }],
    sendState: "failed",
    sendError: "Try this input again",
  };
  changed[1] = { ...changed[1]!, text: "Peer revised $review-queue", mentions: [] };
  parsed.mockClear();
  renderComposerInto(container, { ...props, queue: changed });
  await expect
    .poll(() => originalRows[0]!.querySelector(".chat-queue__text")?.textContent)
    .toBe("@Blair Queue review revised");
  expect(originalRows[0]!.querySelector(".chat-queue__mention")?.textContent).toBe("@Blair");
  expect(originalRows[0]!.querySelector(".chat-author-avatar")?.getAttribute("aria-label")).toBe(
    "Blair",
  );
  expect(originalRows[0]!.querySelector(".chat-queue__images")?.getAttribute("src")).toBe(
    preview("blue"),
  );
  expect(originalRows[0]!.querySelector(".chat-queue__error")?.textContent).toContain(
    "Try this input again",
  );
  expect(originalRows[1]!.querySelector(".chat-queue__text")?.textContent).toBe(
    "Peer revised Queue review",
  );
  expect(originalRows[1]!.querySelector(".chat-queue__mention")).toBeNull();
  const changedCalls = parserCalls();
  expect(changedCalls).toBeGreaterThan(0);
  expect
    .soft(changedCalls, "only the two changed queue texts need reparsing")
    .toBeLessThanOrEqual(2);
  renderComposerInto(container, { ...props, queue: changed.toReversed() });
  expect(rows().at(-1)).toBe(originalRows[0]);
  expect(rows().at(-2)).toBe(originalRows[1]);
  expect(menuRow.querySelector('[role="menuitem"][data-value="edit"]')).toBe(retainedMenuItem);
  const nextEdit = vi.fn();
  renderComposerInto(container, {
    ...props,
    queue: changed.toReversed(),
    queuedEdit: {
      editingId: "queued-0",
      editingText: changed[0]!.text,
      onEdit: nextEdit,
      onCancel: vi.fn(),
    },
  });
  await expect.element(page.elementLocator(menuTrigger)).toBeDisabled();
  expect(retainedMenuItem.matches(":disabled")).toBe(true);
  menuTrigger.click();
  expect(menuTrigger.getAttribute("aria-expanded")).toBe("false");
  expect(nextEdit).not.toHaveBeenCalled();
  renderComposerInto(container, {
    ...props,
    queue: changed.toReversed(),
    queuedEdit: { editingId: null, onEdit: nextEdit, onCancel: vi.fn() },
  });
  await expect.element(page.elementLocator(menuTrigger)).toBeEnabled();
  expect(retainedMenuItem.matches(":disabled")).toBe(false);
  await page.elementLocator(menuTrigger).click();
  await expect.element(page.elementLocator(retainedMenuItem)).toBeVisible();
  expect(menuRow.querySelector('[role="menuitem"][data-value="edit"]')).toBe(retainedMenuItem);
  await page.elementLocator(retainedMenuItem).click();
  expect(nextEdit).toHaveBeenCalledExactlyOnceWith("queued-1");
  expect(onQueueEdit).not.toHaveBeenCalled();
  await expect.poll(() => menuSurface.matches(":popover-open")).toBe(false);
  originalRows[0]!.querySelector<HTMLButtonElement>(".chat-queue__retry")!.click();
  originalRows[1]!.querySelector<HTMLButtonElement>(".chat-queue__remove")!.click();
  expect(onQueueRetry).toHaveBeenCalledExactlyOnceWith("queued-0");
  expect(onQueueRemove).toHaveBeenCalledExactlyOnceWith("queued-1");
  const currentSteer = () =>
    originalRows[2]!.querySelector<HTMLButtonElement>(".chat-queue__steer")!;
  const heldSteer = currentSteer();
  const nextSteer = vi.fn();
  const reordered = changed.toReversed();
  heldSteer.focus();
  renderComposerInto(container, {
    ...props,
    queue: reordered,
    onQueueSteer: nextSteer,
    submitDisabledReason: "session history read timed out",
  });
  expect
    .soft(currentSteer(), "a live blocked reason must not replace the offered control")
    .toBe(heldSteer);
  expect.soft(document.activeElement).toBe(heldSteer);
  expect(currentSteer().getAttribute("aria-disabled")).toBe("true");
  currentSteer().click();
  expect(nextSteer).not.toHaveBeenCalled();
  await expect
    .element(page.getByRole("tooltip").getByText("session history read timed out"))
    .toBeVisible();
  renderComposerInto(container, { ...props, queue: reordered, onQueueSteer: nextSteer });
  expect.soft(currentSteer()).toBe(heldSteer);
  expect(currentSteer().hasAttribute("aria-disabled")).toBe(false);
  currentSteer().click();
  expect(nextSteer).toHaveBeenCalledExactlyOnceWith("queued-2");
  expect(onQueueSteer).not.toHaveBeenCalled();

  renderComposerInto(container, { ...props, queue: reordered, canAbort: false });
  expect(container.querySelector(".chat-queue__steer")).toBeNull();
  expect(heldSteer.isConnected).toBe(false);
  expect(originalRows[0]!.querySelector(".chat-queue__retry")).not.toBeNull();
  renderComposerInto(container, {
    ...props,
    queue: reordered.filter((item) => item.id !== "queued-1"),
    canAbort: false,
  });
  expect(originalRows[1]!.isConnected).toBe(false);
  expect(retainedMenuItem.isConnected).toBe(false);
  expect(menuSurface.isConnected).toBe(false);
  expect(rows()).toHaveLength(49);
  console.info(
    "QUEUE_MENU_LIFETIME",
    JSON.stringify({ firstOpenedMenuItems, removedBodyConnected: retainedMenuItem.isConnected }),
  );
  console.info(
    "QUEUE_CONTROL_LIFETIME",
    JSON.stringify({ pauseControlChanges, resumeControlChanges }),
  );
  console.info(
    "QUEUE_ROW_WORK",
    JSON.stringify({ rows: 50, mountedCalls, pauseCalls, resumeCalls, changedCalls }),
  );
});

it("distinguishes stopped messages from later follow-ups as the queue changes", async () => {
  const first = {
    id: "first",
    text: "Earlier follow-up",
    createdAt: 1,
    sendState: "waiting-idle" as const,
  };
  const second = {
    id: "second",
    text: "New follow-up",
    createdAt: 2,
    sendState: "waiting-idle" as const,
  };
  const { container, props } = renderComposerFixture({
    queue: [first],
    pausedQueueIds: new Set([first.id]),
    onQueueResume: vi.fn(),
    onQueueClear: vi.fn(),
  });
  document.body.append(container);
  onTestFinished(() => resetComposerFixture());
  const earlier = page.elementLocator(container).getByText(first.text, { exact: true });
  const row = (id: string) => container.querySelector(`[data-chat-queue-item="${id}"]`);
  const state = (id: string) => row(id)?.querySelector(".chat-queue__state")?.textContent;
  await expect.element(earlier).toBeVisible();
  await expect.poll(() => state(first.id)).toBe("Paused");

  renderComposerInto(container, { ...props, queue: [first, second] });
  await expect.element(page.getByText("1 paused", { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Resume paused", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Clear paused messages", exact: true }))
    .toHaveTextContent("Clear paused");
  expect(state(first.id)).toBe("Paused");
  expect(state(second.id)).toBe("Queued");

  renderComposerInto(container, { ...props, queue: [second] });
  await expect.element(earlier).not.toBeInTheDocument();
  expect(container.querySelector(".chat-queue__paused")).toBeNull();
  expect(state(second.id)).toBeUndefined();

  const attention = (["failed", "held"] as const).map((sendState, index) => ({
    id: sendState,
    text: `Follow-up needing attention ${index}`,
    createdAt: index + 3,
    sendState,
  }));
  const steer = { ...first, id: "steer", text: "Steered follow-up", queueMode: "steer" as const };
  const pausedProps = {
    ...props,
    queue: [second, ...attention, steer],
    pausedQueueIds: new Set([second.id, ...attention.map((item) => item.id), steer.id]),
  };
  renderComposerInto(container, pausedProps);
  await expect.poll(() => state(second.id)).toBe("Paused");
  expect(row("failed")?.querySelector(".chat-queue__badge")?.textContent).toBe("Failed");
  expect(row("held")?.querySelector(".chat-queue__badge")?.textContent).toBe("Needs review");
  expect(row("steer")?.querySelector(".chat-queue__badge")).toBeNull();
  for (const item of pausedProps.queue) {
    expect(state(item.id)).toBe("Paused");
  }

  renderComposerInto(container, { ...pausedProps, offline: true });
  await expect.poll(() => row(second.id)?.textContent).toContain("Waiting for reconnect");
  expect(state(second.id)).toBe("Paused");
});

it("keeps paused messages resumable until the session cannot accept them", async () => {
  const onQueueResume = vi.fn();
  const queue = [
    {
      id: "first",
      text: "Add the open questions.",
      createdAt: 1,
      sendState: "waiting-idle" as const,
    },
  ];
  const { container, props } = renderComposerFixture({
    queue,
    pausedQueueIds: new Set(["first"]),
    canAbort: true,
    onAbort: vi.fn(),
    submitDisabledReason: "session history read timed out",
    onQueueResume,
    onQueueSteer: vi.fn(),
  });
  document.body.append(container);
  onTestFinished(() => resetComposerFixture());
  const resume = page.getByRole("button", { name: "Resume", exact: true });
  await resume.click();
  expect(onQueueResume).toHaveBeenCalledOnce();
  const steer = page.getByRole("button", { name: "Steer queued message", exact: true });
  await expect.element(steer).toBeDisabled();
  steer.element().focus();
  await expect
    .element(page.getByRole("tooltip").getByText("session history read timed out"))
    .toBeVisible();

  renderComposerInto(container, { ...props, connected: false, offline: true });
  await expect.element(page.getByText("Waiting for reconnect", { exact: true })).toBeVisible();
  await resume.click();
  expect(onQueueResume).toHaveBeenCalledTimes(2);

  renderComposerInto(container, {
    ...props,
    canSend: false,
    disabledReason: "Sending is off for this session",
  });
  await expect.element(resume).toBeDisabled();
  await expect
    .poll(() => container.querySelector(".chat-queue__paused-reason")?.textContent)
    .toBe("Sending is off for this session");

  renderComposerInto(container, {
    ...props,
    canSend: false,
    providerPaused: true,
  });
  await expect.element(resume).toBeDisabled();
  await expect
    .element(page.getByText("Review the provider’s findings to resume", { exact: true }))
    .toBeVisible();
});

it("uses the current composer send shortcut when editing a paused queued message", async () => {
  const onEditSubmit = vi.fn();
  const onEditChange = vi.fn();
  const { container, props } = renderComposerFixture({
    sendShortcut: "modifier-enter",
    pausedQueueIds: new Set(["queued"]),
    queue: [{ id: "queued", text: "Queued follow-up", createdAt: 1 }],
    queuedEdit: {
      editingId: "queued",
      editingText: "Queued follow-up",
      onEditChange,
      onEditSubmit,
      onCancel: vi.fn(),
    },
  });
  document.body.append(container);
  onTestFinished(() => resetComposerFixture());
  const editor = page.getByRole("textbox", { name: "Edit queued message", exact: true });
  await expect.element(editor).toHaveFocus();
  await userEvent.keyboard("{Enter}Second line");
  await expect.element(editor).toHaveValue("Queued follow-up\nSecond line");
  expect(onEditChange).toHaveBeenLastCalledWith("Queued follow-up\nSecond line", []);
  expect(onEditSubmit).not.toHaveBeenCalled();

  await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
  await expect.element(editor).toHaveValue("Queued follow-up\nSecond line\n");
  expect(onEditSubmit).not.toHaveBeenCalled();
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  expect(onEditSubmit).toHaveBeenCalledOnce();
  await userEvent.keyboard("{Meta>}{Enter}{/Meta}");
  expect(onEditSubmit).toHaveBeenCalledTimes(2);

  renderComposerInto(container, { ...props, sendShortcut: "enter" });
  await userEvent.keyboard("{Enter}");
  expect(onEditSubmit).toHaveBeenCalledTimes(3);
});

const alex = { profileId: "alex", start: 0, end: 5 };
const undo = () => userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);

async function editQueuedMention() {
  const [draft, setDraft] = createSignal({
    text: "@Alex please review this",
    mentions: [alex] as readonly HumanMention[],
  });
  const onEditChange = vi.fn((text: string, mentions: readonly HumanMention[] = []) =>
    setDraft({ text, mentions }),
  );
  const { container } = mountSolid(() => (
    <ChatQueue
      queue={[{ id: "queued", text: "@Alex please review this", createdAt: 1, mentions: [alex] }]}
      queuedEdit={{
        editingId: "queued",
        editingText: draft().text,
        editingMentions: draft().mentions,
        onEditChange,
        onCancel: vi.fn(),
      }}
      onQueueRemove={vi.fn()}
    />
  ));
  const editor = page.getByRole("textbox", { name: "Edit queued message", exact: true });
  await expect.element(editor).toHaveFocus();
  container.querySelector<HTMLTextAreaElement>(".chat-queue__edit-input")!.setSelectionRange(1, 5);
  return { editor, onEditChange };
}

it("brings back a queued mention when undo restores its deleted name", async () => {
  const { editor, onEditChange } = await editQueuedMention();
  await userEvent.keyboard("{Backspace}");
  await expect.element(editor).toHaveValue("@ please review this");
  expect(onEditChange).toHaveBeenLastCalledWith("@ please review this", []);

  await undo();
  await expect.element(editor).toHaveValue("@Alex please review this");
  expect(onEditChange).toHaveBeenLastCalledWith("@Alex please review this", [alex]);
  await expect.element(page.getByRole("button", { name: "Remove mention" })).toBeVisible();
});

it("restores the mention of the step being undone when the name was pasted back as text", async () => {
  const { editor, onEditChange } = await editQueuedMention();
  await userEvent.copy();
  await userEvent.keyboard("{Backspace}");
  await userEvent.paste();
  await expect.element(editor).toHaveValue("@Alex please review this");
  expect(onEditChange).toHaveBeenLastCalledWith("@Alex please review this", []);

  await undo();
  await expect.element(editor).toHaveValue("@ please review this");
  expect(onEditChange).toHaveBeenLastCalledWith("@ please review this", []);
  await undo();
  await expect.element(editor).toHaveValue("@Alex please review this");
  expect(onEditChange).toHaveBeenLastCalledWith("@Alex please review this", [alex]);
});

describe("queued message action menu", () => {
  it.each(["pointer", "keyboard"] as const)(
    "starts editing with textarea focus through %s selection",
    async (input) => {
      const { row, trigger, onEdit } = drawQueue();
      expect
        .soft(
          row.querySelector('[role="menuitem"][data-value="edit"]'),
          "first open must begin with no constructed queue menu item",
        )
        .toBeNull();
      if (input === "pointer") {
        await page.elementLocator(trigger).click();
      } else {
        trigger.focus();
        await userEvent.keyboard("{ArrowDown}");
      }
      await expect.element(page.elementLocator(trigger)).toHaveAttribute("aria-expanded", "true");
      await expect
        .poll(() => row.querySelector('[role="menuitem"][data-value="edit"]'))
        .not.toBeNull();
      const edit = row.querySelector<HTMLElement>('[role="menuitem"][data-value="edit"]')!;
      await expect.element(page.elementLocator(edit)).toBeVisible();
      await expect.element(page.elementLocator(edit)).toHaveFocus();
      if (input === "pointer") {
        await page.elementLocator(edit).click();
      } else {
        expect(document.activeElement).toBe(edit);
        await userEvent.keyboard("{Enter}");
      }
      await expect.element(page.getByRole("textbox")).toHaveValue("First queued prompt");
      await expect.element(page.getByRole("textbox")).toHaveFocus();
      expect(onEdit).toHaveBeenCalledExactlyOnceWith("first");
      expect(row.hasAttribute("data-edit-keyboard-focus")).toBe(input === "keyboard");
    },
  );

  it("cannot open or activate another row's menu while editing", async () => {
    const { container, trigger, onEdit } = drawQueue("second");
    await expect.element(page.elementLocator(trigger)).toBeDisabled();
    trigger.click();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(onEdit).not.toHaveBeenCalled();
    expect(container.querySelector(".chat-queue__item--editing")).toHaveAttribute(
      "data-chat-queue-item",
      "second",
    );
  });

  it("does not treat a double-click on the menu trigger as a row edit", async () => {
    const { container, trigger, onEdit } = drawQueue();
    await userEvent.dblClick(trigger);
    expect(onEdit).not.toHaveBeenCalled();
    expect(container.querySelector(".chat-queue__edit-input")).toBeNull();
  });
});

it("renders only the human prompt when completion receipts share the server queue", () => {
  const displayQueue = buildPendingInputQueueItems(
    [
      { role: "user", content: "Check the example" },
      subagentCompletionMessage({}, [
        { runId: "child-run", sessionKey: "agent:main:subagent:child" },
      ]),
    ].map((message, index) => ({
      id: `input-${index}`,
      runId: `run-${index}`,
      state: "queued" as const,
      queued: true,
      acceptedAt: index,
      message,
    })),
  );
  const { container } = drawQueue(null, { displayQueue });

  expect(
    Array.from(container.querySelectorAll(".chat-queue__text"), (row) => row.textContent),
  ).toEqual(["Check the example"]);
});

it.each([1, 2].flatMap((count) => [false, true].map((server) => ({ count, server }))))(
  "shows $count annotations (server=$server)",
  ({ count, server }) => {
    const attachments = Array.from({ length: count }, (_, id) => ({
      id: String(id),
      fileName: "selection-comment.txt",
      mimeType: "text/plain",
      selectionAnnotation: { text: "x", comment: "Note", sessionKey: "main", start: 0, end: 1 },
    }));
    const media = attachments.map(({ fileName }) => ({ fileName }));
    const message = { role: "user", content: " \n\t", __openclaw: { media } };
    const { container } = drawQueue(null, {
      queue: [{ id: "annotations", text: " \n\t", createdAt: 1, attachments }],
      displayQueue: server
        ? buildPendingInputQueueItems([
            { id: "input", runId: "run", state: "queued", queued: true, acceptedAt: 1, message },
          ])
        : undefined,
    });
    expect(container.querySelector(".chat-queue__text")?.textContent).toBe(
      count === 1 ? "1 annotation" : "2 annotations",
    );
    expect(container.querySelector(".chat-queue__state")?.textContent ?? null).toBe(
      server ? "Queued" : null,
    );
  },
);
