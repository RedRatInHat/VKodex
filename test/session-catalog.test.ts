import { strict as assert } from "node:assert";
import { test } from "node:test";
import { managerButtons, managerControl } from "../src/bridge/manager-buttons.js";
import { sessionCatalog, type CatalogEntry } from "../src/bridge/session-catalog.js";
import { sessionManager } from "../src/bridge/session-manager.js";

const picker = sessionCatalog({ name: "One", command: "/one", prefix: "a" });
const second = sessionCatalog({ name: "Two", command: "/two", prefix: "b" });

test("bind buttons describe the full grant for every provider", () => {
  for (const catalog of [picker, second]) {
    const manager = sessionManager(catalog.controls, { getValue: () => null, setValue() {} },
      { ownerId: 42, groupId: 1 }, Date.now);
    for (const [models, files, compact, label] of [
      [false, false, false, "Подключить обычный текст"],
      [true, false, false, "Текст и модели"],
      [false, true, false, "Текст и файлы"],
      [false, false, true, "Текст и сжатие"],
      [true, true, false, "Текст, модели, файлы"],
      [false, true, true, "Текст, файлы, сжатие"],
      [true, false, true, "Текст, модели, сжатие"],
      [true, true, true, "Текст, модели, файлы, сжатие"],
    ] as const) {
      const view = manager.view("join", { kind: "bind", features: { models, files, compact } }, "session");
      assert.deepEqual(view.buttons?.map(b => b.label), [label]);
    }
  }
});

test("the shared session manager separates recovery, creation and connection controls by current evidence", () => {
  const values = new Map<string, unknown>();
  const access = { ownerId: 42, groupId: 1 };
  const build = () => sessionManager(picker.controls, {
    getValue: <T>(key: string) => values.get(key) as T ?? null,
    setValue(key, value) { values.set(key, value); },
  }, access, () => 5);
  const controls = build();
  const binding = { id: "session", revision: 4, internal: "private" };
  const op = { bindingId: binding.id, generation: 4, revision: 7, id: "request", prompt: "private" };
  const creation = { epoch: "epoch", previous: "old", pending: true, preview: true };
  const scope = { destination: "one", bindingId: binding.id, generation: 4, controlRevision: "rev" };
  const resolve = (action: string) => build().resolve(managerControl({
    peerId: 42, senderId: 42, eventId: "callback:test", action, text: "",
  }, access), scope);
  const home = controls.view("home", {
    kind: "active", binding, recovery: { kind: "delivery", op }, creation, disconnect: true,
  }, "one", "rev");
  const receipts = home.buttons!.map(button => resolve(button.action));
  assert.deepEqual(receipts.map(r => r.kind), ["check", "wait", "warn", "new-check", "disconnect"]);
  assert.deepEqual(receipts[3]!.creation, { epoch: "epoch", previous: "old" });
  assert.equal(receipts[0]!.operation, op.id);
  assert.equal(receipts[0]!.revision, 7);
  assert.doesNotMatch(JSON.stringify([home, ...values.values()]), /private/u);
  const issued = values.size;
  assert.throws(() => controls.view("stale", { kind: "active", binding, disconnect: true, creation,
    recovery: { kind: "compact", op: { ...op, generation: 3 } } }, "one", "rev"));
  assert.equal(values.size, issued);

  const compact = controls.view("confirm", { kind: "review", recovery: { kind: "compact", op }, confirm: true }, "one", "rev");
  assert.deepEqual(compact.buttons!.map(button => resolve(button.action).kind), ["compact-release"]);
  const create = controls.view("confirm", { kind: "active", binding, creation: { ...creation, pending: false } }, "one", "rev");
  assert.deepEqual(create.buttons!.map(button => resolve(button.action).kind), ["new-confirm"]);
  const child = { ...entry(1), shortId: "Sandbox" };
  const approved = { ...creation, pending: false, created: picker.sessionLink(child, [child]) };
  const result = controls.view("created", { kind: "active", binding, creation: approved }, "one", "rev");
  const jump = result.buttons!.find(button => button.label === "Открыть созданную");
  assert.ok(jump);
  assert.deepEqual(picker.selection("", jump.action), { kind: "session", code: child.code });
  assert.equal(second.selection("", jump.action), undefined);
  assert.equal(values.has(jump.action), false);
  assert.match(result.text, /^\/one session Sandbox$/mu);
  assert.deepEqual(picker.selection(approved.created.command, undefined, () => [child]), picker.selection("", jump.action));
  assert.ok(!result.text.includes(child.code));
  assert.equal(controls.view("pending", { kind: "active", binding, creation: { ...approved, pending: true } },
    "one").buttons!.length, 1);
  assert.deepEqual(controls.view("no rights", { kind: "active", binding }, "one"), { text: "no rights" });
});

test("private controls keep flat receipts and require the current owner, application, address and revisions", () => {
  const values = new Map<string, unknown>();
  const store = { getValue: <T>(key: string) => values.get(key) as T ?? null,
    setValue(key: string, value: unknown) { values.set(key, value); } };
  let now = 100;
  const build = (catalog = picker, ownerId = 42) =>
    managerButtons<"check", { revision: number }>(catalog.controls, { check: "Проверить" },
      store, { ownerId, groupId: 1 }, () => now);
  const scope = { destination: "private", bindingId: "A", generation: 5, controlRevision: "c" };
  const { action } = build().issue("check", scope, { revision: 2 });
  const input = { text: "", peerId: 42, senderId: 42, action, eventId: "callback:1" };
  assert.match(action, /^a:[0-9a-f-]{36}$/u);
  const receipt = { ...scope, kind: "check", owner: 42, until: 600_100, revision: 2 };
  assert.deepEqual(values.get(action), receipt);
  const control = managerControl(input, { ownerId: 42, groupId: 1 });
  assert.deepEqual(build().resolve(control, scope), receipt);
  assert.throws(() => build().resolve(managerControl(input, { ownerId: 42, groupId: 2 }), scope));
  assert.equal(build(second).destination(action), undefined);
  assert.equal(build(picker, 43).destination(action), undefined);
  for (const fields of [{ destination: "other" }, { bindingId: "B" }, { generation: 6 }, { controlRevision: "d" }])
    assert.throws(() => build().resolve(control, { ...scope, ...fields }));
  for (const fields of [{ senderId: 43 }, { peerId: 43 }, { hasAttachments: true }, { editOfMessageId: 1 }])
    assert.throws(() => managerControl({ ...input, ...fields }, { ownerId: 42, groupId: 1 }));
  for (const fields of [{ kind: "toString" }, { until: "600100" }, { until: NaN }]) {
    values.set(action, { ...receipt, ...fields });
    assert.equal(build().destination(action), undefined);
  }
  values.set(action, receipt);
  now = receipt.until;
  assert.throws(() => build().resolve(control, scope));
});

test("the creation shortcut selects only the declared catalog with an optional current session code", () => {
  const selected = sessionCatalog({ ...picker.controls, newSession: true });
  assert.equal(selected.creation("/one new")?.alias, false);
  assert.equal(selected.creation("/new ONE ABCDEF1200000000")?.code, "abcdef1200000000");
  assert.equal(selected.creation("/one new ABCDEF1200000000")?.code, "abcdef1200000000");
  assert.equal(picker.creation("/new one"), undefined);
  assert.equal(selected.creation("/new one", "a:menu"), undefined);
  for (const text of ["/new one none local qa high\nTask\nPrompt", "/one new 3", "/new two", "/new one extra"]) {
    assert.equal(selected.creation(text), undefined);
  }
});

function entry(n: number, project = 1): CatalogEntry {
  return { projectKey: "private-" + project, projectLabel: "Project", title: "Session " + n,
    shortId: "same", code: n.toString(16).padStart(16, "0"), status: "idle" };
}

test("session links abbreviate only unambiguous selections across the full catalog", () => {
  const child = { ...entry(1), shortId: "Shared", compactTitle: "Shared" };
  const other = { ...entry(2, 2), title: "SHARED" };
  for (const app of [picker, second]) {
    const { command } = app.controls;
    const link = app.sessionLink(child, [child]);
    assert.equal(link.command, command + " session Shared");
    assert.equal(link.title, "Shared");
    const entries = [child, ...Array.from({ length: 12 }, (_, i) => entry(i + 3)), other];
    assert.equal(app.selection(link.command, undefined, () => entries), undefined);
    const exact = app.sessionLink(child, entries);
    assert.equal(exact.title, child.title);
    assert.equal(exact.command, command + " " + child.code);
    assert.deepEqual(app.selection(exact.command), { kind: "session", code: child.code });
  }
});

test("catalog names select only exact, unambiguous public labels in the addressed application", () => {
  const a = { ...entry(1), projectLabel: "Мой проект", shortId: "QA" };
  const b = { ...entry(2), projectLabel: a.projectLabel };
  const c = entry(3, 2);
  const pick = (text: string, entries = [a, b, c]) => picker.selection(text, undefined, () => entries);
  const project = picker.selection("", picker.render([a, b, c]).buttons![0]!.action);
  assert.equal(project?.kind, "project");
  assert.deepEqual(pick("/ONE project мой Проект", [c, b, a]), project);
  assert.deepEqual(pick("/one project Мой проект", [a, b]), { kind: "home" });
  assert.deepEqual(pick("/one project Project"), { kind: "session", code: c.code });
  for (const name of ["QA", "Session 1"])
    assert.deepEqual(pick("/one session " + name), { kind: "session", code: a.code });
  for (const text of ["/one project private-1", "/two session QA", "/one session same",
    "/one project Мой", "/one session 1", "/one session Session\n1", "/one session QA\n/one new",
    "/one session Session 1 more", "/one project", "/one session"]) assert.equal(pick(text), undefined);
  assert.equal(pick("/one project Мой проект", [a, b, { ...c, projectLabel: "мой проект" }]), undefined);
  assert.equal(pick("/one session QA", [a, { ...c, title: "qa" }]), undefined);
  assert.equal(pick("/one session QA", [a, { ...c, shortId: "qa" }]), undefined);
  const unexpected = () => { throw Error("Old addresses must not fall back to names"); };
  assert.equal(picker.selection("/one session QA", "b:menu", unexpected), undefined);
  assert.deepEqual(picker.selection("/one project " + c.code, undefined, unexpected), { kind: "project", code: c.code });
  assert.deepEqual(picker.selection("/one " + c.code, undefined, unexpected), { kind: "session", code: c.code });
});

test("catalog shows copyable names only when they resolve to the same button across the entire catalog", () => {
  const a = { ...entry(1), projectLabel: "Мой проект", shortId: "QA" };
  const b = { ...entry(2), projectLabel: a.projectLabel, shortId: "Dev" };
  const c = { ...entry(3, 2), projectLabel: "0000000000000001", shortId: "qa" };
  const entries = [a, b, c];
  const root = picker.render(entries);
  const project = picker.selection("", root.buttons![0]!.action)!;
  assert.match(root.text, /^\/one project Мой проект$/mu);
  assert.ok(root.text.includes("/one " + c.code));
  const list = picker.navigate(entries, project);
  assert.match(list.text, /^\/one session Dev$/mu);
  assert.ok(list.text.includes("/one " + a.code));
  assert.doesNotMatch(list.text, /\/one session QA/iu);
  for (const view of [root, list]) {
    const commands = view.text.split("\n").filter(line => line.startsWith("/one ") && !line.includes("<"));
    assert.equal(commands.length, 2);
    commands.forEach((text, i) => assert.deepEqual(picker.selection(text, undefined, () => entries),
      picker.selection("", view.buttons![i]!.action)));
  }
});

test("creation hints use a complete public name only when it selects one preview across all pages", () => {
  const p = sessionCatalog({ ...picker.controls, newSession: true });
  const entries = Array.from({ length: 14 }, (_, i) => ({ ...entry(i, i), projectLabel: "Team " + i }));
  entries[0]!.projectLabel = "Новая игра";
  entries[1]!.projectLabel = "X".repeat(51);
  entries[13]!.projectLabel = "TEAM 2";
  const page = p.navigate(entries, { kind: "new-page", page: 1 });
  const hints = page.text.split("\n").filter(line => line.startsWith("/one new ")).slice(1);
  assert.equal(hints[0], "/one new project Новая игра");
  assert.equal(hints[1], "/one new " + entries[1]!.code);
  assert.equal(hints[2], "/one new " + entries[2]!.code);
  assert.equal(p.creation("", page.buttons![0]!.action)?.code, entries[0]!.code);
  assert.doesNotMatch(page.text, /private-/);
});

test("creation pages stay separate from browsing, with stable preview buttons and text alternatives", () => {
  const p = sessionCatalog({ ...picker.controls, newSession: true });
  const entries = Array.from({ length: 24 }, (_, i) => entry(i, i % 2));
  const first = p.navigate(entries, { kind: "new-page", page: 1 });
  assert.ok(first.buttons && first.buttons.length <= 10);
  assert.doesNotMatch(JSON.stringify(first), /private-/);
  const code = entries[0]!.code;
  const button = first.buttons[0]!.action;
  assert.equal(p.creation("", button)?.code, code);
  assert.equal(p.creation("/button " + button)?.code, code);
  assert.equal(picker.creation("", button), undefined);
  assert.equal(p.creation("/one new project Team X")?.label, "Team X");
  assert.equal(p.creation("/one new project Team X\nPrompt"), undefined);
  assert.equal(p.creation("/new one project Team X"), undefined);
  assert.equal(p.selection("", button), undefined);
  assert.ok(first.text.includes("/one new " + code));
  const page = p.selection("", first.buttons.at(-1)!.action);
  assert.equal(page?.kind, "new-page");
  assert.ok(page);
  const second = p.navigate(entries, page);
  assert.deepEqual(p.navigate(entries, p.selection("/one new page 2")!), second);
  assert.equal(second.buttons?.length, 10);
  assert.match(second.text, /\/one new page 3/);
  assert.equal(p.navigate(entries.toReversed(), page).buttons, undefined);
  assert.equal(p.navigate(entries.slice(1), page).buttons, undefined);
  assert.equal(picker.navigate(entries, page).buttons, undefined);
});

test("one picker for commands and buttons, stale groups fail after session removal", () => {
  const entries = [entry(1), entry(2), entry(3, 2)];
  const view = picker.render(entries);
  assert.doesNotMatch(JSON.stringify(view), /private-/u);
  const choice = view.buttons![0]!;
  const project = picker.selection("", choice.action);
  assert.ok(project?.kind === "project");
  assert.deepEqual(picker.selection("/one project " + project.code), project);
  assert.equal(second.selection("", choice.action), undefined);
  assert.equal(second.selection("/one project " + project.code), undefined);
  assert.equal(picker.hasProject(entries.slice().reverse(), project.code), true);
  const list = picker.render(entries, project.code);
  assert.match(list.text, /Session 1/u);
  assert.doesNotMatch(list.text, /Session 3/u);
  const pick = picker.selection("", list.buttons![0]!.action);
  assert.deepEqual(pick, { kind: "session", code: entries[0]!.code });
  assert.deepEqual(picker.selection("/one " + entries[0]!.code), pick);
  assert.equal(picker.selection("/one " + entries[0]!.code, "invalid"), undefined);
  assert.equal(picker.selection("", list.buttons!.at(-1)!.action)?.kind, "home");
  assert.equal(picker.render(entries.slice(1), project.code).buttons, undefined);
});

test("an ambiguous choice or malformed action cannot create a selector", () => {
  assert.throws(() => picker.render([entry(1), entry(1, 2)]));
  assert.throws(() => picker.render([{ ...entry(1), code: "bad" }]));
  assert.throws(() => picker.render([...Array.from({ length: 11 }, (_, i) => entry(i)), entry(0)]));
  assert.throws(() => sessionCatalog({ name: "One", command: "/one|two", prefix: "a" }));
  assert.equal(picker.selection("/one 0000000000000001 extra"), undefined);
  assert.equal(picker.selection("", "a:pick:"), undefined);
});

test("the keyboard budget applies per page, with command and scoped callback parity across 54 sessions", () => {
  const entries = Array.from({ length: 54 }, (_, i) => entry(i));
  const seen: string[] = [];
  let view = picker.render(entries);
  for (let page = 1; page <= 54; page++) {
    assert.ok(view.buttons && view.buttons.length <= 10 && view.buttons.every(b => b.action.length <= 100 && b.label.length <= 40));
    assert.doesNotMatch(JSON.stringify(view), /private-/u);
    assert.ok(view.text.length < 3700);
    assert.deepEqual(view, picker.navigate(entries, picker.selection("/one page " + page)!));
    const next = view.buttons.find(b => b.label === "Далее →");
    for (const button of view.buttons) {
      const choice = picker.selection("", button.action);
      if (choice?.kind === "session") seen.push(choice.code);
    }
    if (!next) break;
    assert.equal(second.selection("", next.action), undefined);
    const target = picker.selection("", next.action)!;
    assert.equal(target.kind, "page");
    assert.deepEqual(picker.selection("/button " + next.action), target);
    assert.equal(picker.navigate(entries.slice(1), target).buttons, undefined);
    assert.equal(picker.navigate([...entries].reverse(), target).buttons, undefined);
    const following = picker.navigate(entries, target);
    const back = following.buttons!.find(b => b.label === "← Назад")!;
    assert.deepEqual(picker.navigate(entries, picker.selection("", back.action)!), view);
    view = following;
  }
  assert.deepEqual(seen, entries.map(e => e.code));
  assert.equal(picker.navigate(entries, picker.selection("/one page 500")!).buttons, undefined);
  assert.equal(picker.selection("/one page 0"), undefined);
  assert.equal(picker.selection("/one page 2 extra"), undefined);
});

test("a paginated project returns to its original page and never leaks another project's sessions", () => {
  const entries = Array.from({ length: 13 }, (_, p) => Array.from({ length: 17 }, (_, n) => entry(100 * p + n, p))).flat();
  const root = picker.navigate(entries, picker.selection("/one page 2")!);
  const choice = picker.selection("", root.buttons![0]!.action);
  assert.ok(choice?.kind === "project");
  const page = picker.navigate(entries, picker.selection("/one project " + choice.code + " page 2")!);
  assert.ok(page.buttons && page.buttons.length <= 10);
  const picks = page.buttons.map(b => picker.selection("", b.action)).filter(c => c?.kind === "session");
  assert.ok(picks.length > 0 && picks.every(pick => entries.find(e => e.code === pick.code)?.projectKey === "private-8"));
  const back = picker.selection("", page.buttons.find(b => b.label === "Все проекты")!.action)!;
  assert.deepEqual(picker.navigate(entries, back), root);
  assert.equal(picker.navigate(entries.slice(17), back).buttons, undefined);
  const down = page.buttons.find(b => b.label === "Далее →")!.action;
  assert.equal(picker.navigate(entries, picker.selection("", down.replace(choice.code, "root"))!).buttons, undefined);
});

test("exact fit, long display fields and a status refresh do not invalidate catalog navigation", () => {
  const items = Array.from({ length: 11 }, (_, i) => ({ ...entry(i), projectLabel: "🚀".repeat(200),
    title: "🌞".repeat(200), status: "!".repeat(400) }));
  const ten = picker.render(items.slice(0, 10));
  assert.equal(ten.buttons?.length, 10);
  assert.ok(ten.buttons?.every(b => b.action.startsWith("a:pick:") && b.label.length <= 40));
  assert.ok(ten.text.length < 3700);
  assert.doesNotMatch(ten.text, /\p{Cs}/u);
  const next = picker.render(items).buttons!.find(b => b.label === "Далее →")!;
  const changed = items.map(e => ({ ...e, status: "ready" }));
  const nav = picker.selection("", next.action)!;
  assert.match(picker.navigate(changed, nav).text, /ready/u);
  assert.equal(picker.navigate(items.map(e => ({ ...e, projectKey: "new" })), nav).buttons, undefined);
  assert.equal(picker.selection("", next.action + " extra"), undefined);
  assert.equal(picker.selection("/one page 2", "invalid"), undefined);
});
