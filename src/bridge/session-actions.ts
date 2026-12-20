import type { Button } from "./contracts.js";

export interface SessionAction<Key extends string> {
  readonly key: Key;
  readonly label: string;
  readonly command: string;
  readonly arguments?: "optional" | "required";
  readonly description?: string;
  /** Evaluate against current permissions, never a cached button snapshot.
   * "command" deliberately keeps a valid shortcut out of the keyboard. */
  readonly available: () => boolean | "command";
}

type Resolution<Key extends string> = {
  readonly key: Key;
  readonly argument: string;
  readonly status: "ready" | "unavailable" | "invalid";
};

/** The provider supplies capabilities, the bridge issues VK tokens. Tokens
 * must be resolved in their originating peer and revision before lookup. */
export function sessionActions<const Key extends string>(definitions: readonly SessionAction<Key>[]) {
  const keys = new Map<string, SessionAction<Key>>();
  const verbs = new Map<string, SessionAction<Key>>();
  for (const item of definitions) {
    if (!item.key || !item.label || !/^\/[a-z][a-z0-9_-]*$/u.test(item.command) ||
        keys.has(item.key) || verbs.has(item.command)) throw Error("Invalid or ambiguous session action");
    keys.set(item.key, item);
    verbs.set(item.command, item);
  }
  function command(text: string): Resolution<Key> | undefined {
    const value = text.trim();
    const verb = value.split(/\s+/u, 1)[0]!;
    const item = verbs.get(verb);
    if (!item) return;
    const argument = value.slice(verb.length).trimStart();
    const valid = argument ? !!item.arguments : item.arguments !== "required";
    return { key: item.key, argument, status: !item.available() ? "unavailable" : valid ? "ready" : "invalid" };
  }
  function callback(key: string): Resolution<Key> | undefined {
    const item = keys.get(key);
    if (!item) return;
    return { key: item.key, argument: "", status: item.available() === true ? "ready" : "unavailable" };
  }
  function buttons(issue: (label: string, key: Key) => Button, order?: readonly Key[]): Button[] {
    const items = order ? order.map(key => keys.get(key)!) : definitions;
    return items.flatMap(item => item.available() === true ? [issue(item.label, item.key)] : []);
  }
  function help(): string[] {
    return definitions.flatMap(item => item.available() && item.description ? [item.command + " — " + item.description] : []);
  }
  return { buttons, command, callback, help };
}
