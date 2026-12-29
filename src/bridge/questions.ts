import { randomUUID } from "node:crypto";
import { ActionRejectedError, UncertainActionError, taskKey, type CodexTasks } from "../core/codex-tasks.js";
import type { CodexQuestions } from "../core/codex-questions.js";
import type { Binding, BridgeInput, Button, ManagerAction } from "./contracts.js";
import { BridgeStore } from "./store.js";
import { AccessGate } from "./delivery.js";

interface QuestionCard {
  readonly id: string;
  readonly scope: string;
  readonly question: CodexQuestions;
  readonly answers: Readonly<Record<string, string>>;
  readonly status: "open" | "sending" | "uncertain" | "answered" | "closed";
  readonly operationId?: string;
  readonly buttons?: readonly Button[];
  /** Only an unanswered public question lost from a live snapshot is recoverable. */
  readonly awaitingRecheck?: boolean;
  readonly peerId?: number;
  readonly revision?: number;
}

interface AnswerSelection { id: string; index: number; senderId: number; revision?: number }

/** Durable UI state only. Codex owns question lifetime and execution. */
export class TaskQuestions {
  private readonly inFlight = new Set<string>();
  constructor(private readonly desktop: CodexTasks, private readonly store: BridgeStore, private readonly gate: AccessGate,
    private readonly ownerId: number, private readonly requireConnection: () => void) {}

  private scope(binding: Binding): string { return JSON.stringify([taskKey(binding), this.store.streamGeneration(binding.id)]); }
  private cards(binding: Binding): QuestionCard[] { return this.store.getValue<QuestionCard[]>(`questions:${binding.id}`) ?? []; }
  private deliveryKey(binding: Binding, card: QuestionCard, index: number): string { return `question:${binding.id}:${card.id}:${index}`; }
  private index(card: QuestionCard): number { return card.question.questions.findIndex(q => !Object.hasOwn(card.answers, q.id)); }
  private answerKey(binding: Binding, senderId: number): string {
    const key = `question-answer:${binding.id}`;
    return senderId === this.ownerId ? key : `${key}:${senderId}`;
  }

  private save(binding: Binding, card: QuestionCard): void {
    const cards = this.cards(binding);
    const index = cards.findIndex(c => c.id === card.id);
    if (index < 0) cards.push(card); else cards[index] = card;
    this.store.setValue(`questions:${binding.id}`, cards);
    this.render(binding, card);
  }

  private render(binding: Binding, card: QuestionCard): void {
    if (binding.peerId === null) return;
    const index = this.index(card);
    // Each question keeps its own VK message ID. A late reply to question 1
    // must never be interpreted as the answer to question 2 after a page edit.
    const last = index < 0 ? card.question.questions.length - 1 : index;
    for (let step = 0; step <= last; step++) this.renderStep(binding, card, step, index);
  }

  private renderStep(binding: Binding, card: QuestionCard, step: number, index: number): void {
    const q = card.question.questions[step]!;
    const secret = card.question.questions.some(q => q.secret);
    const open = card.status === "open" && step === index && !secret;
    const retainOptions = card.status === "closed" && card.question.kind === "async" && step === index && !secret;
    let tail = card.status === "answered" ? "Ответ передан в Codex." : card.status === "closed" ? "Вопрос закрыт или изменился в Codex."
      : card.status === "sending" ? "Передаю ответ в Codex…" : card.status === "uncertain" ? "Ответ мог быть отправлен. Автоматический повтор отключён; проверь вопрос в Codex."
      : secret ? "Вопрос содержит секретное поле. Ответь в Codex; секреты через VK не отправляй."
      : "Участники беседы могут выбрать вариант или ответить текстом на эту карточку через «Ответить» в VK.";
    if (card.status === "open" && step < index) tail = "Ответ сохранён. Остальные вопросы — ниже; затем ответы будут переданы вместе.";
    if (open && card.question.kind === "async") tail += "\nАгент может продолжать работу, пока ждёт уточнение.";
    const options = q.options.map((o, i) => `${i + 1}. ${o.label}${o.description ? ` — ${o.description}` : ""}`).join("\n");
    const text = [`Codex · вопрос ${step + 1}/${card.question.questions.length}`, q.title.slice(0, 1400),
      open || retainOptions ? options.slice(0, 1600) : "", tail].filter(Boolean).join("\n\n");
    this.store.enqueue(this.deliveryKey(binding, card, step), binding.peerId!, { text,
      buttons: open ? card.buttons ?? [] : [], silent: !open }, binding.id, "panel", card.question.turnId);
  }

  private withButtons(binding: Binding, card: QuestionCard): QuestionCard {
    const index = this.index(card);
    const q = card.question.questions[index];
    if (!q || card.question.questions.some(q => q.secret)) return { ...card, buttons: [] };
    const button = (label: string, option: number): Button => ({ label,
      action: this.store.action({ type: "question", bindingId: binding.id, key: card.id, fingerprint: card.question.fingerprint, index, option }, Date.now(), binding.peerId) });
    return { ...card, buttons: [...q.options.slice(0, 8).map((o, i) => button(`${i + 1}. ${o.label}`.slice(0, 40), i)), button("Свой ответ", -1)] };
  }

  observeQuestions(binding: Binding, questions: readonly CodexQuestions[], activeTurnId?: string | null): void {
    const current = questions.filter(q => !this.store.isRetiredTurn(binding, q.turnId) &&
      (q.kind !== "async" || activeTurnId === undefined || q.turnId === activeTurnId));
    this.reconcile(binding, current, false, activeTurnId);
  }

  private current(binding: Binding, card: QuestionCard, scope: string): boolean {
    if (card.scope !== scope || this.store.isRetiredTurn(binding, card.question.turnId)) return false;
    const peer = card.peerId ?? this.store.deliveryHandle(this.deliveryKey(binding, card, 0))?.peerId;
    return peer === undefined || peer === binding.peerId;
  }

  private reconcile(binding: Binding, pending: readonly CodexQuestions[], refresh = false, activeTurnId?: string | null): void {
    if (!this.desktop.answerQuestions || !binding.attached || binding.peerId === null) return;
    const scope = this.scope(binding);
    // An ambiguous snapshot is not evidence that either version is live.
    const byKey = new Map<string, CodexQuestions | null>();
    for (const q of pending) byKey.set(q.key, byKey.has(q.key) ? null : q);
    for (const card of this.cards(binding)) {
      if (card.status === "answered" || (card.status === "closed" && !card.awaitingRecheck) || !this.current(binding, card, scope)) continue;
      const live = byKey.get(card.question.key);
      if (live?.fingerprint !== card.question.fingerprint) {
        const moved = activeTurnId != null && activeTurnId !== card.question.turnId;
        const awaitingRecheck = !moved && live === undefined && card.question.kind === "async" &&
          (card.status === "open" || card.awaitingRecheck === true) && !card.operationId &&
          !Object.keys(card.answers).length && !card.question.questions.some(q => q.secret);
        if (card.status !== "closed" || card.awaitingRecheck !== awaitingRecheck)
          this.save(binding, { ...card, status: "closed", awaitingRecheck, buttons: [] });
      } else if (card.status === "closed" && card.awaitingRecheck && (refresh || activeTurnId === card.question.turnId)) {
        // Reuse the VK handle, never the previous buttons or text selection.
        this.save(binding, this.withButtons(binding, { ...card, status: "open", awaitingRecheck: false,
          revision: (card.revision ?? 0) + 1 }));
      } else if (card.status === "sending" && (!card.operationId || !this.inFlight.has(card.operationId))) {
        const accepted = card.operationId && this.store.operationState(card.operationId) === "accepted";
        this.store.atomic(() => this.save(binding, { ...card, status: accepted ? "answered" : "uncertain", buttons: [] }));
      } else if (card.status === "open") {
        if (refresh) this.save(binding, this.withButtons(binding, card));
        else this.render(binding, card);
      }
    }
    for (const question of byKey.values()) {
      if (!question) continue;
      if (!this.cards(binding).some(card => card.question.fingerprint === question.fingerprint && this.current(binding, card, scope))) {
        this.save(binding, this.withButtons(binding, { id: randomUUID(), scope, peerId: binding.peerId, question, answers: {}, status: "open" }));
      }
    }
  }

  private async readPending(binding: Binding) {
    if (!this.desktop.pendingQuestions) throw new ActionRejectedError("Вопросы не поддерживаются текущим адаптером.");
    const scope = this.scope(binding);
    const pending = await this.desktop.pendingQuestions(binding);
    const current = this.store.getBinding(binding.id);
    if (!current?.attached || current.peerId !== binding.peerId || this.scope(current) !== scope || this.store.transferBlocksInput(binding.id))
      throw new ActionRejectedError("Подключение изменилось. Обнови /questions.");
    return pending.filter(q => !this.store.isRetiredTurn(current, q.turnId));
  }

  private clearSelection(binding: Binding, card: QuestionCard, senderId: number): void {
    const key = this.answerKey(binding, senderId);
    const selected = this.store.getValue<AnswerSelection>(key);
    if (selected?.id === card.id && selected.senderId === senderId && selected.index === this.index(card)
      && selected.revision === card.revision && this.scope(binding) === card.scope) this.store.setValue(key, null);
  }

  async text(input: BridgeInput, accepted?: () => void): Promise<boolean> {
    const binding = this.store.byPeer(input.peerId);
    if (!binding?.attached || input.senderId <= 0) return false;
    const answerKey = this.answerKey(binding, input.senderId);
    if (input.text.trim() === "/questions") {
      this.store.setValue(answerKey, null);
      const pending = await this.readPending(binding);
      this.reconcile(binding, pending, true);
      if (!pending.length) this.store.enqueue(`questions-empty:${input.peerId}:${input.eventId}`, input.peerId, { text: "Открытых вопросов Codex нет." }, binding.id);
      else {
        // Editing an old message alone gives no visible response at the
        // bottom of the conversation. Don't duplicate question cards.
        const scope = this.scope(binding);
        const cards = this.cards(binding).filter(c => pending.some(q => q.fingerprint === c.question.fingerprint) &&
          this.current(binding, c, scope));
        if (!cards.length || cards.some(c => this.store.deliveryHandle(this.deliveryKey(binding, c, 0)))) {
          const active = cards.filter(c => c.status === "open" && c.buttons?.length);
          const text = active.length ? "Вопросов с кнопками — " + active.length + ". Выбери ответ в карточке «Codex · вопрос» выше."
            : "Вопросы есть в Codex. Ответ через VK сейчас недоступен. Проверь состояние в приложении.";
          this.store.enqueue("questions-refresh:" + input.peerId + ":" + input.eventId, input.peerId, { text }, binding.id);
        }
      }
      return true;
    }
    let card: QuestionCard | undefined;
    if (input.replyToMessageId !== undefined) {
      for (const candidate of this.cards(binding)) {
        const step = candidate.question.questions.findIndex((_, i) => {
          const handle = this.store.deliveryHandle(this.deliveryKey(binding, candidate, i));
          return handle?.peerId === input.peerId && handle.conversationMessageId === input.replyToMessageId;
        });
        if (step < 0) continue;
        if (step !== this.index(candidate)) throw new ActionRejectedError("На этот вопрос ответ уже сохранён. Ответь на следующую карточку или обнови /questions.");
        card = candidate; break;
      }
    } else if (!input.text.trimStart().startsWith("/") && input.editOfMessageId === undefined) {
      const selected = this.store.getValue<AnswerSelection>(answerKey);
      if (selected?.senderId === input.senderId) {
        card = this.cards(binding).find(c => c.id === selected.id);
        if (!card || this.index(card) !== selected.index || selected.revision !== card.revision) {
          this.store.setValue(answerKey, null);
          throw new ActionRejectedError("Выбранный вопрос изменился. Ответ не отправлен; открой /questions.");
        }
      }
    }
    if (!card) return false;
    if (input.editOfMessageId !== undefined) throw new ActionRejectedError("Редактирование уже отправленного ответа не поддерживается. Ответь на актуальный вопрос заново.");
    if (input.attachments?.length || input.hasAttachments) throw new ActionRejectedError("Ответ на вопрос должен быть текстом без вложений.");
    await this.answer(binding, card, input.text.trim(), accepted);
    this.clearSelection(binding, card, input.senderId);
    return true;
  }

  async action(input: BridgeInput, action: Extract<ManagerAction, { type: "question" }>, accepted?: () => void): Promise<void> {
    if (input.senderId <= 0) throw new ActionRejectedError("На вопрос может ответить участник беседы.");
    const binding = this.store.byPeer(input.peerId);
    if (!binding || binding.id !== action.bindingId) throw new ActionRejectedError("Вопрос относится к другой беседе.");
    const card = this.cards(binding).find(c => c.id === action.key);
    if (!card || card.question.fingerprint !== action.fingerprint || this.index(card) !== action.index ||
        (card.status === "open" && !card.buttons?.some(b => b.action === input.action)))
      throw new ActionRejectedError("Кнопка вопроса устарела. Обнови /questions.");
    const answerKey = this.answerKey(binding, input.senderId);
    if (action.option === -1) {
      await this.check(binding, card);
      this.store.setValue(answerKey, { id: card.id, index: action.index, senderId: input.senderId, revision: card.revision });
      this.store.enqueue(`question-text:${input.peerId}:${input.eventId}`, input.peerId, { text: "Напиши свой ответ следующим сообщением или ответь прямо на карточку вопроса. /questions — вернуться к вопросам." }, binding.id);
      return;
    }
    const option = card.question.questions[action.index]?.options[action.option];
    if (!option) throw new ActionRejectedError("Вариант ответа не найден.");
    await this.answer(binding, card, option.label, accepted);
    this.clearSelection(binding, card, input.senderId);
  }

  private async check(binding: Binding, card: QuestionCard): Promise<void> {
    const latest = this.store.getBinding(binding.id);
    if (!latest?.attached || latest.peerId !== binding.peerId || !this.current(latest, card, this.scope(latest)) || this.store.transferBlocksInput(binding.id)) throw new ActionRejectedError("Беседа отключена или задача переносится. Ответ не отправлен.");
    if (card.status !== "open") throw new ActionRejectedError(card.status === "sending" || card.status === "uncertain" ? "Ответ мог быть отправлен. Повтор заблокирован; проверь состояние в Codex." : "Вопрос уже закрыт. Обнови /questions.");
    if (card.question.questions.some(q => q.secret)) throw new ActionRejectedError("На секретный вопрос ответь в Codex, не в VK.");
    if (!this.desktop.pendingQuestions || !this.desktop.answerQuestions) throw new ActionRejectedError("Ответы на вопросы не поддерживаются адаптером.");
    const pending = await this.readPending(binding);
    this.reconcile(binding, pending);
    const current = this.cards(binding).find(c => c.id === card.id);
    if (!current || current.status !== "open" || current.revision !== card.revision || this.index(current) !== this.index(card) ||
        !pending.some(q => q.fingerprint === card.question.fingerprint))
      throw new ActionRejectedError("Вопрос уже закрыт или изменился. Ответ не отправлен. Обнови /questions.");
  }

  private async answer(binding: Binding, card: QuestionCard, answer: string, accepted?: () => void): Promise<void> {
    if (!answer || answer.length > 16_000) throw new ActionRejectedError("Напиши ответ длиной от 1 до 16000 символов.");
    await this.check(binding, card);
    this.requireConnection();
    const index = this.index(card);
    // Two participants can both start the slow live check before either has
    // saved an answer. Claim the step synchronously from the latest card.
    const live = this.cards(binding).find(c => c.id === card.id);
    if (live?.status !== "open" || this.index(live) !== index || live.revision !== card.revision)
      throw new ActionRejectedError("На этот вопрос уже ответили или он закрылся. Обнови /questions.");
    const q = card.question.questions[index];
    if (!q) throw new ActionRejectedError("Все ответы уже переданы.");
    const next = { ...card, answers: { ...card.answers, [q.id]: answer } };
    if (this.index(next) >= 0) { this.save(binding, this.withButtons(binding, next)); return; }
    const operationId = randomUUID();
    this.store.atomic(() => {
      this.save(binding, { ...next, status: "sending", operationId });
      this.store.recordOperation(operationId, binding);
    });
    const sending = (current: Binding | null) => current?.attached && current.peerId === binding.peerId
      && !this.store.transferBlocksInput(binding.id) && this.current(current, card, this.scope(current))
      && this.cards(current).some(c => c.id === card.id && c.operationId === operationId && c.status === "sending"
        && c.scope === card.scope && c.revision === card.revision && c.question.fingerprint === card.question.fingerprint);
    this.inFlight.add(operationId);
    let attempted = false;
    try {
      const assertDestination = () => {
        const current = this.store.getBinding(binding.id);
        if (!current?.attached || current.peerId !== binding.peerId || this.scope(current) !== card.scope || this.store.transferBlocksInput(binding.id)) throw new ActionRejectedError("Беседа отключена или задача переносится. Ответ не отправлен.");
        if (!sending(current))
          throw new ActionRejectedError("Вопрос уже закрыт или изменился. Обнови /questions.");
        this.requireConnection();
      };
      await this.desktop.answerQuestions!(binding, card.question, next.answers, operationId, async () => {
        if (!await this.gate.check(binding.peerId!, true)) throw new ActionRejectedError("Доступ к беседе не подтверждён. Ответ не отправлен.");
        assertDestination();
        attempted = true;
        return assertDestination;
      });
    } catch (error) {
      // Never replay an ambiguous answer after restart or another button click.
      const safe = error instanceof ActionRejectedError || !attempted && !(error instanceof UncertainActionError);
      this.store.finishOperation(operationId, safe ? "rejected" : "uncertain");
      if (sending(this.store.getBinding(binding.id)))
        this.save(binding, safe ? this.withButtons(binding, { ...card, status: "open" }) : { ...next, status: "uncertain", operationId });
      throw error;
    } finally { this.inFlight.delete(operationId); }
    // A reply acknowledges its own write even if that VK stream has gone away.
    // Rendering is a separate effect and cannot change the native outcome.
    this.store.atomic(() => {
      this.store.finishOperation(operationId, "accepted");
      accepted?.();
    });
    this.store.atomic(() => {
      if (sending(this.store.getBinding(binding.id))) this.save(binding, { ...next, status: "answered", operationId });
    });
  }
}
