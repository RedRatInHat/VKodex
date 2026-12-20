import { randomUUID } from "node:crypto";
import { permissionTag, type PermissionSelection } from "./application-access.js";
import type { BridgeInput, View } from "./contracts.js";
import { sessionControls, unavailableCommand } from "./session-controls.js";
import { sessionModelPage } from "./session-models.js";

const pages = ["home", "status", "session", "help"] as const;
export type SessionPage = typeof pages[number];

export type SessionRequest =
  | { kind: "page"; page: SessionPage }
  | { kind: "model"; argument: string; button: string | undefined }
  | { kind: "compact"; button: string | undefined }
  | { kind: "prompt" }
  | { kind: "decline"; text: string };

interface SessionMenu {
  readonly application: string;
  readonly prefix: string;
  readonly models: boolean;
  readonly compact: boolean;
  readonly modelListAlias?: boolean;
}

export interface Availability {
  readonly selectable: boolean;
  /** Bind a visible one-shot action to the verified native history. */
  readonly compact: ((token: string) => void) | undefined;
}

/** A session with revision-scoped navigation and journalled one-shot actions.
 * A decoded option is only a lookup key. The native handler must validate its
 * receipt, epoch and live history again before admitting the operation. */
export function sessionKeyboard(menu: SessionMenu, binding: PermissionSelection, window?: string) {
  if (!/^[a-z][a-z0-9_-]{0,47}$/u.test(menu.prefix)) throw Error("Invalid session prefix");
  const prefix = menu.prefix + ":";
  const scope = permissionTag(binding, window);
  // Existing messages retain the original unversioned and windowed encodings.
  const pageScope = scope ? scope.slice(0, 32) : binding.id + ":" + binding.revision;
  const action = (page: SessionPage) => prefix + page + ":" + pageScope;
  const list = prefix + "models:" + (scope?.slice(0, 36) ?? binding.id);
  const back = { label: "Меню задачи", action: action("home") };

  function decode(token: string) {
    if (!token.startsWith(prefix)) return;
    for (const page of pages) if (token === action(page)) return page;
    if (token === list) return "models";
    const match = /^(model|compact):[0-9a-f-]{36}$/u.exec(token.slice(prefix.length));
    if (match) return match[1] === "model" ? "select" : "compact";
  }
  function controls(page: SessionPage, live: Availability | "admission") {
    return sessionControls({
      models: () => menu.models && (live === "admission" || live.selectable),
      home: () => true,
      status: () => true,
      session: () => true,
      help: () => true,
      compact: () => menu.compact && (live === "admission" || !!live.compact),
    }, { application: menu.application, page, modelListAlias: !!menu.modelListAlias });
  }

  const resolve = (input: Pick<BridgeInput, "action" | "text">) => controls("home", "admission").resolve(input, decode);

  // Resolve the UI action before acquiring a live client. Even a recognized
  // token still needs its original binding, history and one-shot proof.
  function request(input: Pick<BridgeInput, "action" | "text">, create?: () => string | undefined): SessionRequest {
    const result = resolve(input);
    const decline = (text: string): SessionRequest => ({ kind: "decline", text });
    if (result?.status === "stale" || (result?.status === "unavailable" && "token" in result))
      return decline("Кнопка недоступна. Открой /menu в этой беседе.");
    if (result?.status === "ready") {
      const token = "token" in result ? result.token : undefined;
      if (result.key === "select" || result.key === "models")
        return { kind: "model", argument: result.argument, button: result.key === "select" ? token : undefined };
      if (result.key === "compact") return { kind: "compact", button: token };
      return { kind: "page", page: result.key };
    }
    if (result?.status === "invalid") {
      if (result.key === "models") return decline("Пришли /models без параметров. Для выбора используй /model <модель>.");
      if (result.key === "select") return decline("Для выбора используй /model <модель>.");
      if (result.key === "compact") return decline("Пришли /compact отдельно, без параметров.");
      return decline("Пришли команду отдельно, без параметров. Открой /help.");
    }
    const verb = input.text.trimStart().split(/\s+/u, 1)[0]!.toLowerCase();
    if (verb === "/new") {
      const command = create?.();
      if (command) return decline("Чтобы создать сессию в этом проекте, отправь " + command + " в личном менеджере.");
    }
    if (result || input.action !== undefined || verb.startsWith("/")) return decline(unavailableCommand(menu.application, verb));
    return { kind: "prompt" };
  }

  return {
    application: menu.application,
    modelsEnabled: menu.models,
    resolve, request,
    page(page: SessionPage, live: Availability) {
      const actions = controls(page, live);
      return {
        help: actions.help,
        render: (text: string) => actions.render(text, (label, key) => {
          if (key === "models") return { label, action: list };
          if (key !== "compact") return { label, action: action(key) };
          if (!live.compact) throw Error("Missing compaction proof");
          const token = prefix + "compact:" + randomUUID();
          live.compact(token);
          return { label, action: token };
        }),
      };
    },
    refresh: (text: string, page: SessionPage): View => ({ text, buttons: [{ label: "Обновить", action: action(page) }] }),
    final: (text: string): View => ({ text, buttons: [{ label: "Меню", action: action("home") }] }),
    back: (text: string): View => ({ text, buttons: [back] }),
    models(provider: string, current: string, models: readonly string[]) {
      if (!menu.models) throw Error("Model selection unavailable");
      const actions: string[] = [];
      const { view } = sessionModelPage(menu.application, { kind: "nextMessage", provider, current, models }, label => {
        const token = prefix + "model:" + randomUUID();
        actions.push(token);
        return { label, action: token };
      }, back);
      return { view, actions };
    },
  };
}
