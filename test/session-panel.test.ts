import assert from "node:assert/strict";
import test from "node:test";
import { sessionKeyboard, type SessionPage } from "../src/bridge/session-keyboard.js";
import { sessionPanel, type SessionPanel } from "../src/bridge/session-panel.js";

function setup() {
  const keyboard = sessionKeyboard({ application: "Lab", prefix: "lab", models: true, compact: true },
    { id: "test", revision: 2 });
  const commands: string[] = [];
  const status: SessionPanel = {
    activity: "idle", status: "свободен", input: "steer", version: "1", client: "Lab Desktop", manager: "/lab",
    catalog: "Project", agent: "assistant", model: "p/b", history: { count: 3, shortId: "1234" },
    files: "Разрешены файлы", create: "/lab new abc", report: () => "Report", delivery: () => "Pending",
  };
  const render = (page: SessionPage, changes: Partial<SessionPanel> = {}) =>
    sessionPanel(keyboard, page, { ...status, ...changes }, { selectable: true, compact: token => commands.push(token) });
  return { render, commands, keyboard };
}

test("a registered task shows the same active options on its card and help, without issuing hidden actions", () => {
  const { render, commands, keyboard } = setup();
  const help = render("help");
  assert.match(help.text, /\/models[\s\S]*\/compact[\s\S]*Разрешены файлы[\s\S]*уточнение[\s\S]*\/lab new abc/u);
  assert.deepEqual(commands, []);
  const details = render("session");
  assert.match(details.text, /Lab 1 · Сессия[\s\S]*Сессия: …1234/u);
  assert.deepEqual(commands, []);
  const home = render("home", { choice: { model: "p/a" } });
  assert.match(home.text, /Статус: свободен\nМодель: p\/b\nАгент: assistant\nСледующий ход: p\/a/u);
  assert.match(home.text, /Lab Desktop подключён.\nPending/u);
  assert.deepEqual(commands, [home.buttons!.find(b => b.label === "Сжать контекст")!.action]);
  for (const { action } of home.buttons!) {
    assert.equal(keyboard.resolve({ text: "", action })?.status, "ready");
    assert.deepEqual(keyboard.resolve({ text: "", action }), keyboard.resolve({ text: "/button " + action }));
  }
});

test("unavailable sessions suppress model, compact and prompt hints even if the native catalog returns options", () => {
  const { render, commands } = setup();
  for (const activity of ["held", "waiting", "other"] as const) {
    const changes = { activity, choice: { model: "secret-choice" } };
    for (const page of ["home", "status", "help"] as const) {
      const view = render(page, changes);
      assert.doesNotMatch(JSON.stringify(view), /secret-choice|Сжать|:models:|\/model|уточнение|продолжает|Разрешены файлы/u);
      if (activity === "waiting" && page !== "help")
        assert.deepEqual(view.buttons?.map(b => b.label), ["Обновить"]);
      if (page === "help") assert.match(view.text, /недоступен/u);
    }
  }
  const manual = render("help", { input: "desktop" });
  assert.doesNotMatch(manual.text, /уточнение|продолжает|Разрешены файлы/u);
  const busy = render("help", { activity: "busy", input: "text" });
  assert.doesNotMatch(busy.text, /уточнение|продолжает|Разрешены файлы/u);
  assert.match(render("home", { activity: "busy" }).text, /Отправь уточнение/u);
  assert.doesNotMatch(render("home", { activity: "busy", input: "text" }).text, /Отправь уточнение/u);
  assert.deepEqual(commands, []);
});
