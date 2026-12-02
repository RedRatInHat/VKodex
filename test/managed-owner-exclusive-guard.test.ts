import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { BridgeStore } from '../src/bridge/store.js';
import { BridgeRuntime } from '../src/bridge/runtime.js';
import { withDiagnosticSink, type DiagnosticRecord } from '../src/bridge/diagnostics.js';
import { observeAppServerTaskState } from '../src/codex/app-server-task-state.js';
import { ManagedOwnerExclusiveRouteGuard } from '../src/bridge/managed-owner-exclusive-guard.js';
import { ManagedClaimBoundVkIngress } from '../src/bridge/managed-claim-bound-vk-ingress.js';
import { ManagedWorkerControlRefusedError, ManagedWorkerControlUnknownError } from '../src/desktop/managed-worker-control-client.js';
import type { ManagedOwnerIngressResolver } from '../src/bridge/managed-owner-route-resolver.js';
import { createDesktopRouting } from '../src/desktop/desktop-routing.js';
import type { ManagedOwnerRouteObserver } from '../src/bridge/managed-owner-observed-task-state-transport.js';
import { RoutedCodexTasks } from '../src/core/codex-task-router.js';
import { ActionRejectedError, TaskNotOpenError, TaskOwnedByClientError, type CodexTasks, type TaskRef } from '../src/core/codex-tasks.js';
import { ObserverOnlyTaskStateTransport, RoutedTaskStateTransport, TaskStateConnections, type TaskStateTransport } from '../src/core/task-state.js';
import type { BridgeChat, View } from '../src/bridge/contracts.js';

const task = (sourceId = 'source-a'): TaskRef =>
  ({ hostId: 'local', threadId: 'managed-thread', sourceId });

test('health opens a missing native observation once after owner-busy command refusal, without replay', async () => {
  const store = new BridgeStore();
  const peerId = 2_000_000_017;
  const nativeTask = { hostId: 'local', threadId: 'native-thread', sourceId: '', sourceLabel: '.codex',
    title: 'Native fixture', workspace: 'C:\\Fixture', updatedAt: 1 };
  const binding = store.ensureBinding(nativeTask);
  store.setChat(binding.id, peerId, 17);
  let now = Date.now(), nativeOnline = false, launches = 0, writes = 0, profileStarts = 0;
  const snapshot = { kind: 'app-server', threadId: nativeTask.threadId, title: nativeTask.title,
    cwd: nativeTask.workspace, model: 'fixture-model', effort: 'low', runtimeStatus: 'active',
    context: null, questions: [], turns: [] };
  const native: TaskStateTransport = { readOnly: true, subscribe: (requested, onState) => ({
    task: requested, readOnly: true,
    async start() { if (!nativeOnline) throw new TaskNotOpenError(); onState(snapshot, true); },
    async verifyOwner() {}, diagnostic: () => ({ kind: 'native-observer' as const }), close() {},
  }), close() {} };
  const profile: TaskStateTransport = { subscribe: requested => ({ task: requested,
    async start() { profileStarts++; throw new TaskOwnedByClientError(); },
    async verifyOwner() {}, close() {},
  }), close() {} };
  const states = new RoutedTaskStateTransport(native, [{ owns: () => true, states: profile }]);
  const desktop = { listTasks: async () => [nativeTask],
    submitWithReceipt: async () => { writes++; throw new Error('refused command must not reach a writer'); },
    openNativeObservation: async (requested: TaskRef, assertCurrent: () => void, reserveOpen: () => boolean) => {
      assert.equal(requested.threadId, nativeTask.threadId);
      assertCurrent(); assert.equal(reserveOpen(), true); launches++; nativeOnline = true; return 'opened' as const;
    },
  } as unknown as CodexTasks;
  const chat = { members: async () => [101, -202],
    send: async () => ({ peerId, conversationMessageId: 1 }), edit: async () => {}, delete: async () => {} } as unknown as BridgeChat;
  const history = { enable() {}, disable() {}, poll: async () => null };
  const runtime = new BridgeRuntime({ ownerId: 101, groupId: 202 }, desktop, chat, store,
    { states, passiveStates: native, observe: observeAppServerTaskState, history }, () => now,
    undefined, undefined, 1,
    async () => ({ state: 'degraded', checkedAt: now, pid: 42, uptimeSeconds: 60, checks: [] }));
  try {
    const diagnostics: DiagnosticRecord[] = [];
    // Production's profile-owner callback records this exact failed resume
    // before routed native discovery reports that no client holds the task.
    store.recordConnectionDiagnostic(binding.id, { at: now, phase: 'resume', outcome: 'failed',
      reason: 'owner-busy', routeGeneration: 1 }, nativeTask);
    const input = { eventId: 'native-owner-refusal', peerId, senderId: 101, text: 'do not replay' };
    await runtime.handle(input);
    assert.equal(store.inputState(JSON.stringify([peerId, input.eventId])), 'done');
    assert.equal(store.byPeer(peerId)?.id, binding.id, 'the original local binding survives refusal');
    assert.equal(writes, 0);
    assert.ok(profileStarts >= 1);
    assert.ok(store.connectionDiagnostics(binding.id, nativeTask).some(event =>
      event.phase === 'resume' && event.reason === 'owner-busy'));
    assert.equal(store.getValue<{ kind: string }>(`route-failure:${binding.id}`)?.kind, 'no-active-owner');
    // An old attached lease is not proof of a current native owner.
    store.setValue(`task-lease:${binding.id}`, { state: 'attached', leaseSince: 1, lastEventAt: 1 });
    now += 60_000;
    await withDiagnosticSink(record => { diagnostics.push(record); }, () => runtime.tick(true, binding.id));
    for (let i = 0; i < 8; i++) await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(launches, 1, 'health requests only the configured native observation opening');
    assert.equal(writes, 0, 'health never submits the rejected command');
    assert.equal(store.inputState(JSON.stringify([peerId, input.eventId])), 'done');
    await withDiagnosticSink(record => { diagnostics.push(record); }, () => runtime.tick(true, binding.id));
    assert.equal(launches, 1, 'a repeated health tick cannot cycle the foreground window');
    assert.equal(store.getValue<{ lastObservedAt: number }>(`projection:${binding.id}`)?.lastObservedAt,
      now, 'readiness requires a real passive snapshot after opening');
    const health = (runtime as unknown as { runtimeHealth(): { bindings: readonly {
      nativeObservationRecovery?: { state: string } }[] } }).runtimeHealth();
    assert.equal(health.bindings[0]?.nativeObservationRecovery?.state, 'ready');
    assert.equal(store.getValue<{ state: string }>(`native-observation-recovery:${binding.id}`)?.state, 'recovered');
    assert.ok(diagnostics.some(record => record.event === 'connection.lifecycle'
      && record.stage === 'native-observation-recovery' && record.outcome === 'start'));
    assert.ok(diagnostics.some(record => record.event === 'connection.lifecycle'
      && record.stage === 'native-observation-recovery' && record.reason === 'passive-snapshot'
      && record.ready === true));
    assert.equal(JSON.stringify(diagnostics).includes(input.text), false, 'diagnostics cannot disclose VK input text');
    nativeOnline = false;
    (runtime as unknown as { closeSubscription(id: string): void }).closeSubscription(binding.id);
    assert.equal((runtime as unknown as { runtimeHealth(): { bindings: readonly {
      nativeObservationRecovery?: { state: string } }[] } }).runtimeHealth()
      .bindings[0]?.nativeObservationRecovery?.state, 'recovered',
    'a verified historical recovery survives normal idle stream release without claiming a current connection');
    now += 61_000;
    store.recordConnectionDiagnostic(binding.id, { at: now - 2, phase: 'resume', outcome: 'failed',
      reason: 'owner-busy', routeGeneration: 3 }, nativeTask);
    store.recordConnectionDiagnostic(binding.id, { at: now - 1, phase: 'resume', outcome: 'failed',
      reason: 'task-not-open', routeGeneration: 3 }, nativeTask);
    store.setValue(`route-failure:${binding.id}`, { at: now, kind: 'no-active-owner', origin: 'command', streamGeneration: 0 });
    await runtime.tick(true, binding.id);
    assert.equal(launches, 2, 'only a new outage after verified recovery can open the client again');
    assert.equal(writes, 0);
  } finally { await runtime.stop(); store.close(); }
});

test('native health recovery rejects stale, foreign, quarantined and superseded evidence', async () => {
  for (const blocked of ['legacy', 'generation', 'secondary', 'detached', 'creator', 'quarantine',
    'exclusive', 'transfer', 'foreground', 'connecting', 'confirmed'] as const) {
    const store = new BridgeStore();
    const peerId = 2_000_000_019;
    const candidate = { hostId: 'local', threadId: `native-${blocked}`, sourceId: blocked === 'secondary' ? 'other' : '',
      title: 'Native fixture', workspace: 'C:\\Fixture', rolloutPath: `C:\\Fixture\\${blocked}.jsonl`, updatedAt: 1 };
    const binding = store.ensureBinding(candidate); store.setChat(binding.id, peerId, 19);
    const now = Date.now(); let launches = 0;
    store.recordConnectionDiagnostic(binding.id, { at: now - 2, phase: 'resume', outcome: 'failed',
      reason: 'owner-busy', routeGeneration: 1 }, candidate);
    store.recordConnectionDiagnostic(binding.id, { at: now - 1, phase: 'resume', outcome: 'failed',
      reason: 'task-not-open', routeGeneration: 1 }, candidate);
    if (blocked === 'confirmed') store.recordConnectionDiagnostic(binding.id, {
      at: now, phase: 'resume', outcome: 'confirmed', routeGeneration: 2 }, candidate);
    store.setValue(`route-failure:${binding.id}`, { at: now, kind: 'no-active-owner', origin: 'command',
      ...(blocked === 'legacy' ? {} : { streamGeneration: 0 }) });
    if (blocked === 'generation') store.setValue(`stream-generation:${binding.id}`, 1);
    if (blocked === 'detached') store.setAttached(binding.id, false);
    if (blocked === 'exclusive') store.claimManagedOwner(binding.id, {
      ownerEpoch: randomUUID(), canonicalHome: candidate.workspace, familyRoot: candidate.threadId });
    if (blocked === 'transfer') store.transfer = () => ({ version: 2, phase: 'preparing' }) as never;
    const native: TaskStateTransport = { readOnly: true, subscribe: requested => ({ task: requested,
      readOnly: true, start: async () => { throw new TaskNotOpenError(); },
      verifyOwner: async () => {}, close() {} }), close() {} };
    const desktop = { listTasks: async () => [candidate], isCreationActive: () => blocked === 'creator',
      openNativeObservation: async () => { launches++; return 'opened' as const; } } as unknown as CodexTasks;
    const chat = { send: async () => ({ peerId, conversationMessageId: 1 }),
      edit: async () => {}, delete: async () => {} } as unknown as BridgeChat;
    const runtime = new BridgeRuntime({ ownerId: 101, groupId: 202 }, desktop, chat, store,
      { states: native, passiveStates: native, observe: observeAppServerTaskState,
        history: { enable() {}, disable() {}, poll: async () => null },
        ...(blocked === 'quarantine' ? { startupAdmission: { kind: 'predecessor-maintenance' as const,
          fenceId: 'fixture', snapshotSha256: 'fixture' } } : {}) }, () => now,
      undefined, undefined, 10_000_000,
      async () => ({ state: 'degraded', checkedAt: now, pid: 42, uptimeSeconds: 60, checks: [] }));
    try {
      if (blocked === 'foreground') (runtime as unknown as { pendingReacquire: Set<string> }).pendingReacquire.add(binding.id);
      if (blocked === 'connecting') (runtime as unknown as { connecting: Map<string, Promise<void>> })
        .connecting.set(binding.id, Promise.resolve());
      await runtime.tick(true, binding.id);
      assert.equal(launches, 0, `${blocked} must never launch a native client`);
    } finally { await runtime.stop(); store.close(); }
  }
});

test('native health recovery stays single-flight, bounds unconfirmed opens and keeps discovery after exhaustion', async () => {
  const store = new BridgeStore(); const peerId = 2_000_000_020;
  const candidate = { hostId: 'local', threadId: 'native-outage', sourceId: '', title: 'Native fixture',
    workspace: 'C:\\Fixture', updatedAt: 1 };
  const binding = store.ensureBinding(candidate); store.setChat(binding.id, peerId, 20);
  let now = Date.now(), probes = 0, launches = 0;
  let releaseProbe!: () => void;
  const probePending = new Promise<void>(resolve => { releaseProbe = resolve; });
  const evidence = (at: number, generation: number) => {
    store.recordConnectionDiagnostic(binding.id, { at, phase: 'resume', outcome: 'failed',
      reason: 'owner-busy', routeGeneration: generation }, candidate);
    store.recordConnectionDiagnostic(binding.id, { at: at + 1, phase: 'resume', outcome: 'failed',
      reason: 'task-not-open', routeGeneration: generation }, candidate);
    store.setValue(`route-failure:${binding.id}`, { at: at + 2, kind: 'no-active-owner', origin: 'command', streamGeneration: 0 });
  };
  evidence(now - 2, 1);
  const native: TaskStateTransport = { readOnly: true, subscribe: requested => ({ task: requested,
    readOnly: true, start: async () => { throw new TaskNotOpenError(); },
    verifyOwner: async () => {}, close() {} }), close() {} };
  const desktop = { listTasks: async () => [candidate],
    openNativeObservation: async (_requested: TaskRef, assertCurrent: () => void, reserveOpen: () => boolean) => {
      probes++; await probePending; assertCurrent();
      if (!reserveOpen()) return 'activation-unconfirmed' as const;
      assert.equal(store.getValue<{ openAttempts: number }>(`native-observation-recovery:${binding.id}`)?.openAttempts,
        launches + 1, 'each UI effect is durably reserved first');
      launches++; return 'opened' as const;
    } } as unknown as CodexTasks;
  const chat = { send: async () => ({ peerId, conversationMessageId: 1 }),
    edit: async () => {}, delete: async () => {} } as unknown as BridgeChat;
  const runtime = new BridgeRuntime({ ownerId: 101, groupId: 202 }, desktop, chat, store,
    { states: native, passiveStates: native, observe: observeAppServerTaskState,
      history: { enable() {}, disable() {}, poll: async () => null } }, () => now,
    undefined, undefined, 10_000_000,
    async () => ({ state: 'degraded', checkedAt: now, pid: 42, uptimeSeconds: 60, checks: [] }));
  try {
    await runtime.tick(false, binding.id);
    await new Promise<void>(resolve => setImmediate(resolve));
    await runtime.tick(false, binding.id);
    assert.equal(probes, 1, 'a pending native discovery remains single-flight');
    assert.equal(launches, 0, 'a pending discovery has not opened the client');
    releaseProbe();
    await runtime.tick(true, binding.id);
    assert.equal(launches, 1);
    now += 61_000; evidence(now - 2, 2);
    await runtime.tick(true, binding.id);
    assert.equal(launches, 2, 'a missing owner after an ACK permits the remaining bounded attempt');
    assert.equal(probes, 2);
    for (let i = 0; i < 2; i++) {
      now += 61_000; evidence(now - 2, 3 + i);
      await runtime.tick(true, binding.id);
    }
    assert.equal(launches, 2, 'fresh failure timestamps cannot reset the outage budget');
    assert.equal(probes, 4, 'read-only discovery continues after popup exhaustion');
    assert.equal(store.getValue<{ state: string }>(`native-observation-recovery:${binding.id}`)?.state, 'activation-unconfirmed');
  } finally { await runtime.stop(); store.close(); }
});

test('native health preserves recovery budget across restart, generation and legacy unknown results', async () => {
  const store = new BridgeStore(); const peerId = 2_000_000_023;
  const candidate = { hostId: 'local', threadId: 'native-discovery-retry', sourceId: '', title: 'Native fixture',
    workspace: 'C:\\Fixture', updatedAt: 1 };
  const binding = store.ensureBinding(candidate); store.setChat(binding.id, peerId, 23);
  let now = Date.now(), probes = 0, launches = 0;
  store.setValue(`route-failure:${binding.id}`, { at: now, kind: 'no-active-owner', origin: 'command', streamGeneration: 0 });
  const native: TaskStateTransport = { readOnly: true, subscribe: requested => ({ task: requested,
    readOnly: true, start: async () => { throw new TaskNotOpenError(); },
    verifyOwner: async () => {}, close() {} }), close() {} };
  const desktop = { listTasks: async () => [candidate],
    openNativeObservation: async (_requested: TaskRef, assertCurrent: () => void, reserveOpen: () => boolean) => {
      assertCurrent(); probes++;
      assert.equal(store.getValue<{ state: string }>(`native-observation-recovery:${binding.id}`)?.state, 'attempted');
      if (probes === 1) return 'discovery-unavailable';
      if (!reserveOpen()) return 'activation-unconfirmed';
      launches++; return 'opened';
    } } as unknown as CodexTasks;
  const chat = { send: async () => ({ peerId, conversationMessageId: 1 }),
    edit: async () => {}, delete: async () => {} } as unknown as BridgeChat;
  const makeRuntime = () => new BridgeRuntime({ ownerId: 101, groupId: 202 }, desktop, chat, store,
    { states: native, passiveStates: native, observe: observeAppServerTaskState,
      history: { enable() {}, disable() {}, poll: async () => null } }, () => now,
    undefined, undefined, 10_000_000,
    async () => ({ state: 'degraded', checkedAt: now, pid: 42, uptimeSeconds: 60, checks: [] }));
  let runtime = makeRuntime();
  try {
    await runtime.tick(true, binding.id);
    assert.equal(probes, 1); assert.equal(launches, 0);
    await runtime.stop(); runtime = makeRuntime();
    now += 59_000; await runtime.tick(true, binding.id);
    assert.equal(probes, 1, 'read-only discovery respects the existing cooldown');
    now += 2_000; await runtime.tick(true, binding.id);
    assert.equal(probes, 2, 'a failed read-only probe does not consume recovery forever');
    assert.equal(launches, 1);
    const saved = store.getValue<Record<string, unknown>>(`native-observation-recovery:${binding.id}`)!;
    const { openAttempts: _attempts, lastOpenAt: _lastOpen, ...legacy } = saved;
    store.setValue(`native-observation-recovery:${binding.id}`, { ...legacy, state: 'unknown' });
    store.setValue(`stream-generation:${binding.id}`, 1);
    store.setValue(`route-failure:${binding.id}`, { at: now, kind: 'no-active-owner', origin: 'command', streamGeneration: 1 });
    await runtime.stop(); runtime = makeRuntime(); now += 61_000;
    await runtime.tick(true, binding.id);
    assert.equal(probes, 3, 'legacy unknown results permit fresh discovery after restart');
    assert.equal(launches, 2, 'legacy unknown conservatively consumes one of two opens');
    await runtime.stop();
    store.ensureBinding({ ...candidate, rolloutPath: 'C:\\Fixture\\rotated.jsonl' });
    runtime = makeRuntime(); now += 61_000;
    await runtime.tick(true, binding.id);
    assert.equal(probes, 4);
    assert.equal(launches, 2, 'restart, stream generation and rollout rotation cannot replenish the budget');
    assert.equal(store.getValue<{ openAttempts: number }>(`native-observation-recovery:${binding.id}`)?.openAttempts, 2);
  } finally { await runtime.stop(); store.close(); }
});

test('native recovery recognizes equivalent Windows rollout paths after opening but rejects a different file', async () => {
  for (const equivalent of [true, false]) {
    const store = new BridgeStore(); const peerId = 2_000_000_024;
    const candidate = { hostId: 'local', threadId: 'native-path-refresh', sourceId: '', title: 'Native fixture',
      workspace: 'C:\\Fixture', rolloutPath: 'C:\\Fixture\\sessions\\task.jsonl', updatedAt: 1 };
    const binding = store.ensureBinding(candidate); store.setChat(binding.id, peerId, 24);
    const now = Date.now(); let online = false, opens = 0;
    let listed = candidate;
    store.setValue(`route-failure:${binding.id}`, { at: now, kind: 'no-active-owner', origin: 'command', streamGeneration: 0 });
    const snapshot = { kind: 'app-server', threadId: candidate.threadId, title: candidate.title,
      cwd: candidate.workspace, model: 'fixture-model', effort: 'low', runtimeStatus: 'active',
      context: null, questions: [], turns: [] };
    const native: TaskStateTransport = { readOnly: true, subscribe: (requested, onState) => ({ task: requested,
      readOnly: true, start: async () => { if (!online) throw new TaskNotOpenError(); onState(snapshot, true); },
      verifyOwner: async () => {}, diagnostic: () => ({ kind: 'native-observer' as const }), close() {} }), close() {} };
    const desktop = { listTasks: async () => [listed], requireNativeExecution() {},
      openNativeObservation: async (_task: TaskRef, assertCurrent: () => void, reserveOpen: () => boolean) => {
        assertCurrent(); assert.equal(reserveOpen(), true); opens++; online = true;
        listed = { ...candidate, rolloutPath: equivalent ? `\\\\?\\${candidate.rolloutPath}`
          : 'C:\\Fixture\\sessions\\different.jsonl' };
        return 'opened' as const;
      } } as unknown as CodexTasks;
    const chat = { send: async () => ({ peerId, conversationMessageId: 1 }),
      edit: async () => {}, delete: async () => {} } as unknown as BridgeChat;
    const runtime = new BridgeRuntime({ ownerId: 101, groupId: 202 }, desktop, chat, store,
      { states: native, passiveStates: native, observe: observeAppServerTaskState,
        history: { enable() {}, disable() {}, poll: async () => null } }, () => now,
      undefined, undefined, 10_000_000,
      async () => ({ state: 'degraded', checkedAt: now, pid: 42, uptimeSeconds: 60, checks: [] }));
    try {
      await runtime.tick(true, binding.id);
      await runtime.tick(true, binding.id);
      const recovered = store.getValue<{ state: string; openAttempts: number }>(`native-observation-recovery:${binding.id}`)!;
      assert.equal(recovered.state, equivalent ? 'recovered' : 'opened',
        equivalent ? 'the same file spelling must not strand a verified native recovery' : 'another file is not the same recovery scope');
      assert.equal(recovered.openAttempts, 1);
      if (equivalent) {
        assert.equal(store.nativeExecutionRequired(store.getBinding(binding.id)!), true,
          'native policy uses the refreshed catalog Binding, not stale raw path spelling');
        assert.equal((runtime as unknown as { runtimeHealth(): { bindings: readonly {
          connected: boolean; nativeObservationRecovery?: { state: string } }[] } }).runtimeHealth()
          .bindings[0]?.nativeObservationRecovery?.state, 'ready');
      }
      assert.equal(opens, 1);
    } finally { await runtime.stop(); store.close(); }
  }
});

test('a passive snapshot cannot mark native recovery ready after an exclusive claim appears', async () => {
  const store = new BridgeStore(); const peerId = 2_000_000_021; const now = Date.now();
  const candidate = { hostId: 'local', threadId: 'native-claim-race', sourceId: '', title: 'Native fixture',
    workspace: 'C:\\Fixture', updatedAt: 1 };
  const binding = store.ensureBinding(candidate); store.setChat(binding.id, peerId, 21);
  store.recordConnectionDiagnostic(binding.id, { at: now - 2, phase: 'resume', outcome: 'failed',
    reason: 'owner-busy', routeGeneration: 1 }, candidate);
  store.recordConnectionDiagnostic(binding.id, { at: now - 1, phase: 'resume', outcome: 'failed',
    reason: 'task-not-open', routeGeneration: 1 }, candidate);
  store.setValue(`route-failure:${binding.id}`, { at: now, kind: 'no-active-owner', origin: 'command', streamGeneration: 0 });
  let snapshots = 0;
  const snapshot = { kind: 'app-server', threadId: candidate.threadId, title: candidate.title,
    cwd: candidate.workspace, model: 'fixture-model', effort: 'low', runtimeStatus: 'active',
    context: null, questions: [], turns: [] };
  const native: TaskStateTransport = { readOnly: true, subscribe: (requested, onState) => ({ task: requested,
    readOnly: true, start: async () => { snapshots++; onState(snapshot, true); },
    verifyOwner: async () => {}, diagnostic: () => ({ kind: 'native-observer' as const }), close() {} }), close() {} };
  const desktop = { listTasks: async () => [candidate],
    openNativeObservation: async () => {
      store.claimManagedOwner(binding.id, { ownerEpoch: randomUUID(), canonicalHome: candidate.workspace,
        familyRoot: candidate.threadId });
      return 'opened' as const;
    } } as unknown as CodexTasks;
  const chat = { send: async () => ({ peerId, conversationMessageId: 1 }),
    edit: async () => {}, delete: async () => {} } as unknown as BridgeChat;
  const runtime = new BridgeRuntime({ ownerId: 101, groupId: 202 }, desktop, chat, store,
    { states: native, passiveStates: native, observe: observeAppServerTaskState,
      history: { enable() {}, disable() {}, poll: async () => null } }, () => now,
    undefined, undefined, 10_000_000,
    async () => ({ state: 'degraded', checkedAt: now, pid: 42, uptimeSeconds: 60, checks: [] }));
  try {
    await runtime.tick(true, binding.id);
    await runtime.tick(true, binding.id);
    assert.equal(snapshots, 1, 'the fixture offered a passive frame after the claim appeared');
    assert.equal(store.getValue<{ state: string }>(`native-observation-recovery:${binding.id}`)?.state, 'opened');
    assert.notEqual((runtime as unknown as { runtimeHealth(): { bindings: readonly {
      nativeObservationRecovery?: { state: string } }[] } }).runtimeHealth()
      .bindings[0]?.nativeObservationRecovery?.state, 'ready');
  } finally { await runtime.stop(); store.close(); }
});

test('native opening rechecks task, transfer and foreground fences after asynchronous discovery', async () => {
  for (const changed of ['generation', 'transfer', 'foreground', 'detached', 'stopped', 'postlaunch'] as const) {
    const store = new BridgeStore(); const peerId = 2_000_000_022; let now = Date.now();
    const candidate = { hostId: 'local', threadId: `native-race-${changed}`, sourceId: '',
      title: 'Native fixture', workspace: 'C:\\Fixture', updatedAt: 1 };
    const binding = store.ensureBinding(candidate); store.setChat(binding.id, peerId, 22);
    store.recordConnectionDiagnostic(binding.id, { at: now - 2, phase: 'resume', outcome: 'failed',
      reason: 'owner-busy', routeGeneration: 1 }, candidate);
    store.recordConnectionDiagnostic(binding.id, { at: now - 1, phase: 'resume', outcome: 'failed',
      reason: 'task-not-open', routeGeneration: 1 }, candidate);
    store.setValue(`route-failure:${binding.id}`, { at: now, kind: 'no-active-owner', origin: 'command', streamGeneration: 0 });
    let launches = 0, scopeChecks = 0; let runtime!: BridgeRuntime;
    const native: TaskStateTransport = { readOnly: true, subscribe: requested => ({ task: requested,
      readOnly: true, start: async () => { throw new TaskNotOpenError(); },
      verifyOwner: async () => {}, close() {} }), close() {} };
    const desktop = { listTasks: async () => [candidate],
      openNativeObservation: async (_requested: TaskRef, assertCurrent: () => void, reserveOpen: () => boolean) => {
        scopeChecks++; await Promise.resolve();
        if (changed === 'postlaunch') {
          assertCurrent(); if (!reserveOpen()) return 'activation-unconfirmed' as const;
          launches++;
          (runtime as unknown as { pendingReacquire: Set<string> }).pendingReacquire.add(binding.id);
          assertCurrent();
        }
        if (changed === 'generation') store.setValue(`stream-generation:${binding.id}`, 1);
        if (changed === 'transfer') store.transfer = () => ({ version: 2, phase: 'preparing' }) as never;
        if (changed === 'foreground') (runtime as unknown as { pendingReacquire: Set<string> })
          .pendingReacquire.add(binding.id);
        if (changed === 'detached') store.setAttached(binding.id, false);
        if (changed === 'stopped') (runtime as unknown as { stopped: boolean }).stopped = true;
        assertCurrent(); if (!reserveOpen()) return 'activation-unconfirmed' as const;
        launches++; return 'opened' as const;
      } } as unknown as CodexTasks;
    const chat = { send: async () => ({ peerId, conversationMessageId: 1 }),
      edit: async () => {}, delete: async () => {} } as unknown as BridgeChat;
    runtime = new BridgeRuntime({ ownerId: 101, groupId: 202 }, desktop, chat, store,
      { states: native, passiveStates: native, observe: observeAppServerTaskState,
        history: { enable() {}, disable() {}, poll: async () => null } }, () => now,
      undefined, undefined, 10_000_000,
      async () => ({ state: 'degraded', checkedAt: now, pid: 42, uptimeSeconds: 60, checks: [] }));
    try {
      await runtime.tick(true, binding.id);
      assert.equal(scopeChecks, 1, `${changed} must be discovered only once`);
      assert.equal(launches, changed === 'postlaunch' ? 1 : 0,
        `${changed} invalidates the launch fence after an await`);
      if (changed === 'postlaunch') {
        (runtime as unknown as { pendingReacquire: Set<string> }).pendingReacquire.delete(binding.id);
        assert.equal(store.getValue<{ state: string }>(`native-observation-recovery:${binding.id}`)?.state, 'unknown');
        now += 61_000;
        store.recordConnectionDiagnostic(binding.id, { at: now - 2, phase: 'resume', outcome: 'failed',
          reason: 'owner-busy', routeGeneration: 2 }, candidate);
        store.recordConnectionDiagnostic(binding.id, { at: now - 1, phase: 'resume', outcome: 'failed',
          reason: 'task-not-open', routeGeneration: 2 }, candidate);
        store.setValue(`route-failure:${binding.id}`, { at: now, kind: 'no-active-owner', origin: 'command', streamGeneration: 0 });
        await runtime.tick(true, binding.id);
        assert.equal(launches, 2, 'unknown postlaunch effect consumes its budget before a bounded retry');
        assert.equal(scopeChecks, 2);
        (runtime as unknown as { pendingReacquire: Set<string> }).pendingReacquire.delete(binding.id);
        now += 61_000;
        await runtime.tick(true, binding.id);
        assert.equal(launches, 2, 'two unknown effects cannot be followed by a third popup');
      }
    } finally { await runtime.stop(); store.close(); }
  }
});

test('claimed facade classifies unavailable pre-submit admission as rejection without reserving authority', async () => {
  for (const error of [new ManagedWorkerControlRefusedError(), new ManagedWorkerControlUnknownError(), new Error('read unavailable'), null]) {
    const store = new BridgeStore(), operationId = randomUUID();
    const binding = store.ensureBinding({ ...task(), title: 'prewrite fixture', workspace: 'C:\\Fixture', updatedAt: 1 });
    const claim = store.transitionManagedOwner(store.claimManagedOwner(binding.id, { ownerEpoch: randomUUID(),
      canonicalHome: 'C:\\Fixture', familyRoot: task().threadId }), 'ready', { backendGeneration: 1,
      registryRevision: 3, endpointRef: randomUUID(), host: { pid: 1, birthTicks: '1' }, backend: { pid: 2, birthTicks: '2' } });
    store.recordOperation(operationId, task());
    let writes = 0;
    const scope = { ownerEpoch: claim.ownerEpoch, taskId: claim.threadId, backendGeneration: 1,
      registryRevision: 3, endpointRef: claim.evidence.endpointRef!, claimId: claim.id, claimRevision: claim.revision };
    const resolver = { isCurrent: () => true, resolveIngress: async () => ({ kind: 'statically-qualified', claim,
      scope, client: { ingressStatusClaimed: async () => { if (error) throw error;
        return { ...scope, capability: 'stock-idle-queue-v2', admissionOpen: true }; },
      submitVkClaimed: async () => { writes++; return { submissionId: 'unexpected' }; } } }),
    resolveOutcome: async () => { throw new Error('unused'); } } as unknown as ManagedOwnerIngressResolver;
    const ingress = new ManagedClaimBoundVkIngress(store, resolver);
    try {
      await assert.rejects(ingress.submitWithReceipt({ task: task(), operationId, text: 'fixture',
        beforeSend: async () => { if (!error) store.setValue(`stream-generation:${binding.id}`, store.streamGeneration(binding.id) + 1); } }), ActionRejectedError);
      assert.equal(store.hasManagedOperationAuthority(task(), operationId), false);
      assert.equal(writes, 0, 'failure during read-only admission has no mutating attempt');
    } finally { store.close(); }
  }
});

test('original durable managed accepted receipt survives unavailable worker without a status RPC', async () => {
  const store = new BridgeStore(), operationId = randomUUID();
  const binding = store.ensureBinding({ ...task(), title: 'receipt fixture', workspace: 'C:\\Fixture', updatedAt: 1 });
  const claim = store.transitionManagedOwner(store.claimManagedOwner(binding.id, { ownerEpoch: randomUUID(),
    canonicalHome: 'C:\\Fixture', familyRoot: task().threadId }), 'ready', { backendGeneration: 1,
    registryRevision: 3, endpointRef: randomUUID(), host: { pid: 1, birthTicks: '1' }, backend: { pid: 2, birthTicks: '2' } });
  store.recordOperation(operationId, task());
  store.captureManagedOperationAuthority(operationId, task(), claim, store.streamGeneration(binding.id));
  store.rememberManagedQueueReceipt(task(), operationId, 'actual-receipt');
  store.settlePromptDispatch(operationId, 'uncertain');
  let reads = 0;
  const resolver = { isCurrent: () => false, resolveIngress: async () => { throw new Error('no ingress'); },
    resolveOutcome: async () => { reads++; return { kind: 'unavailable', claim }; } } as ManagedOwnerIngressResolver;
  const ingress = new ManagedClaimBoundVkIngress(store, resolver);
  try {
    assert.deepEqual(await ingress.findQueuedSubmissionOutcome(task(), operationId), { state: 'accepted', submissionId: 'actual-receipt' });
    assert.equal(reads, 0, 'durable ACK is already a fact, worker liveness is only needed for terminal proof');
    assert.equal(store.managedQueueReceipt(operationId)?.state, 'accepted');
    await assert.rejects(ingress.scanTerminalQueuedInput(task(), operationId, null));
    assert.equal(store.managedQueueReceipt(operationId)?.state, 'accepted', 'unavailable terminal proof never clears debt');
    const db = (store as unknown as { db: import('better-sqlite3').Database }).db;
    for (const [state, id, turnId] of [['unknown', 'actual-receipt', null], ['accepted', '', null],
      ['accepted', 'actual-receipt', 'foreign-terminal'], ['settled', 'actual-receipt', null]]) {
      db.prepare('UPDATE bridge_managed_queue_receipts SET state = ?, submission_id = ?, terminal_turn_id = ? WHERE operation_id = ?')
        .run(state, id, turnId, operationId);
      await assert.rejects(ingress.findQueuedSubmissionOutcome(task(), operationId), /corrupt/i,
        'corrupt persisted receipt cannot attest acceptance');
    }
  } finally { store.close(); }
});

test('health settles original uncertain managed dispatch after binding detaches without replay or projection', async () => {
  const store = new BridgeStore(), operationId = randomUUID(), peerId = 2_000_000_074;
  const desktopTask = { ...task(), title: 'original dispatch', workspace: 'C:\\Fixture', updatedAt: 1 };
  const binding = store.ensureBinding(desktopTask); store.setChat(binding.id, peerId, 74);
  const claim = store.transitionManagedOwner(store.claimManagedOwner(binding.id, { ownerEpoch: randomUUID(),
    canonicalHome: desktopTask.workspace, familyRoot: task().threadId }), 'ready', { backendGeneration: 1,
    registryRevision: 3, endpointRef: randomUUID(), host: { pid: 1, birthTicks: '1' }, backend: { pid: 2, birthTicks: '2' } });
  store.recordOperation(operationId, desktopTask, 'original-inbox-fixture', binding.id, 1);
  const authority = store.captureManagedOperationAuthority(operationId, desktopTask, claim, store.streamGeneration(binding.id));
  store.settlePromptDispatch(operationId, 'uncertain');
  store.stopStreaming(binding.id);
  store.retireManagedOwner(store.transitionManagedOwner(claim, 'handoff_pending'));
  let originalReads = 0, fallback = 0;
  const delegate = { isReady: () => false, ensureOpen: async () => { throw new Error('no writer'); },
    submitWithReceipt: async () => { throw new Error('no replay'); },
    ownsOperation: (requested: TaskRef, id: string) => store.hasManagedOperationAuthority(requested, id),
    findQueuedSubmissionOutcome: async (requested: TaskRef, id: string) => {
      assert.deepEqual(requested, authority.claim); assert.equal(id, operationId); originalReads++;
      store.rememberManagedQueueReceipt(requested, id, 'original-accepted');
      return { state: 'accepted' as const, submissionId: 'original-accepted' };
    }, scanTerminalQueuedInput: async () => ({ done: true as const, turnId: null }) };
  const guard = new ManagedOwnerExclusiveRouteGuard(store, undefined, delegate);
  const routed = new RoutedCodexTasks({ findAcceptedInput: async () => { fallback++; return null; },
    findQueuedSubmissionOutcome: async () => { fallback++; return null; } } as unknown as CodexTasks, [guard]);
  const states: TaskStateTransport = { readOnly: true, subscribe: () => { throw new Error('not used'); }, close() {} };
  const chat = { send: async () => ({ peerId, conversationMessageId: 1 }), edit: async () => {}, delete: async () => {} } as unknown as BridgeChat;
  const runtime = new BridgeRuntime({ ownerId: 101, groupId: 202 }, routed, chat, store, { states,
    observe: observeAppServerTaskState, history: { enable() {}, disable() {}, poll: async () => null } }, () => 100_000);
  try {
    (runtime as unknown as { reconcileUncertainOperation(): void }).reconcileUncertainOperation();
    for (let i = 0; i < 8; i++) await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(originalReads, 1);
    assert.equal(store.operationState(operationId), 'accepted', 'original fact survives detachment');
    assert.equal(store.queuedInputs(binding.id).length, 0, 'no projection into detached/new generation');
    assert.equal(store.managedQueueReceipt(operationId)?.state, 'accepted', 'terminal proof remains outstanding');
    assert.equal(fallback, 0); assert.equal(store.pendingDeliveries().length, 0);
    const mismatched = { ...authority, claim: { ...authority.claim, sourceId: 'foreign-source' } };
    (store as unknown as { db: import('better-sqlite3').Database }).db.prepare(
      'UPDATE bridge_managed_operation_authorities SET authority = ? WHERE operation_id = ?')
      .run(JSON.stringify(mismatched), operationId);
    assert.throws(() => store.managedOperationAuthorityById(operationId), /corrupt/i,
      'existing but mismatched original authority is never absent/legacy');
  } finally { await runtime.stop(); guard.states.close(); store.close(); }
});

test('health reconciles original managed ACK debt after stream generation changes and claim retirement', async () => {
  const store = new BridgeStore();
  const desktopTask = { ...task(), title: 'receipt fixture', workspace: 'C:\\Fixture', updatedAt: 1 };
  const binding = store.ensureBinding(desktopTask), operationId = randomUUID();
  const peerId = 2_000_000_073;
  store.setChat(binding.id, peerId, 73);
  const claim = store.transitionManagedOwner(store.claimManagedOwner(binding.id, {
    ownerEpoch: randomUUID(), canonicalHome: desktopTask.workspace, familyRoot: desktopTask.threadId }),
  'ready', { backendGeneration: 1, registryRevision: 3, endpointRef: randomUUID(),
    host: { pid: 1, birthTicks: '1' }, backend: { pid: 2, birthTicks: '2' } });
  store.recordOperation(operationId, desktopTask);
  const authority = store.captureManagedOperationAuthority(operationId, desktopTask, claim,
    store.streamGeneration(binding.id));
  // The worker accepted the wire write, but the original projection has already changed.
  store.setValue(`stream-generation:${binding.id}`, authority.streamGeneration + 1);
  const corruptId = randomUUID();
  // A damaged earlier debt must not prevent independent later debt checks.
  store.recordOperation(corruptId, desktopTask);
  store.captureManagedOperationAuthority(corruptId, desktopTask, claim, authority.streamGeneration + 1);
  store.rememberManagedQueueReceipt(desktopTask, corruptId, 'corrupt-receipt');
  (store as unknown as { db: import('better-sqlite3').Database }).db.prepare(
    'UPDATE bridge_managed_operation_authorities SET authority = ? WHERE operation_id = ?').run('{', corruptId);
  store.rememberManagedQueueReceipt(desktopTask, operationId, 'actual-receipt');
  store.settlePromptDispatch(operationId, 'accepted');
  store.rememberQueuedInput(binding.id, operationId, 'actual-receipt');
  assert.equal(store.queuedInputs(binding.id).length, 0, 'old receipt is not a new-stream queued marker');
  store.retireManagedOwner(store.transitionManagedOwner(claim, 'handoff_pending'));
  let scans = 0, fallback = 0, time = 100_000, terminal = false;
  const states: TaskStateTransport = { readOnly: true, subscribe: requested => ({ task: requested,
    readOnly: true, start: async () => {}, verifyOwner: async () => {}, close() {} }), close() {} };
  const delegate = { isReady: () => false, ensureOpen: async () => { throw new Error('no writer'); },
    submitWithReceipt: async () => { throw new Error('no replay'); },
    ownsOperation: (requested: TaskRef, id: string) => store.hasManagedOperationAuthority(requested, id),
    findQueuedSubmissionOutcome: async () => ({ state: 'accepted' as const, submissionId: 'actual-receipt' }),
    scanTerminalQueuedInput: async (requested: TaskRef, id: string) => {
      assert.deepEqual(requested, authority.claim); assert.equal(id, operationId); scans++;
      return { done: true as const, turnId: terminal ? 'actual-terminal' : null };
    } };
  const guard = new ManagedOwnerExclusiveRouteGuard(store, undefined, delegate);
  const routed = new RoutedCodexTasks({ listTasks: async () => [desktopTask],
    scanTerminalQueuedInput: async () => { fallback++; throw new Error('foreign history'); } } as unknown as CodexTasks, [guard]);
  const chat = { send: async () => ({ peerId, conversationMessageId: 1 }), edit: async () => {}, delete: async () => {} } as unknown as BridgeChat;
  const runtime = new BridgeRuntime({ ownerId: 101, groupId: 202 }, routed, chat, store, { states,
    observe: observeAppServerTaskState, history: { enable() {}, disable() {}, poll: async () => null } },
  () => time, undefined, undefined, 10_000_000);
  const drain = async () => { await runtime.tick(false);
    for (let i = 0; i < 8; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
  try {
    await drain();
    assert.equal(scans, 1, 'health scans original accepted receipt independently of current projection');
    assert.equal(store.managedQueueReceipt(operationId)?.state, 'accepted', 'negative history never clears ACK debt');
    terminal = true; time += 60 * 60_000 + 1;
    await drain();
    assert.deepEqual(store.managedQueueReceipt(operationId), {
      state: 'settled', submissionId: 'actual-receipt', turnId: 'actual-terminal' });
    assert.equal(store.queuedInputs(binding.id).length, 0);
    assert.equal(fallback, 0, 'retirement cannot redirect canonical proof to the current owner');
    assert.deepEqual(store.managedOperationAuthority(desktopTask, operationId), authority);
    time += 30_001; await drain(); assert.equal(scans, 2, 'settled debt is not scanned again');
  } finally { await runtime.stop(); guard.states.close(); store.close(); }
});

test('sole managed guard sends foreground once and resolves original operations after claim retirement', async () => {
  const store = new BridgeStore();
  const binding = store.ensureBinding({ ...task(), title: 'fixture', workspace: 'C:\\Fixture', updatedAt: 1 });
  const registering = store.claimManagedOwner(binding.id, { ownerEpoch: randomUUID(), canonicalHome: 'C:\\Fixture', familyRoot: task().threadId });
  const claim = store.transitionManagedOwner(registering, 'ready', { backendGeneration: 1,
    registryRevision: 3, endpointRef: randomUUID(), host: { pid: 1, birthTicks: '1' }, backend: { pid: 2, birthTicks: '2' } });
  const operationId = randomUUID();
  let fallback = 0, sent = 0;
  const delegate = { isReady: () => true, ensureOpen: async () => {},
    submitWithReceipt: async () => { sent++; return { mode: 'queue' as const, submissionId: 'actual-receipt' }; },
    ownsOperation: (_task: TaskRef, id: string) => id === operationId,
    findQueuedSubmissionOutcome: async () => ({ state: 'accepted' as const, submissionId: 'actual-receipt' }),
    scanTerminalQueuedInput: async () => ({ done: true as const, turnId: 'terminal-turn' }) };
  const guard = new ManagedOwnerExclusiveRouteGuard(store, undefined, delegate);
  const routed = new RoutedCodexTasks({ findQueuedSubmissionOutcome: async () => { fallback++; return null; } } as unknown as CodexTasks, [guard]);
  try {
    assert.deepEqual(await routed.submitWithReceipt({ task: task(), operationId, text: 'fixture text' }),
      { mode: 'queue', submissionId: 'actual-receipt' });
    store.retireManagedOwner(store.transitionManagedOwner(claim, 'handoff_pending'));
    assert.equal(guard.owns(task()), false, 'historical operation never captures fresh commands');
    assert.deepEqual(await routed.findQueuedSubmissionOutcome(task(), operationId), { state: 'accepted', submissionId: 'actual-receipt' });
    assert.deepEqual(await routed.scanTerminalQueuedInput(task(), operationId, null), { done: true, turnId: 'terminal-turn' });
    assert.equal(fallback, 0); assert.equal(sent, 1);
  } finally { guard.states.close(); store.close(); }
});

test('passive production routing fences every exclusive owner, not just managed claims', () => {
  const store = new BridgeStore();
  let subscribed = 0;
  const native: TaskStateTransport = { readOnly: true, subscribe: requested => {
    subscribed++;
    return { task: requested, readOnly: true, start: async () => {}, verifyOwner: async () => {}, close() {} };
  }, close() {} };
  const exclusive = { routingPolicy: 'exclusive' as const, owns: (requested: TaskRef) => requested.sourceId === 'source-a',
    states: { subscribe: native.subscribe, close() {} } } as import('../src/core/codex-task-router.js').CodexTaskOwner &
      import('../src/core/task-state.js').TaskStateOwnerRoute;
  const routed = createDesktopRouting({} as CodexTasks, native, [exclusive], store);
  try {
    assert.throws(() => routed.passiveStates!.subscribe(task(), () => {}, () => {}), ActionRejectedError);
    assert.equal(subscribed, 0);
    routed.passiveStates!.subscribe(task('other-source'), () => {}, () => {}).close();
    assert.equal(subscribed, 1, 'fence is task scoped');
  } finally { routed.states.close(); store.close(); }
});

test('passive observation retires if an exclusive claim appears before start or during a stream', async () => {
  for (const phase of ['before-start', 'during-stream'] as const) {
    let blocked = false, started = 0, verified = 0, closed = 0;
    let emit!: (state: Record<string, unknown>, initial: boolean) => void;
    const native: TaskStateTransport = { readOnly: true, subscribe: (requested, onState) => {
      emit = onState;
      return { task: requested, readOnly: true, start: async () => { started++; onState({ value: 'initial' }, true); },
        verifyOwner: async () => { verified++; }, close() { closed++; } };
    }, close() {} };
    const transport = new ObserverOnlyTaskStateTransport(native, () => blocked);
    const seen: string[] = [], errors: Error[] = [];
    const stream = transport.subscribe(task(), state => seen.push(String(state.value)), error => errors.push(error));
    try {
      if (phase === 'during-stream') await stream.start();
      blocked = true;
      if (phase === 'before-start') await assert.rejects(stream.start(), ActionRejectedError);
      emit({ value: 'stale' }, false);
      emit({ value: 'stale-again' }, false);
      await assert.rejects(stream.verifyOwner(), ActionRejectedError);
      assert.equal(started, phase === 'before-start' ? 0 : 1);
      assert.equal(verified, 0);
      assert.deepEqual(seen, phase === 'before-start' ? [] : ['initial']);
      assert.equal(errors.length, 1, 'claim loss is reported only once');
      assert.equal(closed, 1, 'upstream is retired immediately');
      blocked = false;
      await assert.rejects(stream.start(), ActionRejectedError, 'retiring a claim cannot resurrect the old stream');
    } finally { stream.close(); transport.close(); }
    assert.equal(closed, 1);
  }
});

test('passive start and verification recheck claims after asynchronous native work', async () => {
  for (const phase of ['start', 'verify'] as const) {
    let blocked = false, release!: () => void, closed = 0;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const native: TaskStateTransport = { readOnly: true, subscribe: requested => ({
      task: requested, readOnly: true, start: async () => { if (phase === 'start') await pending; },
      verifyOwner: async () => { if (phase === 'verify') await pending; }, close() { closed++; },
    }), close() {} };
    const transport = new ObserverOnlyTaskStateTransport(native, () => blocked);
    const errors: Error[] = [];
    const stream = transport.subscribe(task(), () => {}, error => errors.push(error));
    try {
      if (phase === 'verify') await stream.start();
      const work = phase === 'start' ? stream.start() : stream.verifyOwner();
      blocked = true; release();
      await assert.rejects(work, ActionRejectedError);
      assert.equal(closed, 1);
      assert.equal(errors.length, 1);
    } finally { stream.close(); transport.close(); }
  }
});

test('an unreadable passive claim retires the stream even if cleanup and the error observer throw', async () => {
  let unreadable = false, closed = 0, errors = 0;
  let emit!: (state: Record<string, unknown>, initial: boolean) => void;
  const native: TaskStateTransport = { readOnly: true, subscribe: (requested, onState) => {
    emit = onState;
    return { task: requested, readOnly: true, start: async () => {}, verifyOwner: async () => {},
      close() { closed++; throw new Error('fixture cleanup error'); } };
  }, close() {} };
  const transport = new ObserverOnlyTaskStateTransport(native, () => {
    if (unreadable) throw new Error('fixture claim read error');
    return false;
  });
  const seen: unknown[] = [];
  const stream = transport.subscribe(task(), state => seen.push(state), () => { errors++; throw new Error('fixture observer error'); });
  await stream.start();
  unreadable = true;
  assert.doesNotThrow(() => emit({ value: 'unknown-owner' }, false));
  unreadable = false;
  emit({ value: 'late' }, false);
  await assert.rejects(stream.verifyOwner(), ActionRejectedError);
  stream.close();
  assert.deepEqual(seen, []);
  assert.equal(closed, 1); assert.equal(errors, 1);
});

test('a synchronous native claim rejection closes its handle without breaking connection installation', async () => {
  let blocked = false, started = 0, closed = 0;
  const native: TaskStateTransport = { readOnly: true, subscribe: (requested, onState) => {
    blocked = true;
    onState({ value: 'stale' }, true);
    return { task: requested, readOnly: true, start: async () => { started++; }, verifyOwner: async () => {},
      close() { closed++; } };
  }, close() {} };
  const transport = new ObserverOnlyTaskStateTransport(native, () => blocked);
  const connections = new TaskStateConnections(transport);
  const seen: unknown[] = [];
  await assert.rejects(connections.connect('fixture', task(), state => seen.push(state), () => {}), ActionRejectedError);
  assert.equal(started, 0); assert.equal(closed, 1);
  assert.equal(connections.has('fixture'), false);
  assert.deepEqual(seen, []);
  await connections.stop();
});

test('exact non-retired claim dynamically takes exclusive route through every health state', async () => {
  const store = new BridgeStore();
  let baseWrites = 0, baseStreams = 0, baseOutcomes = 0;
  const base = {
    submitWithReceipt: async () => { baseWrites++; return { mode: 'start' as const, turnId: 'base' }; },
    submit: async () => { baseWrites++; },
    findQueuedSubmissionOutcome: async () => { baseOutcomes++; return null; },
  } as unknown as CodexTasks;
  const baseStates: TaskStateTransport = { subscribe: requested => {
    baseStreams++;
    return { task: requested, start: async () => {}, verifyOwner: async () => {}, close: () => {} };
  }, close: () => {} };
  const guard = new ManagedOwnerExclusiveRouteGuard(store);
  const routed = new RoutedCodexTasks(base, [guard]);
  const states = new RoutedTaskStateTransport(baseStates, [guard]);
  const request = { operationId: randomUUID(), task: task(), text: 'test' };
  try {
    assert.deepEqual(await routed.submitWithReceipt(request), { mode: 'start', turnId: 'base' });
    assert.equal(guard.owns(task()), false);
    const binding = store.ensureBinding({ ...task(), title: 'Managed', workspace: 'C:\\ManagedFixture', updatedAt: 1 });
    const epoch = randomUUID();
    const registering = store.claimManagedOwner(binding.id, { ownerEpoch: epoch,
      canonicalHome: 'C:\\ManagedFixture', familyRoot: 'managed-thread' });
    assert.equal(guard.owns(task()), true);
    assert.equal(guard.owns(task('source-b')), false);
    let claim = registering;
    for (const state of ['registering', 'ready', 'unavailable', 'handoff_pending'] as const) {
      if (state === 'ready') claim = store.transitionManagedOwner(claim, state, {
        backendGeneration: 1, registryRevision: 1, endpointRef: randomUUID(),
        host: { pid: 101, birthTicks: '10' }, backend: { pid: 102, birthTicks: '11' },
      });
      else if (state !== 'registering') claim = store.transitionManagedOwner(claim, state);
      assert.equal(store.managedOwner(task())?.state, state);
      assert.equal(await routed.ownerAdapterStatus!(task()), 'missing');
      await assert.rejects(routed.submitWithReceipt(request), ActionRejectedError);
      await assert.rejects(routed.queue!(request), ActionRejectedError);
      await assert.rejects(routed.findQueuedSubmissionOutcome!(task(), request.operationId), ActionRejectedError);
      await assert.rejects(routed.ensureOpen!(task()), ActionRejectedError);
      const stream = states.subscribe(task(), () => {}, () => {});
      await assert.rejects(stream.start(), ActionRejectedError);
      await assert.rejects(stream.verifyOwner(), ActionRejectedError);
      stream.close();
      assert.equal(baseWrites, 1);
      assert.equal(baseOutcomes, 0);
      assert.equal(baseStreams, 0);
    }
    store.retireManagedOwner(claim);
    assert.equal(guard.owns(task()), false);
    assert.deepEqual(await routed.submitWithReceipt(request), { mode: 'start', turnId: 'base' });
    const stream = states.subscribe(task(), () => {}, () => {});
    await stream.start(); stream.close();
    assert.equal(baseWrites, 2);
    assert.equal(baseStreams, 1);
  } finally { states.close(); store.close(); }
});

test('production route composition fences both commands and state before a managed worker is ready', async () => {
  const store = new BridgeStore();
  let baseWrites = 0, baseStreams = 0, profileWrites = 0, profileStreams = 0, nativeQueueWrites = 0;
  const base = {
    submitWithReceipt: async () => { baseWrites++; return { mode: 'start' as const, turnId: 'base' }; },
    canQueueWithoutLiveConnection: () => true,
    queue: async () => { nativeQueueWrites++; return 'durable-receipt'; },
  } as unknown as CodexTasks;
  const baseStates: TaskStateTransport = { subscribe: requested => {
    baseStreams++; return { task: requested, start: async () => {}, verifyOwner: async () => {}, close: () => {} };
  }, close: () => {} };
  const profile = { owns: () => true, submitWithReceipt: async () => {
    profileWrites++; return { mode: 'start' as const, turnId: 'profile' };
  }, states: { subscribe: (requested: TaskRef) => {
    profileStreams++; return { task: requested, start: async () => {}, verifyOwner: async () => {}, close: () => {} };
  }, close: () => {} } } as unknown as import('../src/core/codex-task-router.js').CodexTaskOwner &
    import('../src/core/task-state.js').TaskStateOwnerRoute;
  const routed = createDesktopRouting(base, baseStates, [profile], store);
  const request = { operationId: randomUUID(), task: task(), text: 'test' };
  const nativeQueue = { ...request, operationId: randomUUID(), queueWithoutLiveConnection: true as const };
  try {
    assert.deepEqual(await routed.tasks.submitWithReceipt!(request), { mode: 'start', turnId: 'profile' });
    assert.equal(await routed.tasks.queue!(nativeQueue), 'durable-receipt');
    const binding = store.ensureBinding({ ...task(), title: 'Managed', workspace: 'C:\\ManagedFixture', updatedAt: 1 });
    store.claimManagedOwner(binding.id, { ownerEpoch: randomUUID(),
      canonicalHome: 'C:\\ManagedFixture', familyRoot: task().threadId });
    await assert.rejects(routed.tasks.submitWithReceipt!(request), ActionRejectedError);
    assert.equal(routed.tasks.canQueueWithoutLiveConnection!(task()), false);
    await assert.rejects(routed.tasks.queue!({ ...nativeQueue, operationId: randomUUID() }), ActionRejectedError);
    assert.equal(nativeQueueWrites, 1);
    const stream = routed.states.subscribe(task(), () => {}, () => {});
    await assert.rejects(stream.start(), ActionRejectedError);
    stream.close();
    assert.equal(profileWrites, 1); assert.equal(profileStreams, 0);
    assert.equal(baseWrites, 0); assert.equal(baseStreams, 0);
    assert.deepEqual(await routed.tasks.submitWithReceipt!({ ...request, task: task('other-source') }),
      { mode: 'start', turnId: 'profile' });
  } finally { routed.states.close(); store.close(); }
});

test('production composition observes only the exact ready worker and fences stale frames', async () => {
  const store = new BridgeStore();
  const binding = store.ensureBinding({ ...task(), title: 'Managed', workspace: 'C:\\ManagedFixture', updatedAt: 1 });
  const epoch = randomUUID();
  const registering = store.claimManagedOwner(binding.id, { ownerEpoch: epoch,
    canonicalHome: 'C:\\ManagedFixture', familyRoot: task().threadId });
  const claim = store.transitionManagedOwner(registering, 'ready', {
    backendGeneration: 1, registryRevision: 1, endpointRef: randomUUID(),
    host: { pid: 101, birthTicks: '10' }, backend: { pid: 102, birthTicks: '11' },
  });
  let baseStreams = 0, profileStreams = 0, resolved = 0;
  let emit!: (state: Record<string, unknown>, initial: boolean) => void;
  const workerStates: TaskStateTransport = { readOnly: true, subscribe: (requested, onState) => {
    emit = onState;
    return { task: requested, readOnly: true, start: async () => onState({ kind: 'app-server', threadId: task().threadId }, true),
      verifyOwner: async () => {}, close: () => {} };
  }, close: () => {} };
  const observer: ManagedOwnerRouteObserver = {
    isCurrent: expected => store.managedOwner(task())?.revision === expected.revision,
    async resolve() { resolved++; return { kind: 'statically-qualified', claim,
      controlStatus: async () => ({ ownerEpoch: epoch, taskId: task().threadId,
        hostState: 'running', backendGeneration: 1, nativeState: 'connected', nativeRevision: 1 }),
      states: workerStates }; },
  };
  const base = {} as CodexTasks;
  const baseStates: TaskStateTransport = { subscribe: requested => {
    baseStreams++; return { task: requested, start: async () => {}, verifyOwner: async () => {}, close: () => {} };
  }, close: () => {} };
  const profile = { owns: () => true, states: { subscribe: (requested: TaskRef) => {
    profileStreams++; return { task: requested, start: async () => {}, verifyOwner: async () => {}, close: () => {} };
  }, close: () => {} } } as unknown as import('../src/core/codex-task-router.js').CodexTaskOwner &
    import('../src/core/task-state.js').TaskStateOwnerRoute;
  const routed = createDesktopRouting(base, baseStates, [profile], store, observer);
  const seen: boolean[] = [];
  try {
    const stream = routed.states.subscribe(task(), (_state, initial) => seen.push(initial), () => {});
    await stream.start();
    assert.equal(resolved, 1); assert.deepEqual(seen, [true]);
    assert.equal(baseStreams, 0); assert.equal(profileStreams, 0);
    store.transitionManagedOwner(claim, 'unavailable');
    emit({ kind: 'app-server', threadId: task().threadId }, false);
    assert.deepEqual(seen, [true]);
    assert.equal(baseStreams, 0); assert.equal(profileStreams, 0);
    stream.close();
  } finally { routed.states.close(); store.close(); }
});

test('claim for one source never captures another source or thread', async () => {
  const store = new BridgeStore();
  const guard = new ManagedOwnerExclusiveRouteGuard(store);
  try {
    const binding = store.ensureBinding({ ...task(), title: 'Managed', workspace: 'C:\\ManagedFixture', updatedAt: 1 });
    store.claimManagedOwner(binding.id, { ownerEpoch: randomUUID(),
      canonicalHome: 'C:\\ManagedFixture', familyRoot: 'managed-thread' });
    assert.equal(guard.owns(task()), true);
    assert.equal(guard.owns(task('source-b')), false);
    assert.equal(guard.owns({ ...task(), threadId: 'other-thread' }), false);
    assert.equal(guard.owns({ ...task(), hostId: 'remote' }), false);
  } finally { store.close(); }
});

test('exclusive managed observation uses the exact claim without opening a fallback writer stream', async () => {
  const store = new BridgeStore();
  let baseStreams = 0, resolved = 0, observed = 0, closed = 0, closedSources = 0;
  const baseStates: TaskStateTransport = { subscribe: requested => {
    baseStreams++;
    return { task: requested, start: async () => {}, verifyOwner: async () => {}, close: () => {} };
  }, close: () => {} };
  const binding = store.ensureBinding({ ...task(), title: 'Managed', workspace: 'C:\\ManagedFixture', updatedAt: 1 });
  const epoch = randomUUID();
  const registering = store.claimManagedOwner(binding.id, { ownerEpoch: epoch,
    canonicalHome: 'C:\\ManagedFixture', familyRoot: 'managed-thread' });
  const claim = store.transitionManagedOwner(registering, 'ready', {
    backendGeneration: 1, registryRevision: 1, endpointRef: randomUUID(),
    host: { pid: 101, birthTicks: '10' }, backend: { pid: 102, birthTicks: '11' },
  });
  let emitError!: () => void; let reported = 0;
  const workerStates: TaskStateTransport = { readOnly: true, subscribe: (requested, _onState, onError) => {
    emitError = () => onError(new Error('private state stream failed'));
    return { task: requested, readOnly: true,
    start: async () => { observed++; }, verifyOwner: async () => {}, close: () => { closed++; },
    };
  }, close: () => { closedSources++; } };
  const resolver: ManagedOwnerRouteObserver = {
    isCurrent: current => store.managedOwner(task())?.revision === current.revision,
    async resolve() { resolved++; return { kind: 'statically-qualified' as const, claim,
      controlStatus: async () => ({ ownerEpoch: epoch, taskId: task().threadId,
        hostState: 'running' as const, backendGeneration: 1,
        nativeState: 'connected' as const, nativeRevision: 1 }),
      states: workerStates }; },
  };
  const guard = new ManagedOwnerExclusiveRouteGuard(store, resolver);
  const states = new RoutedTaskStateTransport(baseStates, [guard]);
  try {
    const stream = states.subscribe(task(), () => {}, () => { reported++; });
    assert.equal(resolved, 0, 'subscription remains lazy');
    await stream.start(); await stream.verifyOwner();
    assert.equal(resolved, 1); assert.equal(observed, 1); assert.equal(baseStreams, 0);
    emitError();
    assert.equal(reported, 1);
    assert.equal(closedSources, 1, 'stream failure releases the private state source');
    stream.close(); assert.ok(closed >= 1);
    store.transitionManagedOwner(claim, 'unavailable');
    const stale = states.subscribe(task(), () => {}, () => {});
    await assert.rejects(stale.start());
    assert.equal(baseStreams, 0, 'claim loss never falls back to the base writer');
    assert.equal(closedSources, 2, 'failed start closes its source automatically');
    states.close();
    assert.equal(closedSources, 2, 'failed stream is no longer retained by the guard');
  } finally { states.close(); store.close(); }
});

test('managed native-origin progress and final reach VK once without a second route or writer', async () => {
  const store = new BridgeStore();
  const access = { ownerId: 101, groupId: 202 };
  const peerId = 2_000_000_017;
  const desktopTask = { ...task(), title: 'Managed', workspace: 'C:\\ManagedFixture', updatedAt: 1 };
  const binding = store.ensureBinding(desktopTask);
  store.setChat(binding.id, peerId, 17);
  const epoch = randomUUID();
  const registering = store.claimManagedOwner(binding.id, { ownerEpoch: epoch,
    canonicalHome: desktopTask.workspace, familyRoot: task().threadId });
  const claim = store.transitionManagedOwner(registering, 'ready', {
    backendGeneration: 1, registryRevision: 1, endpointRef: randomUUID(),
    host: { pid: 101, birthTicks: '10' }, backend: { pid: 102, birthTicks: '11' },
  });
  let baseStreams = 0, profileStreams = 0, writes = 0;
  let emit!: (state: Record<string, unknown>, initial: boolean) => void;
  let time = 1_000_000;
  const snapshot = (turns: readonly Record<string, unknown>[], runtimeStatus: string) => ({
    kind: 'app-server', threadId: task().threadId, title: desktopTask.title,
    cwd: desktopTask.workspace, model: 'fixture-model', effort: 'low', runtimeStatus,
    context: null, questions: [], turns,
  });
  const privateStates: TaskStateTransport = { readOnly: true, subscribe: (requested, onState) => {
    emit = onState as typeof emit;
    return { task: requested, readOnly: true, start: async () => onState(snapshot([], 'active'), true),
      verifyOwner: async () => {}, close: () => {} };
  }, close: () => {} };
  const observer: ManagedOwnerRouteObserver = {
    isCurrent: expected => store.managedOwner(task())?.revision === expected.revision,
    async resolve() { return { kind: 'statically-qualified', claim,
      controlStatus: async () => ({ ownerEpoch: epoch, taskId: task().threadId,
        hostState: 'running', backendGeneration: 1, nativeState: 'connected', nativeRevision: 1 }),
      states: privateStates }; },
  };
  const base = {
    listTasks: async () => [desktopTask],
    submitWithReceipt: async () => { writes++; return { mode: 'start' as const, turnId: 'base' }; },
  } as unknown as CodexTasks;
  const baseStates: TaskStateTransport = { readOnly: true, subscribe: requested => {
    baseStreams++;
    return { task: requested, start: async () => {}, verifyOwner: async () => {}, close: () => {} };
  }, close: () => {} };
  const profile = { owns: () => true, submitWithReceipt: async () => {
    writes++; return { mode: 'start' as const, turnId: 'profile' };
  }, states: { subscribe: (requested: TaskRef) => {
    profileStreams++;
    return { task: requested, start: async () => {}, verifyOwner: async () => {}, close: () => {} };
  }, close: () => {} } } as unknown as import('../src/core/codex-task-router.js').CodexTaskOwner &
    import('../src/core/task-state.js').TaskStateOwnerRoute;
  const routed = createDesktopRouting(base, baseStates, [profile], store, observer);
  const sent: View[] = [], edited: View[] = [];
  const chat = { async send(_peer: number, view: View) {
    sent.push(view); return { peerId, conversationMessageId: sent.length };
  }, async edit(_handle: unknown, view: View) { edited.push(view); }, async delete() {} } as unknown as BridgeChat;
  const history = { enable() {}, disable() {}, async poll() { return null; } };
  const runtime = new BridgeRuntime(access, routed.tasks, chat, store,
    { states: routed.states, passiveStates: routed.passiveStates!, observe: observeAppServerTaskState, history }, () => time,
    undefined, undefined, 10_000_000);
  const drain = async () => {
    await runtime.tick(true, binding.id);
    for (let i = 0; i < 8; i++) await new Promise<void>(resolve => setImmediate(resolve));
  };
  try {
    await drain();
    const user = { type: 'userMessage', id: 'user-1', content: [{ type: 'text', text: 'Native request' }] };
    const progress = { type: 'agentMessage', id: 'progress-1', phase: 'commentary', text: 'Native progress' };
    const running = { id: 'turn-1', status: 'inProgress', startedAt: 1_001_000, items: [user, progress], error: null };
    time += 2_000;
    emit(snapshot([running], 'active'), false);
    await drain();
    assert.equal(store.getValue<{ lastObservedAt: number }>(`projection:${binding.id}`)?.lastObservedAt,
      time, 'native snapshot reached runtime observer');
    assert.ok(store.pendingDeliveries().length || sent.length, 'native snapshot produced VK delivery');
    assert.equal(sent.filter(view => view.text.includes('Native request')).length, 1);
    assert.equal(sent.filter(view => view.text.includes('Native progress')).length, 1);

    const final = { type: 'agentMessage', id: 'final-1', phase: 'final_answer', text: 'Native final' };
    const next = { id: 'turn-2', status: 'inProgress', startedAt: 1_001_500, items: [], error: null };
    const completed = { ...running, status: 'completed', items: [user, progress, final] };
    emit(snapshot([completed, next], 'active'), false);
    await drain();
    assert.equal(sent.filter(view => view.text.includes('Native final')).length, 1);
    emit(snapshot([completed, next], 'active'), false);
    await drain();
    assert.equal(sent.filter(view => view.text.includes('Native final')).length, 1);
    assert.equal(baseStreams, 0);
    assert.equal(profileStreams, 0);
    assert.equal(writes, 0);

    store.transitionManagedOwner(claim, 'unavailable');
    emit(snapshot([completed, { ...next, items: [
      { type: 'agentMessage', id: 'late-1', phase: 'commentary', text: 'Stale progress' }] }], 'active'), false);
    await drain();
    assert.equal(sent.some(view => view.text.includes('Stale progress')), false);
    assert.equal(edited.some(view => view.text.includes('Stale progress')), false);
    assert.equal(store.pendingDeliveries().some(delivery =>
      delivery.view.text.includes('Stale progress')), false);
    assert.equal(baseStreams, 0);
    assert.equal(profileStreams, 0);
    assert.equal(writes, 0);
  } finally { await runtime.stop(); routed.states.close(); store.close(); }
});
