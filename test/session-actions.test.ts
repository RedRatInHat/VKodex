import { strict as assert } from "node:assert";
import { test } from "node:test";
import { sessionActions } from "../src/bridge/session-actions.js";
import { inlineMenu } from "../src/bridge/interactive-view.js";
import { queuedPrompt, sessionControls } from "../src/bridge/session-controls.js";
import { sessionModelPage } from "../src/bridge/session-models.js";
import { sessionModelName } from "../src/bridge/command-selectors.js";

const button = (label: string, action: string) => ({ label, action });

test("queued text is opaque, and an attachment-only queue request is distinct from ordinary input", () => {
  assert.equal(queuedPrompt(" /queue \n"), "");
  assert.equal(queuedPrompt(" /queue\n /stop\nDo This Later  "), "/stop\nDo This Later");
  for (const text of ["", "/queueX", "/QUEUE next", "text /queue", "/button queue"])
    assert.equal(queuedPrompt(text), undefined);
});

test("message-only controls share live availability with help without minting buttons", () => {
  let canStop = true;
  const controls = sessionControls({ stop: () => canStop && "command", queue: () => "command" },
    { application: "Lab", queueFiles: true });
  assert.deepEqual(controls.render("session", button).buttons, []);
  assert.match(controls.help().join("\n"), /\/stop.*\n\/queue .*вложения.*Lab/u);
  assert.equal(controls.command("/stop")?.status, "ready");
  assert.equal(controls.command("/stop now")?.status, "invalid");
  assert.equal(controls.resolve({ text: "", action: "fake" }, () => "stop")?.status, "unavailable");
  canStop = false;
  assert.equal(controls.command("/stop")?.status, "unavailable");
  assert.doesNotMatch(controls.help().join("\n"), /stop/u);
});

test("model pages issue only visible choices, keep stable IDs and reserve navigation", () => {
  const models = Array.from({ length: 13 }, (_, i) => ({
    id: "id" + i, title: "Title " + i, efforts: ["low", "high"], options: { secret: "hidden" },
  }));
  const issued: string[] = [];
  const show = (requestedPage: number) => sessionModelPage("Example", {
    kind: "levels", requestedPage, models,
    names: id => id === "id6" ? [id, "short"] : [id],
    navigate: (label, page) => button(label, "page" + page),
  }, (label, id) => { issued.push(id); return button(label, id); }, button("Отмена", "back"));
  const middle = show(1);
  assert.deepEqual(issued, ["id6", "id7", "id8", "id9", "id10", "id11"]);
  assert.deepEqual(middle.view.buttons.map(b => b.action), [...issued, "page0", "page2", "back"]);
  assert.match(middle.view.text, /^Модели Example · 2\/3/u);
  assert.match(middle.view.text, /1\. Title 6\nУровни — low, high\n\/model id6\n\/model short\n\n2\. Title 7/u);
  assert.doesNotMatch(JSON.stringify(middle.view), /id12|id5|hidden/u);
  assert.equal(show(-1).page, 0);
  assert.deepEqual(show(50).view.buttons.map(b => b.action), ["id12", "page1", "back"]);
});

test("model rows keep distinct buttons and intact commands for long identical prefixes", () => {
  const prefix = "x".repeat(35);
  const models = [1, 2].map(i => ({ id: "long-" + i, title: prefix + "🌟" + i, efforts: ["low"] }));
  const { view } = sessionModelPage("Example", {
    kind: "levels", models, requestedPage: 0, names: id => [id], navigate: () => assert.fail(),
  }, button, button("Меню задачи", "back"));
  assert.equal(new Set(view.buttons.map(b => b.label)).size, 3);
  assert.doesNotMatch(view.text, /[\uD800-\uDFFF]/u);
  for (const b of view.buttons.slice(0, 2)) {
    assert.ok(b.label.length <= 40);
    assert.ok(view.text.includes(b.label + "\nУровни — low\n/model " + b.action));
  }
});

test("short model names must be unambiguous across the full grant", () => {
  const models = ["Qwen/Qwen3-Next-80B-A3B-Instruct-FP8", "deepseek-ai/DeepSeek-V4.1-Flash-1017"];
  const names = sessionModelName("deeppavlov", models);
  assert.equal(names.resolve("qwen"), models[0]);
  assert.equal(names.resolve("DeepSeek"), models[1]);
  assert.equal(names.resolve("wrong/" + models[0]), undefined);
  assert.equal(names.resolve("qw"), undefined);
  assert.equal(names.resolve("deeppavlov/" + models[0]), models[0]);
  assert.equal(names.alias(models[0]!), "qwen");
  const expanded = sessionModelName("p", [...models, "Qwen/Qwen3-Other"]);
  assert.equal(expanded.resolve("qwen"), undefined);
  assert.equal(expanded.alias(models[0]!), undefined);
  assert.equal(expanded.resolve("p/" + models[0]), models[0]);
  assert.equal(sessionModelName("p", ["gpt-6.3-astra"]).resolve("astra6.3"), "gpt-6.3-astra");
});

test("the one-message model list keeps exact command case and never silently drops choices", () => {
  const issued: string[] = [];
  const show = (models: string[]) => sessionModelPage("Example", {
    kind: "nextMessage", provider: "P", current: "V1", models,
  }, (label, id) => { issued.push(id); return button(label, id); }, button("Меню задачи", "back"));
  assert.throws(() => show([]), /single-message/u);
  assert.throws(() => show(["1", "2", "3", "4", "5", "6", "7"]), /single-message/u);
  assert.deepEqual(issued, []);
  const { view } = show(["V1", "org/V2"]);
  assert.match(view.text, /^Модели Example · 1\/1\n\nСтандартный режим/u);
  assert.deepEqual(view.buttons, [button("1. V1", "V1"), button("2. org/V2", "org/V2"), button("Меню задачи", "back")]);
  assert.deepEqual(issued, ["V1", "org/V2"]);
  assert.match(view.text, /1\. V1\n\/model P\/V1\n\n2\. org\/V2\n\/model P\/org\/V2$/u);
});

test("a fully capable application fits a VK keyboard without issuing invisible button tokens", () => {
  const yes = () => true;
  const controls = sessionControls({
    models: yes, home: yes, status: yes, session: yes, help: yes, compact: yes, limits: yes, goal: yes,
    rename: yes, archive: yes, move: yes, share: yes, path: yes, openDesktop: yes, link: yes, export: yes,
  }, { application: "Example" });
  const issued: string[] = [];
  const { text, buttons } = controls.render("home", (label, key) => {
    issued.push(key);
    return { label, action: key };
  });
  assert.equal(buttons.length, 10);
  assert.deepEqual(issued.sort(), buttons.map(b => b.action).sort());
  assert.deepEqual(buttons.map(b => b.action), ["models", "home", "status", "session", "help", "compact", "limits", "goal", "rename", "archive"]);
  assert.deepEqual(text.split("\n").slice(1).map(line => line.split(" ")[0]), ["/move", "/share", "/path", "/open", "/link", "/export"]);
});

test("menu reserves recovery and navigation before issuing tokens and never suggests disabled actions", () => {
  const required = Array.from({ length: 9 }, (_, i) => button("required " + i, "r" + i));
  const controls = sessionControls({ home: () => true, models: () => false, openDesktop: () => true },
    { application: "Example" });
  const view = controls.render("home", button, required);
  assert.deepEqual(view.buttons, [button("Обновить", "home"), ...required]);
  assert.equal(view.text, "home\n/open — Открыть в Example");
  const more = button("More", "more");
  const grouped = inlineMenu("A", [...required, { choices: [() => { throw Error("unused"); }, () => more],
    hint: "unused hint", more: () => more, fallback: "/apps" }]);
  assert.deepEqual(grouped, { text: "A\n/apps", buttons: [...required, more] });
  assert.throws(() => inlineMenu("no truncation", [...required, ...required]), /mandatory/u);
});

test("help lists admitted commands but issues only the back button, never mutation tokens", () => {
  const controls = sessionControls({ home: () => true, help: () => true, models: () => false, compact: () => true },
    { application: "Example", page: "help" });
  const view = controls.render(controls.help().join("\n"), (label, key) => {
    assert.equal(key, "home");
    return button(label, key);
  });
  assert.deepEqual(view.buttons, [button("Меню задачи", "home")]);
  assert.match(view.text, /^\/compact\b/mu);
  assert.doesNotMatch(view.text, /^\/models?\b/mu);
});

test("session controls share model access across a direct choice, a list, help and options", () => {
  let approved = true;
  const controls = sessionControls({ status: () => true, home: () => true, models: () => approved },
    { application: "Example" });
  assert.deepEqual(controls.render("home", button).buttons.map(b => b.action), ["models", "home", "status"]);
  const command = (text: string) => controls.resolve({ text });
  const click = (action: string) => controls.resolve({ text: "/help", action }, token => token === "choice" ? "select" : "models");
  assert.deepEqual(command("/models"), command("/model"));
  assert.deepEqual(click("list"), { ...command("/models"), token: "list" });
  assert.equal(command("/models Vendor/CaseSensitive")?.status, "invalid");
  assert.deepEqual(command("/MODEL Vendor/CaseSensitive"), { key: "select", argument: "Vendor/CaseSensitive", status: "ready" });
  assert.equal(controls.help().filter(line => line.startsWith("/model")).length, 2);
  assert.match(controls.help().join("\n"), /\/model <модель> —/u);
  assert.doesNotMatch(controls.help().join("\n"), /уровень|страница/u);
  approved = false;
  assert.deepEqual(controls.render("home", button).buttons.map(b => b.action), ["home", "status"]);
  assert.equal(controls.help().some(line => line.startsWith("/model")), false);
  for (const choice of [click("choice"), click("list"), command("/model"), command("/models"), command("/model Vendor/CaseSensitive")])
    assert.equal(choice?.status, "unavailable");
});

test("controls use the same verified action for a button and its typed token, never interpreting an unknown token as text", () => {
  const controls = sessionControls({ home: () => true, status: () => true, archive: () => false }, { application: "Example" });
  const decode = (token: string) => token === "s1" ? "status" : token === "old" ? "archive" : undefined;
  for (const token of ["menu", "s1", "old", "foreign"]) {
    const click = controls.resolve({ action: token, text: "/menu" }, decode);
    const typed = controls.resolve({ text: " /button   " + token }, decode);
    assert.deepEqual(typed, click);
    assert.equal(typed?.status, token === "foreign" ? "stale" : token === "old" ? "unavailable" : "ready");
  }
  assert.deepEqual(controls.resolve({ text: "Меню" }), controls.resolve({ text: "/menu" }));
  assert.deepEqual(controls.resolve({ text: "/button s1" }, decode), { ...controls.resolve({ text: "/status" }), token: "s1" });
  assert.equal(controls.resolve({ text: "/button s1 trailing" }, decode), undefined);
  assert.equal(controls.resolve({ text: "/button archive" }, decode)?.status, "stale");
});

test("common controls do not invent capabilities and preserve the paged and share layouts", () => {
  const only = sessionControls({ home: () => true }, { application: "Minimal" });
  assert.deepEqual(only.render("home", button).buttons, [button("Обновить", "home")]);
  assert.equal(only.resolve({ text: "/model x" }), undefined);
  assert.equal(only.resolve({ text: "/button x" }, () => "select")?.status, "stale");
  const controls = sessionControls({ home: () => true, models: () => true, openDesktop: () => "command" },
    { application: "Example", modelEffort: true, modelPages: true });
  assert.deepEqual(controls.resolve({ text: "/model" }), controls.resolve({ text: "/models" }));
  assert.equal(controls.resolve({ text: "/models 2" })?.status, "ready");
  assert.equal(controls.resolve({ text: "/open" })?.status, "ready");
  assert.equal(controls.resolve({ text: "/button a" }, () => "openDesktop")?.status, "unavailable");
  assert.deepEqual(controls.render("home", button).buttons.map(b => b.label), ["Модель / рассуждение", "Обновить"]);
  const share = sessionControls({ home: () => true, models: () => true, link: () => true, openDesktop: () => true },
    { application: "Example", page: "share" });
  assert.deepEqual(share.render("sharing", button).buttons.map(b => b.label), ["Открыть в Example", "Диплинк", "Назад"]);
});

test("the same policy removes buttons and denies stale callbacks and commands after permission loss", () => {
  let permission = true;
  const actions = sessionActions([
    { key: "model", command: "/model", label: "Model", arguments: "optional", description: "select", available: () => permission },
    { key: "status", command: "/status", label: "Status", available: () => true },
  ]);
  const buttons = () => actions.buttons((label, action) => ({ label, action }));
  const token = buttons()[0]!.action;
  assert.equal(actions.help()[0], "/model — select");
  assert.deepEqual(actions.callback(token), actions.command("/model"));
  assert.deepEqual(actions.command("/model  a high"), { key: "model", argument: "a high", status: "ready" });
  permission = false;
  assert.deepEqual(buttons(), [{ label: "Status", action: "status" }]);
  assert.deepEqual(actions.help(), []);
  assert.equal(actions.callback(token)?.status, "unavailable");
  assert.equal(actions.command("/model a")?.status, "unavailable");
  assert.equal(actions.command("/status x")?.status, "invalid");
  assert.equal(actions.command("/statusx"), undefined);
  assert.equal(actions.callback("constructor"), undefined);
});

test("ambiguous, hidden and incomplete controls never mint extra buttons", () => {
  const item = { key: "pick", label: "Pick", command: "/pick", available: () => "command" as const };
  const actions = sessionActions([{ ...item, arguments: "required" }]);
  assert.equal(actions.command("/pick")?.status, "invalid");
  assert.equal(actions.command("/pick x")?.status, "ready");
  assert.equal(actions.callback("pick")?.status, "unavailable");
  assert.deepEqual(actions.buttons(() => { throw Error("hidden"); }), []);
  assert.throws(() => sessionActions([item, { ...item, key: "other" }]));
  assert.throws(() => sessionActions([item, { ...item, command: "/other" }]));
});
