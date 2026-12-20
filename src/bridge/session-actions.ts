export interface SessionAction<Key extends string> {
  readonly key: Key;
  readonly label: string;
  readonly command: string;
  readonly arguments?: "optional" | "required";
  readonly usage?: string;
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
  function permitted(key: string, button: boolean): boolean {
    const access = keys.get(key)?.available();
    return access === true || (!button && access === "command");
  }
  function command(text: string): Resolution<Key> | undefined {
    const value = text.trim();
    const verb = value.split(/\s+/u, 1)[0]!;
    const item = verbs.get(verb);
    if (!item) return;
    const argument = value.slice(verb.length).trimStart();
    const valid = argument ? !!item.arguments : item.arguments !== "required";
    return { key: item.key, argument, status: !permitted(item.key, false) ? "unavailable" : valid ? "ready" : "invalid" };
  }
  function callback(key: string): Resolution<Key> | undefined {
    const item = keys.get(key);
    if (!item) return;
    return { key: item.key, argument: "", status: permitted(item.key, true) ? "ready" : "unavailable" };
  }
  function buttons<T>(issue: (label: string, key: Key, command: string) => T, order?: readonly Key[]): T[] {
    const items = order ? order.map(key => keys.get(key)!) : definitions;
    return items.filter(item => permitted(item.key, true)).map(item => issue(item.label, item.key, item.command));
  }
  function help(): string[] {
    return definitions.flatMap(item => item.description && permitted(item.key, false)
      ? [[item.command, item.usage].filter(Boolean).join(" ") + " — " + item.description] : []);
  }
  return { buttons, command, callback, permitted, help };
}
