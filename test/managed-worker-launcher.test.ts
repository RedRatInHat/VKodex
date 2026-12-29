import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import DatabaseConstructor from 'better-sqlite3';
import { ManagedWorkerRegistry } from '../src/codex/managed-worker-registry.js';
import { launchManagedWorker, ManagedWorkerLaunchError } from '../src/desktop/managed-worker-launcher.js';
import { buildManagedWorkerEnvironment, buildDetachedWorkerSpawnOptions } from '../src/desktop/managed-worker-environment.js';
import { approveTaskPolicy } from '../src/codex/managed-task-policy.js';
import { BridgeStore } from '../src/bridge/store.js';
import * as claimReadback from '../src/desktop/managed-worker-claim-readback.js';

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'vkodex-launcher-'));
  const runtime = path.join(root, 'node.exe'), entry = path.join(root, 'worker.js'), cli = path.join(root, 'codex.exe');
  for (const file of [runtime, entry, cli]) writeFileSync(file, 'fixture-only');
  const sha256 = createHash('sha256').update('fixture-only').digest('hex');
  return { root, options: { home: root, familyRoot: 'own-task', taskId: 'own-task', cwd: root,
    cliPath: cli, cliSha256: sha256, initializeRequest: { clientInfo: {}, capabilities: {} },
    resumeParams: { threadId: 'own-task' }, registryPath: path.join(root, 'registry.sqlite'),
    privateBaseDirectory: path.join(root, 'private'), nativeIpc: 'local' as const,
    runtime: { executable: runtime, sha256, entrypoint: entry, entrypointSha256: sha256 } } };
}

const syntheticEnvironment = Object.freeze({
  Path: 'synthetic-path', HTTPS_PROXY: 'http://synthetic-proxy.invalid',
  CODEX_API_KEY: 'synthetic-codex-auth', cOdEx_HoMe: 'old-home',
  VK_TOKEN: 'synthetic-vk', vkOdEx_Secret: 'synthetic-vkodex',
  bOt_DaTa_DiR: 'synthetic-bot-data', nOdE_OpTiOnS: 'synthetic-node-hook',
  NODE_PATH: 'synthetic-node-path', eLeCtRoN_Run_As_Node: 'synthetic-electron-hook',
  VSCODE_INSPECTOR_OPTIONS: 'synthetic-inspector', NORMAL_VALUE: 'safe',
  NODE_EXTRA_CA_CERTS: 'synthetic-ca', NO_PROXY: 'synthetic-no-proxy',
});

test('worker environment strips bridge and runtime hooks without mutating caller input', () => {
  const before = { ...syntheticEnvironment };
  const result = buildManagedWorkerEnvironment(syntheticEnvironment, 'C:/qualified/home');
  assert.deepEqual(syntheticEnvironment, before);
  assert.deepEqual(result, { Path: 'synthetic-path', HTTPS_PROXY: 'http://synthetic-proxy.invalid',
    CODEX_API_KEY: 'synthetic-codex-auth', NORMAL_VALUE: 'safe', NODE_EXTRA_CA_CERTS: 'synthetic-ca',
    NO_PROXY: 'synthetic-no-proxy', CODEX_HOME: 'C:/qualified/home' });
});

test('detached spawn specification applies the same policy to synthetic environment', () => {
  const { options } = fixture();
  const spec = buildDetachedWorkerSpawnOptions(options.cwd, options.home, syntheticEnvironment);
  assert.deepEqual(spec.env, { Path: 'synthetic-path', HTTPS_PROXY: 'http://synthetic-proxy.invalid',
    CODEX_API_KEY: 'synthetic-codex-auth', NORMAL_VALUE: 'safe', NODE_EXTRA_CA_CERTS: 'synthetic-ca',
    NO_PROXY: 'synthetic-no-proxy', CODEX_HOME: options.home });
  assert.equal(spec.detached, true);
  assert.equal(spec.stdio, 'ignore');
});

test('launch reserves before protecting state and detaches without secret arguments or stdin', async () => {
  const { root, options } = fixture(); const order: string[] = [];
  let epoch = '';
  const result = await launchManagedWorker(options, {
    protectState: async manifest => {
      order.push('protect'); epoch = manifest.epoch;
      const db = new ManagedWorkerRegistry(options.registryPath);
      try { assert.equal(db.get(root, 'own-task')?.epoch, epoch); } finally { db.close(); }
    },
    spawn: (file, args, spawnOptions) => {
      order.push('spawn'); assert.equal(file, options.runtime.executable);
      assert.deepEqual(args, [options.runtime.entrypoint, '--private-base', options.privateBaseDirectory, '--epoch', epoch, '--native-ipc', 'local']);
      assert.equal(spawnOptions.detached, true); assert.equal(spawnOptions.windowsHide, true);
      assert.equal(spawnOptions.stdio, 'ignore'); assert.equal(spawnOptions.shell, false);
      assert.equal(spawnOptions.env?.CODEX_HOME, root);
      assert.equal(spawnOptions.env?.NODE_OPTIONS, undefined);
      const child = Object.assign(new EventEmitter(), { pid: 1234, unref: () => { order.push('unref'); } });
      queueMicrotask(() => child.emit('spawn')); return child;
    },
  });
  assert.deepEqual(order, ['protect', 'spawn', 'unref']);
  assert.deepEqual(result, { epoch, state: 'dispatched', pid: 1234 });
  await assert.rejects(launchManagedWorker(options, { protectState: async () => { throw new Error('should not run'); } }), /already reserved/);
});

test('durable claim is recorded before private state or detached spawn', async () => {
  const { options } = fixture(); const order: string[] = [];
  let claimedEpoch = '';
  await launchManagedWorker(options, {
    claimReservation: async attempt => {
      order.push('claim'); claimedEpoch = attempt.epoch;
      assert.equal(attempt.state, 'reserved');
    },
    protectState: async manifest => {
      order.push('protect'); assert.equal(manifest.epoch, claimedEpoch);
    },
    spawn: () => {
      order.push('spawn');
      const child = Object.assign(new EventEmitter(), { pid: 1234, unref: () => {} });
      queueMicrotask(() => child.emit('spawn')); return child;
    },
  });
  assert.deepEqual(order, ['claim', 'protect', 'spawn']);
});

test('failed durable claim retains reservation and never protects state or spawns', async () => {
  const { options } = fixture(); let protects = 0, spawns = 0;
  await assert.rejects(launchManagedWorker(options, {
    claimReservation: async () => { throw new Error('SECRET-CONTENT'); },
    protectState: async () => { protects++; },
    spawn: () => { spawns++; throw new Error('unexpected'); },
  }), (error: unknown) => {
    assert.ok(error instanceof ManagedWorkerLaunchError);
    assert.equal(error.phase, 'claim');
    assert.equal(error.outcome, 'not-dispatched');
    assert.equal(error.message.includes('SECRET'), false);
    return true;
  });
  assert.equal(protects, 0); assert.equal(spawns, 0);
  const db = new ManagedWorkerRegistry(options.registryPath);
  try { assert.equal(db.get(options.home, options.familyRoot)?.state, 'reserved'); }
  finally { db.close(); }
});

test('bridge claim is persisted for the exact task before worker dispatch, without marking it ready', async () => {
  const { root, options } = fixture();
  const store = new BridgeStore();
  const binding = store.ensureBinding({ hostId: 'local', threadId: options.taskId,
    sourceId: 'test-source', title: 'Isolated fixture', workspace: root, updatedAt: 1 });
  try {
    const dispatched = await launchManagedWorker(options, {
      claimReservation: async attempt => {
        const claim = store.claimManagedOwner(binding.id, { ownerEpoch: attempt.epoch,
          canonicalHome: attempt.canonicalHome, familyRoot: attempt.familyRoot });
        assert.equal(claim.state, 'registering');
      },
      protectState: async manifest => {
        assert.equal(store.managedOwner(binding)?.ownerEpoch, manifest.epoch);
      },
      spawn: () => {
        assert.equal(store.managedOwner(binding)?.state, 'registering');
        const child = Object.assign(new EventEmitter(), { pid: 1234, unref: () => {} });
        queueMicrotask(() => child.emit('spawn')); return child;
      },
    });
    assert.equal(store.managedOwner(binding)?.ownerEpoch, dispatched.epoch);
    assert.equal(store.managedOwner(binding)?.state, 'registering');
    assert.equal(store.managedOwner({ ...binding, sourceId: 'other-source' }), null);
  } finally { store.close(); }
});

test('a claim committed before callback failure remains fenced with an explicit unknown claim state', async () => {
  const { root, options } = fixture(); let spawns = 0;
  const store = new BridgeStore();
  const binding = store.ensureBinding({ hostId: 'local', threadId: options.taskId,
    sourceId: 'test-source', title: 'Isolated fixture', workspace: root, updatedAt: 1 });
  try {
    await assert.rejects(launchManagedWorker(options, {
      claimReservation: async attempt => {
        store.claimManagedOwner(binding.id, { ownerEpoch: attempt.epoch,
          canonicalHome: attempt.canonicalHome, familyRoot: attempt.familyRoot });
        throw new Error('post-commit readback failed');
      },
      protectState: async () => { throw new Error('must not protect'); },
      spawn: () => { spawns++; throw new Error('must not spawn'); },
    }), (error: unknown) => error instanceof ManagedWorkerLaunchError &&
      error.phase === 'claim' && error.outcome === 'not-dispatched' &&
      error.claimState === 'unknown');
    assert.equal(spawns, 0);
    assert.equal(store.managedOwner(binding)?.state, 'registering');
    const db = new ManagedWorkerRegistry(options.registryPath);
    try { assert.equal(db.get(root, options.familyRoot)?.state, 'reserved'); }
    finally { db.close(); }
  } finally { store.close(); }
});

test('read-only task-state launch opt-in reaches only the exact worker argument', async () => {
  const { options } = fixture();
  let dispatched = false;
  await launchManagedWorker({ ...options, nativeTaskState: true }, {
    protectState: async manifest => {
      assert.equal(Object.hasOwn(manifest, 'nativeTaskState'), false,
        'transport opt-in is not task policy or a protected state mutation');
    },
    spawn: (_file, args) => {
      assert.deepEqual(args.slice(-3), ['--native-ipc', 'local', '--native-task-state']);
      dispatched = true;
      const child = Object.assign(new EventEmitter(), { pid: 1234, unref: () => {} });
      queueMicrotask(() => child.emit('spawn')); return child;
    },
  });
  assert.equal(dispatched, true);
  const invalid = fixture();
  await assert.rejects(launchManagedWorker({ ...invalid.options, nativeTaskState: false } as never),
    /native task-state/);
});

test('opt-in launch snapshots explicit policy and rejects changed resume before reservation', async () => {
  const { root, options } = fixture();
  const taskId = '01a0e498-4fa0-74c0-a795-c5047a06d21c';
  const policy = approveTaskPolicy({ threadId: taskId, model: 'gpt-6-luna', modelProvider: 'openai',
    effort: 'high', cwd: options.cwd, runtimeWorkspaceRoots: [options.cwd], environments: [],
    approvalPolicy: 'never', approvalsReviewer: 'user',
    activePermissionProfile: { id: ':danger-full-access', extends: null },
    sandbox: { type: 'dangerFullAccess' }, serviceTier: null });
  const resumeParams = { threadId: taskId, cwd: options.cwd, model: policy.model,
    permissions: policy.activePermissionProfile.id, approvalPolicy: policy.approvalPolicy,
    runtimeWorkspaceRoots: [options.cwd], config: { model_reasoning_effort: policy.effort } };
  let protectedManifest: unknown;
  const input = { ...options, taskId, familyRoot: taskId, approvedTaskPolicy: policy, resumeParams };
  const storePath = path.join(root, 'bridge.sqlite');
  const store = new BridgeStore(storePath);
  const binding = store.ensureBinding({ hostId: 'local', threadId: taskId,
    sourceId: 'policy-source', title: 'Policy fixture', workspace: root, updatedAt: 1 });
  const claimBinding = { storePath, bindingId: binding.id };
  await assert.rejects(launchManagedWorker({ ...input,
    resumeParams: { ...resumeParams, model: 'unapproved' } }, {
    protectState: async () => { throw new Error('must not protect'); },
  }), /effective resume differs/i);
  const db = new ManagedWorkerRegistry(options.registryPath);
  try { assert.equal(db.get(options.home, taskId), null); } finally { db.close(); }
  await assert.rejects(launchManagedWorker(input, {
    protectState: async () => { throw new Error('must not protect'); },
  }), /claim/i);
  await assert.rejects(launchManagedWorker(input, {
    claimReservation: true as never,
    protectState: async () => { throw new Error('must not protect'); },
  }), /claim/i);
  await assert.rejects(launchManagedWorker(input, {
    claimReservation: async () => {},
    protectState: async () => { throw new Error('must not protect'); },
  }), /claim/i);
  const unclaimed = new ManagedWorkerRegistry(options.registryPath);
  try { assert.equal(unclaimed.get(options.home, taskId), null); } finally { unclaimed.close(); }
  await launchManagedWorker(input, { protectState: async manifest => { protectedManifest = manifest; },
    claimBinding,
    claimReservation: async attempt => {
      store.claimManagedOwner(binding.id, { ownerEpoch: attempt.epoch,
        canonicalHome: attempt.canonicalHome, familyRoot: attempt.familyRoot });
    },
    spawn: () => {
      const competing = new DatabaseConstructor(storePath);
      try {
        competing.pragma('busy_timeout = 0');
        assert.throws(() => competing.prepare(`UPDATE managed_owner_bindings
          SET state = 'unavailable' WHERE binding_id = ?`).run(binding.id),
        (error: unknown) => error instanceof Error && 'code' in error && error.code === 'SQLITE_BUSY');
      } finally { competing.close(); }
      const child = Object.assign(new EventEmitter(), { pid: 1234, unref: () => {} });
      queueMicrotask(() => child.emit('spawn')); return child; } });
  assert.deepEqual((protectedManifest as { approvedTaskPolicy: unknown }).approvedTaskPolicy, policy);
  assert.equal(Object.isFrozen((protectedManifest as { approvedTaskPolicy: unknown }).approvedTaskPolicy), true);
  assert.deepEqual((protectedManifest as { managedOwnerClaim: unknown }).managedOwnerClaim,
    { storePath, bindingId: binding.id, claimId: store.managedOwner(binding)?.id });
  assert.equal(store.managedOwner(binding)?.state, 'registering');
  store.close();
});

test('policy worker refuses a no-op claim hook after reservation without starting a worker', async () => {
  const { root, options } = fixture();
  const taskId = '01a0e498-4fa0-74c0-a795-c5047a06d21d';
  const policy = approveTaskPolicy({ threadId: taskId, model: 'gpt-6-luna', modelProvider: 'openai',
    effort: 'low', cwd: root, runtimeWorkspaceRoots: [root], environments: [],
    approvalPolicy: 'never', approvalsReviewer: 'user',
    activePermissionProfile: { id: ':read-only', extends: null },
    sandbox: { type: 'readOnly', networkAccess: false }, serviceTier: null });
  const storePath = path.join(root, 'bridge.sqlite');
  const store = new BridgeStore(storePath);
  const binding = store.ensureBinding({ hostId: 'local', threadId: taskId,
    sourceId: 'policy-source', title: 'Policy fixture', workspace: root, updatedAt: 1 });
  let protects = 0, spawns = 0;
  try {
    await assert.rejects(launchManagedWorker({ ...options, taskId, familyRoot: taskId,
      approvedTaskPolicy: policy, resumeParams: { threadId: taskId, cwd: root,
        model: policy.model, approvalPolicy: policy.approvalPolicy,
        permissions: policy.activePermissionProfile.id, runtimeWorkspaceRoots: [root],
        config: { model_reasoning_effort: policy.effort } } }, {
      claimBinding: { storePath, bindingId: binding.id }, claimReservation: async () => {},
      protectState: async () => { protects++; },
      spawn: () => { spawns++; throw new Error('must not spawn'); },
    }), (error: unknown) => error instanceof ManagedWorkerLaunchError &&
      error.phase === 'claim' && error.outcome === 'not-dispatched');
    assert.equal(protects, 0); assert.equal(spawns, 0);
    assert.equal(store.managedOwner(binding), null);
    const registry = new ManagedWorkerRegistry(options.registryPath);
    try { assert.equal(registry.get(root, taskId)?.state, 'reserved'); }
    finally { registry.close(); }
  } finally { store.close(); }
});

test('policy worker refuses a claim for another binding and never protects state', async () => {
  const { root, options } = fixture();
  const taskId = '01a0e498-4fa0-74c0-a795-c5047a06d21e';
  const policy = approveTaskPolicy({ threadId: taskId, model: 'gpt-6-luna', modelProvider: 'openai',
    effort: 'low', cwd: root, runtimeWorkspaceRoots: [root], environments: [],
    approvalPolicy: 'never', approvalsReviewer: 'user',
    activePermissionProfile: { id: ':read-only', extends: null },
    sandbox: { type: 'readOnly', networkAccess: false }, serviceTier: null });
  const storePath = path.join(root, 'bridge.sqlite');
  const store = new BridgeStore(storePath);
  const target = store.ensureBinding({ hostId: 'local', threadId: taskId,
    sourceId: 'target', title: 'Target', workspace: root, updatedAt: 1 });
  const other = store.ensureBinding({ hostId: 'local', threadId: taskId,
    sourceId: 'other', title: 'Other', workspace: root, updatedAt: 1 });
  let protects = 0;
  try {
    await assert.rejects(launchManagedWorker({ ...options, taskId, familyRoot: taskId,
      approvedTaskPolicy: policy, resumeParams: { threadId: taskId, cwd: root,
        model: policy.model, approvalPolicy: policy.approvalPolicy,
        permissions: policy.activePermissionProfile.id, runtimeWorkspaceRoots: [root],
        config: { model_reasoning_effort: policy.effort } } }, {
      claimBinding: { storePath, bindingId: target.id },
      claimReservation: async attempt => {
        store.claimManagedOwner(other.id, { ownerEpoch: attempt.epoch,
          canonicalHome: attempt.canonicalHome, familyRoot: attempt.familyRoot });
      },
      protectState: async () => { protects++; },
    }), (error: unknown) => error instanceof ManagedWorkerLaunchError && error.phase === 'claim');
    assert.equal(protects, 0);
    assert.equal(store.managedOwner(target), null);
    assert.equal(store.managedOwner(other)?.state, 'registering');
  } finally { store.close(); }
});

test('policy worker rechecks exact claim after private state and refuses revocation before spawn', async () => {
  const { root, options } = fixture();
  const taskId = '01a0e498-4fa0-74c0-a795-c5047a06d21f';
  const policy = approveTaskPolicy({ threadId: taskId, model: 'gpt-6-luna', modelProvider: 'openai',
    effort: 'low', cwd: root, runtimeWorkspaceRoots: [root], environments: [],
    approvalPolicy: 'never', approvalsReviewer: 'user',
    activePermissionProfile: { id: ':read-only', extends: null },
    sandbox: { type: 'readOnly', networkAccess: false }, serviceTier: null });
  const storePath = path.join(root, 'bridge.sqlite');
  const store = new BridgeStore(storePath);
  const binding = store.ensureBinding({ hostId: 'local', threadId: taskId,
    sourceId: 'target', title: 'Target', workspace: root, updatedAt: 1 });
  let protects = 0, spawns = 0;
  try {
    await assert.rejects(launchManagedWorker({ ...options, taskId, familyRoot: taskId,
      approvedTaskPolicy: policy, resumeParams: { threadId: taskId, cwd: root,
        model: policy.model, approvalPolicy: policy.approvalPolicy,
        permissions: policy.activePermissionProfile.id, runtimeWorkspaceRoots: [root],
        config: { model_reasoning_effort: policy.effort } } }, {
      claimBinding: { storePath, bindingId: binding.id },
      claimReservation: async attempt => {
        store.claimManagedOwner(binding.id, { ownerEpoch: attempt.epoch,
          canonicalHome: attempt.canonicalHome, familyRoot: attempt.familyRoot });
      },
      protectState: async () => {
        protects++;
        const registering = store.managedOwner(binding)!;
        const pending = store.transitionManagedOwner(registering, 'handoff_pending');
        store.retireManagedOwner(pending);
      },
      spawn: () => { spawns++; throw new Error('must not spawn'); },
    }), (error: unknown) => error instanceof ManagedWorkerLaunchError &&
      error.phase === 'spawn' && error.outcome === 'not-dispatched');
    assert.equal(protects, 1); assert.equal(spawns, 0);
    const registry = new ManagedWorkerRegistry(options.registryPath);
    try { assert.equal(registry.get(root, taskId)?.state, 'reserved'); }
    finally { registry.close(); }
  } finally { store.close(); }
});

test('private-state failure keeps reservation and never starts a worker or leaks error content', async () => {
  const { root, options } = fixture(); let starts = 0;
  await assert.rejects(launchManagedWorker(options, {
    protectState: async () => { throw new Error('SECRET-CONTENT'); },
    spawn: () => { starts++; throw new Error('unexpected'); },
  }), (error: unknown) => {
    assert.ok(error instanceof ManagedWorkerLaunchError);
    assert.equal(error.phase, 'private-state'); assert.equal(error.outcome, 'not-dispatched');
    assert.equal(error.message.includes('SECRET'), false); return true;
  });
  assert.equal(starts, 0);
  const db = new ManagedWorkerRegistry(options.registryPath);
  try { assert.equal(db.get(root, 'own-task')?.state, 'reserved'); } finally { db.close(); }
});

test('spawn rejection is recorded as not-dispatched, never a ready worker and never retried', async () => {
  const { options } = fixture(); let starts = 0;
  await assert.rejects(launchManagedWorker(options, { protectState: async () => {}, spawn: () => {
    starts++; const child = Object.assign(new EventEmitter(), { unref: () => {} });
    queueMicrotask(() => child.emit('error', new Error('SECRET-CONTENT'))); return child;
  } }), (error: unknown) => {
    assert.ok(error instanceof ManagedWorkerLaunchError);
    assert.equal(error.phase, 'spawn'); assert.equal(error.outcome, 'not-dispatched'); return true;
  });
  assert.equal(starts, 1);
});

test('bad binary pins fail before reservation and private writes', async () => {
  const { root, options } = fixture(); let protects = 0;
  await assert.rejects(launchManagedWorker({ ...options, cliSha256: '0'.repeat(64) }, {
    protectState: async () => { protects++; },
  }), /pin mismatch/);
  assert.equal(protects, 0);
  const db = new ManagedWorkerRegistry(options.registryPath);
  try { assert.equal(db.get(root, 'own-task'), null); } finally { db.close(); }
});

test('missing or substituted native IPC route is rejected before reservation and private writes', async () => {
  const { options } = fixture(); let protects = 0;
  await assert.rejects(launchManagedWorker({ ...options, nativeIpc: undefined as unknown as 'local' }, {
    protectState: async () => { protects++; },
  }), /local native IPC/u);
  assert.equal(protects, 0);
  const db = new ManagedWorkerRegistry(options.registryPath);
  try { assert.equal(db.get(options.home, options.familyRoot), null); } finally { db.close(); }
});

test('a runtime file changed while private state is protected is re-pinned and never spawned', async () => {
  const { root, options } = fixture(); let starts = 0;
  await assert.rejects(launchManagedWorker(options, {
    protectState: async () => { writeFileSync(options.runtime.entrypoint, 'changed-after-initial-pin'); },
    spawn: () => { starts++; throw new Error('must not spawn'); },
  }), (error: unknown) => {
    assert.ok(error instanceof ManagedWorkerLaunchError);
    assert.equal(error.phase, 'spawn'); assert.equal(error.outcome, 'not-dispatched'); return true;
  });
  assert.equal(starts, 0);
  const db = new ManagedWorkerRegistry(options.registryPath);
  try { assert.equal(db.get(root, 'own-task')?.state, 'reserved'); } finally { db.close(); }
});

test('a spawned process without usable identity has unknown outcome, not a retryable launch failure', async () => {
  const { options } = fixture(); let detached = false;
  await assert.rejects(launchManagedWorker(options, { protectState: async () => {}, spawn: () => {
    const child = Object.assign(new EventEmitter(), { unref: () => { detached = true; } });
    queueMicrotask(() => child.emit('spawn')); return child;
  } }), (error: unknown) => {
    assert.ok(error instanceof ManagedWorkerLaunchError);
    assert.equal(error.outcome, 'unknown'); return true;
  });
  assert.equal(detached, true);
});

function readyClaimFixture() {
  const { root, options } = fixture();
  const registry = new ManagedWorkerRegistry(options.registryPath);
  const host = { pid: 101, birthTicks: '123' }, backend = { pid: 102, birthTicks: '124', generation: 1 };
  let ready = registry.reserve(root, 'own-task');
  ready = registry.registerHost(ready, host);
  ready = registry.registerBackend(ready, host, backend);
  ready = registry.markReady(ready, host, backend, randomUUID());
  registry.close();
  const storePath = path.join(root, 'bridge.sqlite'), store = new BridgeStore(storePath);
  const binding = store.ensureBinding({ hostId: 'local', threadId: 'own-task', sourceId: 'source',
    title: 'Ready fixture', workspace: root, updatedAt: 1 });
  const claim = store.transitionManagedOwner(store.claimManagedOwner(binding.id, {
    ownerEpoch: ready.epoch, canonicalHome: ready.canonicalHome, familyRoot: ready.familyRoot }), 'ready', {
    registryRevision: ready.revision, backendGeneration: backend.generation,
    endpointRef: ready.endpointRef!, host, backend: { pid: backend.pid, birthTicks: backend.birthTicks },
  });
  return { store, ready, claim, reference: { storePath, bindingId: binding.id, claimId: claim.id } };
}

test('ready claim guard locks exact readback through synchronous write and then releases it', () => {
  const f = readyClaimFixture(); let writes = 0;
  const competing = new DatabaseConstructor(f.reference.storePath);
  competing.pragma('busy_timeout = 0');
  try {
    claimReadback.withReadyManagedWorkerClaimDispatch(f.reference, f.ready, 'own-task', 'source',
      f.claim.revision, () => {
        assert.throws(() => competing.prepare('UPDATE managed_owner_bindings SET revision = revision + 1 WHERE id = ?')
          .run(f.claim.id), /locked/u);
        writes++;
      });
    assert.equal(writes, 1);
    assert.equal(competing.prepare('UPDATE managed_owner_bindings SET revision = revision + 1 WHERE id = ?')
      .run(f.claim.id).changes, 1);
    assert.throws(() => claimReadback.withReadyManagedWorkerClaimDispatch(f.reference, f.ready,
      'own-task', 'source', f.claim.revision, () => { writes++; }),
    error => error instanceof claimReadback.ManagedWorkerClaimDispatchError && error.outcome === 'not-dispatched');
    assert.equal(writes, 1);
  } finally { competing.close(); f.store.close(); }
});

test('ready claim guard refuses every stale worker or bridge identity before write', () => {
  const fields = ['id', 'binding_id', 'host_id', 'thread_id', 'source_id', 'owner_epoch',
    'canonical_home', 'family_root', 'state', 'revision', 'backend_generation', 'registry_revision',
    'endpoint_ref', 'host_pid', 'host_birth', 'backend_pid', 'backend_birth'];
  for (const field of fields) {
    const f = readyClaimFixture(); const db = new DatabaseConstructor(f.reference.storePath);
    try {
      db.pragma('foreign_keys = OFF');
      const value = ['revision', 'backend_generation', 'registry_revision', 'host_pid', 'backend_pid'].includes(field)
        ? 999 : field === 'state' ? 'unavailable' : 'foreign';
      db.prepare(`UPDATE managed_owner_bindings SET ${field} = ? WHERE id = ?`).run(value, f.claim.id);
      let writes = 0;
      assert.throws(() => claimReadback.withReadyManagedWorkerClaimDispatch(f.reference, f.ready,
        'own-task', 'source', f.claim.revision, () => { writes++; }),
      error => error instanceof claimReadback.ManagedWorkerClaimDispatchError && error.outcome === 'not-dispatched', field);
      assert.equal(writes, 0, field);
    } finally { db.close(); f.store.close(); }
  }
  for (const [field, value] of [['attached', 0], ['host_id', 'remote'], ['thread_id', 'foreign'], ['source_id', 'foreign']] as const) {
    const f = readyClaimFixture(); const db = new DatabaseConstructor(f.reference.storePath);
    try {
      db.prepare(`UPDATE bridge_bindings SET ${field} = ? WHERE id = ?`).run(value, f.reference.bindingId);
      assert.throws(() => claimReadback.withReadyManagedWorkerClaimDispatch(f.reference, f.ready,
        'own-task', 'source', f.claim.revision, () => { assert.fail('must not write'); }),
      error => error instanceof claimReadback.ManagedWorkerClaimDispatchError && error.outcome === 'not-dispatched');
    } finally { db.close(); f.store.close(); }
  }
});

test('ready guard rejects async write before entry and classifies write failure unknown', () => {
  const f = readyClaimFixture(); let writes = 0;
  try {
    assert.throws(() => claimReadback.withReadyManagedWorkerClaimDispatch(f.reference, f.ready,
      'own-task', 'source', f.claim.revision, async () => { writes++; }),
    error => error instanceof claimReadback.ManagedWorkerClaimDispatchError && error.outcome === 'not-dispatched');
    assert.equal(writes, 0);
    assert.throws(() => claimReadback.withReadyManagedWorkerClaimDispatch(f.reference, f.ready,
      'own-task', 'source', f.claim.revision, () => { writes++; throw new Error('write failed'); }),
    error => error instanceof claimReadback.ManagedWorkerClaimDispatchError && error.outcome === 'unknown');
    assert.equal(writes, 1);
    // Ready readback must never relax the revision-zero launch path.
    assert.throws(() => claimReadback.readManagedWorkerClaim({ storePath: f.reference.storePath,
      bindingId: f.reference.bindingId }, f.ready, 'own-task'));
  } finally { f.store.close(); }
});

test('ready guard close ambiguity is unknown after callback, not-dispatched before callback', t => {
  const f = readyClaimFixture(); let writes = 0;
  // Keep scheduler stalls from expiring the claim before the close fault is exercised.
  t.mock.method(performance, 'now', () => 0);
  const prototype = DatabaseConstructor.prototype;
  const close = prototype.close;
  prototype.close = function () { close.call(this); throw new Error('close ambiguous'); };
  try {
    assert.throws(() => claimReadback.withReadyManagedWorkerClaimDispatch(f.reference, f.ready,
      'own-task', 'source', f.claim.revision, () => { writes++; }),
    error => error instanceof claimReadback.ManagedWorkerClaimDispatchError && error.outcome === 'unknown');
    assert.throws(() => claimReadback.withReadyManagedWorkerClaimDispatch(f.reference, f.ready,
      'own-task', 'wrong-source', f.claim.revision, () => { writes++; }),
    error => error instanceof claimReadback.ManagedWorkerClaimDispatchError && error.outcome === 'not-dispatched');
    assert.equal(writes, 1);
  } finally { prototype.close = close; f.store.close(); }
});

test('ready guard deadline prevents a late write and preserves ambiguity after entry', t => {
  const f = readyClaimFixture();
  let writes = 0;
  let now = 0;
  let step = 100;
  t.mock.method(performance, 'now', () => {
    const at = now;
    now += step;
    return at;
  });
  try {
    assert.throws(() => claimReadback.withReadyManagedWorkerClaimDispatch(f.reference, f.ready,
      'own-task', 'source', f.claim.revision, () => { writes++; }),
    error => error instanceof claimReadback.ManagedWorkerClaimDispatchError && error.outcome === 'not-dispatched');
    assert.equal(writes, 0);

    step = 0;
    assert.throws(() => claimReadback.withReadyManagedWorkerClaimDispatch(f.reference, f.ready,
      'own-task', 'source', f.claim.revision, () => { writes++; now += 100; }),
    error => error instanceof claimReadback.ManagedWorkerClaimDispatchError && error.outcome === 'unknown');
    assert.equal(writes, 1);
  } finally { f.store.close(); }
});

test('ready operation guard refuses stale original stream generation with unchanged claim revision', () => {
  const f = readyClaimFixture(), operationId = randomUUID();
  const task = { hostId: 'local', threadId: 'own-task', sourceId: 'source' };
  const db = new DatabaseConstructor(f.reference.storePath); let writes = 0;
  try {
    f.store.recordOperation(operationId, task);
    f.store.captureManagedOperationAuthority(operationId, task, f.claim, 0);
    db.prepare('INSERT INTO bridge_values(key, value) VALUES (?, ?)').run(
      `stream-generation:${f.reference.bindingId}`, JSON.stringify(1));
    assert.equal(f.store.managedOwner(task)?.revision, f.claim.revision);
    assert.throws(() => claimReadback.withReadyManagedWorkerClaimDispatch(f.reference, f.ready,
      'own-task', 'source', f.claim.revision, () => { writes++; }, operationId),
    error => error instanceof claimReadback.ManagedWorkerClaimDispatchError && error.outcome === 'not-dispatched');
    assert.equal(writes, 0);
  } finally { db.close(); f.store.close(); }
});

test('ready operation guard refuses missing and malformed immutable authority before write', () => {
  const f = readyClaimFixture(), operationId = randomUUID();
  const task = { hostId: 'local', threadId: 'own-task', sourceId: 'source' };
  const db = new DatabaseConstructor(f.reference.storePath); let writes = 0;
  const refuse = () => assert.throws(() => claimReadback.withReadyManagedWorkerClaimDispatch(f.reference,
    f.ready, 'own-task', 'source', f.claim.revision, () => { writes++; }, operationId),
  error => error instanceof claimReadback.ManagedWorkerClaimDispatchError && error.outcome === 'not-dispatched');
  try {
    f.store.recordOperation(operationId, task);
    refuse();
    const authority = f.store.captureManagedOperationAuthority(operationId, task, f.claim, 0);
    for (const malformed of ['not-json', JSON.stringify({ ...authority, schemaVersion: 2 }),
      JSON.stringify({ ...authority, operationId: randomUUID() }),
      JSON.stringify({ ...authority, taskKey: 'foreign' }),
      JSON.stringify({ ...authority, bindingId: randomUUID() }),
      JSON.stringify({ ...authority, streamGeneration: -1 }),
      JSON.stringify({ ...authority, streamGeneration: null }),
      JSON.stringify({ ...authority, claim: { ...authority.claim, revision: authority.claim.revision + 1 } }),
      JSON.stringify({ ...authority, claim: { ...authority.claim, evidence: { ...authority.claim.evidence,
        host: { pid: authority.claim.evidence.host!.pid, birthTicks: '999' } } } })]) {
      db.prepare('UPDATE bridge_managed_operation_authorities SET authority = ? WHERE operation_id = ?')
        .run(malformed, operationId);
      refuse();
    }
    assert.equal(writes, 0);
  } finally { db.close(); f.store.close(); }
});

test('ready operation guard accepts the immutable original scope in sending and uncertain states', () => {
  const f = readyClaimFixture(), operationId = randomUUID();
  const task = { hostId: 'local', threadId: 'own-task', sourceId: 'source' };
  const db = new DatabaseConstructor(f.reference.storePath); let writes = 0;
  try {
    f.store.recordOperation(operationId, task);
    f.store.captureManagedOperationAuthority(operationId, task, f.claim, 0);
    claimReadback.withReadyManagedWorkerClaimDispatch(f.reference, f.ready,
      'own-task', 'source', f.claim.revision, () => { writes++; }, operationId);
    f.store.finishOperation(operationId, 'uncertain');
    claimReadback.withReadyManagedWorkerClaimDispatch(f.reference, f.ready,
      'own-task', 'source', f.claim.revision, () => { writes++; }, operationId);
    assert.equal(writes, 2);
    // Readback must neither rewrite original authority nor rebind its generation.
    assert.equal(f.store.managedOperationAuthority(task, operationId)?.streamGeneration, 0);
    db.prepare('UPDATE bridge_managed_operation_authorities SET task_key = ? WHERE operation_id = ?')
      .run('foreign', operationId);
    assert.throws(() => claimReadback.withReadyManagedWorkerClaimDispatch(f.reference, f.ready,
      'own-task', 'source', f.claim.revision, () => { writes++; }, operationId),
    error => error instanceof claimReadback.ManagedWorkerClaimDispatchError && error.outcome === 'not-dispatched');
    assert.equal(writes, 2);
  } finally { db.close(); f.store.close(); }
});
