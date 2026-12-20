import { randomUUID } from "node:crypto";
import { permissionTag, type PermissionSelection } from "./application-access.js";
import type { BridgeInput, View } from "./contracts.js";
import { sessionControls } from "./session-controls.js";
import { sessionModelPage } from "./session-models.js";

const pages = ["home", "status", "session", "help"] as const;
export type SessionPage = typeof pages[number];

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

  return {
    application: menu.application,
    modelsEnabled: menu.models,
    resolve: (input: Pick<BridgeInput, "action" | "text">) => controls("home", "admission").resolve(input, decode),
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
