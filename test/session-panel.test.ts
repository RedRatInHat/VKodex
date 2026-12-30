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
    project: "Project", agent: "assistant", model: "p/b", history: { count: 3, shortId: "1234" },
    files: "Разрешены файлы", create: "/lab new abc", report: () => "Report", delivery: () => "Pending",
  };
  const render = (page: SessionPage, changes: Partial<SessionPanel> = {}) =>
    sessionPanel(keyboard, page, { ...status, ...changes }, { selectable: true, compact: token => commands.push(token) });
  return { render, commands, keyboard };
}

test("a session routes visible actions and typed shortcuts to the same intent, preserving one-shot proofs", () => {
  const { keyboard, render, commands } = setup();
  const home = render("home");
  const list = home.buttons!.find(b => b.label === "Модель")!.action;
  for (const text of ["/model", "/models", "/MODEL"]) {
    const request = keyboard.request({ text });
    assert.deepEqual(request, { kind: "model", argument: "", button: undefined });
    assert.deepEqual(request, keyboard.request({ text: "", action: list }));
  }
  const status = home.buttons!.find(b => b.label === "Статус")!.action;
  const model = keyboard.models("P", "V", ["V"]).actions[0]!;
  const compact = commands[0]!;
  for (const [action, expected] of [
    [status, { kind: "page", page: "status" }],
    [model, { kind: "model", argument: "", button: model }],
    [compact, { kind: "compact", button: compact }],
  ] as const) {
    assert.deepEqual(keyboard.request({ text: "ignored", action }), expected);
    assert.deepEqual(keyboard.request({ text: "/button " + action }), expected);
  }
  assert.deepEqual(keyboard.request({ text: "/model P/V" }), { kind: "model", argument: "P/V", button: undefined });
  assert.deepEqual(keyboard.request({ text: "/status" }), { kind: "page", page: "status" });
  assert.deepEqual(keyboard.request({ text: "/compact" }), { kind: "compact", button: undefined });
  assert.deepEqual(keyboard.request({ text: "hello /stop" }), { kind: "prompt" });
});

test("unsupported, malformed and expired controls cannot become input or echo private arguments", () => {
  const { keyboard } = setup();
  let checks = 0;
  const create = () => { checks++; return "/lab new project"; };
  for (const input of [
    { text: "private", action: "lab:home:test:1" }, { text: "/button private" }, { text: "/private value" },
    { text: "/compact private" }, { text: "/models 2" }, { text: "/model-private" }, { text: "/stop private" },
    { text: "/menu private" }, { text: "/queue private" },
  ]) {
    const result = keyboard.request(input, create);
    assert.equal(result.kind, "decline");
    assert.doesNotMatch(JSON.stringify(result), /private/u);
  }
  assert.equal(checks, 0);
  assert.match(JSON.stringify(keyboard.request({ text: "/new" }, create)), /\/lab new project/u);
  assert.equal(checks, 1);
});

test("a session without question replies directs the user to the live status and the application", () => {
  const { keyboard, render } = setup();
  assert.doesNotMatch(render("help").text, /\/questions/u);
  const reply = keyboard.request({ text: "/questions" });
  assert.equal(reply.kind, "decline");
  assert.match(reply.text, /\/status.*приложени/u);
  assert.deepEqual(keyboard.request({ text: "/QUESTIONS private" }), reply);
  assert.deepEqual(keyboard.request({ text: "/status" }), { kind: "page", page: "status" });
});

test("a registered task shows the same active options on its card and help, without issuing hidden actions", () => {
  const { render, commands, keyboard } = setup();
  const help = render("help");
  assert.doesNotMatch(help.text, /только текст/u);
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

test("the status card keeps task identity, current activity and delivery on separate lines", () => {
  const { render } = setup();
  for (const [activity, status] of [["idle", "свободен"], ["busy", "работает"]] as const) {
    const view = render("status", { activity, status, report: () => "Link\nPending\nLast receipt" });
    assert.deepEqual(view.text.split("\n"), [
      "Lab · Статус", "Источник: Lab Desktop", "Проект: Project", "Статус: " + status, "Модель: p/b", "Агент: assistant",
      "Link", "Pending", "Last receipt",
    ]);
    assert.equal(view.buttons!.some(b => b.label === "Модель"), activity === "idle");
    assert.equal(view.buttons!.some(b => b.label === "Сжать контекст"), activity === "idle");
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
