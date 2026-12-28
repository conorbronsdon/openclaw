import { createMemo, For, Show } from "solid-js";
import { readMessageWorkContext } from "../../../../../src/chat/work-context.js";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatMessageMetadataEnglish } from "../../../i18n/locales/en-chat-message-metadata.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { isUiGlobalSessionKey } from "../../../lib/sessions/session-key.ts";
import { isPendingInputMessage } from "../chat-thread-item-identity.ts";

registerEnglishCatalog(registerChatMessageMetadataEnglish);

const fields = ["title", "page", "agentId", "workspace", "file", "selection"] as const;

export function visibleMessageContext(
  message: unknown,
  contextVisibility?: "references" | "hidden",
): ReturnType<typeof readMessageWorkContext> {
  if (contextVisibility === "hidden") {
    return undefined;
  }
  const context = readMessageWorkContext(message);
  if (!context || !contextVisibility) {
    return context;
  }
  const { page, title, detail, sessionKey, sessionId } = context.snapshot;
  if (!detail?.cardId?.trim() && !detail?.cardIds?.trim() && !detail?.questionId?.trim()) {
    return undefined;
  }
  return { snapshot: { page, detail, title: sessionKey || sessionId ? undefined : title } };
}

export function MessageWorkContext(props: {
  message: unknown;
  sessionKey?: string;
  agentId?: string;
  contextVisibility?: "references" | "hidden";
}) {
  const app = useOptionalApplication();
  const attached = createMemo(() => visibleMessageContext(props.message, props.contextVisibility));
  const snapshot = () => attached()!.snapshot;
  function openReference(event: MouseEvent) {
    const target = event.currentTarget;
    if (
      !(target instanceof HTMLElement) ||
      target.closest("details")?.open ||
      target.closest("[data-dashboard-dock]") ||
      isPendingInputMessage(props.message)
    ) {
      return;
    }
    const { page, detail } = snapshot();
    const { agentId, sessionKey } = props;
    if (!app || !sessionKey || !detail || !page.startsWith("panel:")) {
      return;
    }
    if (isUiGlobalSessionKey(sessionKey) && (!agentId || target.closest("openclaw-home-session"))) {
      return;
    }
    const panel = app.plugins
      .registrations("panels")
      .find((entry) => `panel:${JSON.stringify([entry.key, detail]).length}:${entry.key}` === page);
    if (!panel || panel.signal.aborted) {
      return;
    }
    try {
      const handled: unknown = panel.value.openReference?.({
        sessionKey,
        agentId,
        detail,
      });
      if (handled === true) {
        event.preventDefault();
      } else if (handled) {
        void Promise.resolve(handled).catch((error: unknown) =>
          app.plugins.reportError(panel.pluginId, error),
        );
      }
    } catch (error) {
      app.plugins.reportError(panel.pluginId, error);
    }
  }
  return (
    <Show when={attached()}>
      <details class="chat-context-attachment">
        <summary class="chat-context-attachment__summary" onClick={openReference}>
          <span aria-hidden="true">
            <Icon name="layers" />
          </span>
          {snapshot().title || t("chat.messages.attachedContext.label")}
          <span class="chat-context-attachment__chevron" aria-hidden="true">
            <Icon name="chevronRight" />
          </span>
        </summary>
        <div class="chat-context-attachment__body">
          <p>{t("chat.messages.attachedContext.captured")}</p>
          <dl>
            <For each={fields}>
              {(field) => (
                <Show when={snapshot()[field]}>
                  <dt>{t(`chat.messages.attachedContext.${field}`)}</dt>
                  <dd>{snapshot()[field]}</dd>
                </Show>
              )}
            </For>
          </dl>
          <details class="chat-context-attachment__technical">
            <summary>{t("chat.messages.attachedContext.technical")}</summary>
            <pre>{JSON.stringify(snapshot(), null, 2)}</pre>
          </details>
          <p>{t("chat.messages.attachedContext.reference")}</p>
        </div>
      </details>
    </Show>
  );
}
