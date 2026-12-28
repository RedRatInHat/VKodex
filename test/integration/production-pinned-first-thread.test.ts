import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';
import DatabaseConstructor from 'better-sqlite3';
import { AppServerUnavailableError } from '../../src/codex/app-server-connection.js';
import { compileControlledNativeStartParams } from '../../src/desktop/controlled-native-task-creator.js';
import { captureAuthenticatedProfileSourcePreflight } from
  '../../src/desktop/controlled-native-source-proof.js';
import { createPinnedDetachedProfileConnection, detachedProfileKey } from
  '../../src/codex/detached-profile-capability.js';
import { ensureProtectedLocalDirectory } from '../../src/desktop/managed-worker-private-state.js';
import { createNativeFirstTurnPrivateKey } from '../../src/desktop/native-first-turn-private-key.js';
import { NativeFirstTurnBootstrapJournal } from
  '../../src/desktop/native-first-turn-bootstrap-journal.js';
import { prepareNativeFirstThreadStart } from '../../src/desktop/native-first-turn-thread-start.js';
import { dispatchPreparedNativeFirstThreadStartCanary } from
  '../../src/desktop/native-first-thread-start-canary.js';
import { observeNativeFirstTurnCandidate } from
  '../../src/desktop/native-first-turn-candidate-observation.js';
import { prepareAndReserveNativeFirstTurn } from
  '../../src/desktop/native-first-turn-bootstrap-preparation.js';
import { dispatchPreparedNativeFirstTurnCanary } from
  '../../src/desktop/native-first-turn-canary.js';
import { readWindowsProcessIdentity } from '../../src/desktop/windows-process-identity.js';
import { powerShellEnvironment } from '../../src/desktop/windows-powershell-environment.js';
import { privateDirectoryAclVerificationScript, WINDOWS_PRIVATE_DIRECTORY_DIRECT_TIMEOUT_MS } from
  '../../src/desktop/windows-private-directory.js';

type AclPhase = 'ok' | 'acl-exit' | 'output-invalid' | 'timeout' | 'helper-error';
function aclPhase(directory: string): AclPhase {
  const root = process.env.SystemRoot ?? '';
  if (!path.win32.isAbsolute(root)) return 'helper-error';
  const executable = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const modulePath = path.win32.join(path.dirname(executable), 'Modules');
  const command = "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';$p=[Console]::In.ReadToEnd().Trim();" +
    privateDirectoryAclVerificationScript;
  const environment = powerShellEnvironment(modulePath);
  const encoded = Buffer.from(command, 'utf16le').toString('base64');
  const result = spawnSync(executable,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    input: directory, encoding: 'utf8', windowsHide: true,
    timeout: WINDOWS_PRIVATE_DIRECTORY_DIRECT_TIMEOUT_MS, maxBuffer: 4096, env: environment,
  });
  if (result.error) return (result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT'
    ? 'timeout' : 'helper-error';
  if (result.status === 0 && result.stdout === 'OK' && !result.stderr.trim()) return 'ok';
  return result.status === null ? 'helper-error' : result.status === 0 ? 'output-invalid' : 'acl-exit';
}

type AclPhases = readonly [AclPhase, AclPhase, AclPhase, AclPhase];

function aclFailureSummary(phases: AclPhases): string {
  const [serverRoot, profileRoot, profileDirectory, epochDirectory] = phases;
  return `Pinned connection failed; protected ACL phases: server-root=${serverRoot}, ` +
    `profile-root=${profileRoot}, profile-directory=${profileDirectory}, ` +
    `epoch-directory=${epochDirectory}`;
}

test('Windows production-pinned authenticated source permits one fenced first thread/start', {
  skip: process.platform !== 'win32', timeout: 90_000,
}, async () => {
  const localAppData = process.env.LOCALAPPDATA;
  assert.ok(localAppData && path.win32.isAbsolute(localAppData));
  const root = path.join(localAppData, `VKodex-first-start-integration-${randomUUID()}`);
  const serverToken = `integration-${randomUUID().replaceAll('-', '')}`;
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: 1024 * 1024,
    verifyClient: (info: { req: import('node:http').IncomingMessage }) =>
      info.req.headers.authorization === `Bearer ${serverToken}` });
  const serverListening = new Promise<void>(resolve => server.once('listening', resolve));
  let serverError: unknown;
  let startRequests = 0;
  let turnStartRequests = 0;
  let queueHasPendingItem = false;
  const methods: string[] = [];
  const sockets = new Set<WebSocket>();
  let journal: NativeFirstTurnBootstrapJournal | undefined;
  let client: ReturnType<typeof createPinnedDetachedProfileConnection> | undefined;
  let listening = false;
  try {
    // Let the ACL helper create protected leaves; precreating them with mkdir
    // would leave an inherited ACL that its existing-directory check refuses.
    await ensureProtectedLocalDirectory(root);
    const serverRoot = path.join(root, 'server');
    const profileRoot = path.join(serverRoot, 'profiles');
    const home = path.join(root, 'source-home');
    const workspace = path.join(root, 'workspace');
    await ensureProtectedLocalDirectory(serverRoot);
    await ensureProtectedLocalDirectory(profileRoot);
    await Promise.all([mkdir(home), mkdir(workspace)]);
    await mkdir(path.join(home, 'sessions'), { recursive: true });
    const canonicalHome = await realpath(home);
    const privateDirectory = path.join(profileRoot, detachedProfileKey(canonicalHome));
    await ensureProtectedLocalDirectory(privateDirectory);

    const epoch = randomUUID();
    const epochDirectory = path.join(privateDirectory, epoch);
    await ensureProtectedLocalDirectory(epochDirectory);
    await writeFile(path.join(epochDirectory, 'token'), serverToken, { flag: 'wx' });
    await serverListening;
    listening = true;
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const processIdentity = readWindowsProcessIdentity(process.pid, 2_000);
    assert.ok(processIdentity && processIdentity.pid === process.pid);
    const descriptor = { schemaVersion: 1 as const, epoch,
      profileKey: detachedProfileKey(canonicalHome), home: canonicalHome,
      url: `ws://127.0.0.1:${address.port}`,
      backend: { pid: processIdentity.pid, birthTicks: processIdentity.birthTicks } };
    await writeFile(path.join(privateDirectory, 'ready.json'), JSON.stringify(descriptor), { flag: 'wx' });

    const key = await createNativeFirstTurnPrivateKey(privateDirectory);
    key.fill(0);
    const journalPath = path.join(privateDirectory, 'first-turn.sqlite');
    journal = new NativeFirstTurnBootstrapJournal(journalPath);
    const threadId = randomUUID();
    const scope = { operationId: randomUUID(), sourceId: 'windows-production-pinned-integration',
      sourceGeneration: randomUUID(), ownerEpoch: randomUUID() };
    const policy = { model: 'gpt-5.6-sol', modelProvider: 'openai', effort: 'medium', cwd: workspace,
      runtimeWorkspaceRoots: [workspace], allowedEnvironments: [[]], approvalPolicy: 'never',
      approvalsReviewer: 'user', activePermissionProfile: { id: ':read-only', extends: null },
      sandbox: { type: 'readOnly', networkAccess: false }, allowedServiceTiers: [null, 'default'] } as const;
    const preflight = await captureAuthenticatedProfileSourcePreflight({
      operationId: scope.operationId, sourceId: scope.sourceId,
      sourceGeneration: scope.sourceGeneration,
    }, canonicalHome, workspace);
    const protectedDirectories = [serverRoot, profileRoot, privateDirectory, epochDirectory] as const;
    const aclPhasesBeforeConnection = protectedDirectories.map(directory => aclPhase(directory)) as unknown as AclPhases;
    client = createPinnedDetachedProfileConnection(privateDirectory, canonicalHome, descriptor);
    const response = { thread: { id: threadId, status: { type: 'idle' }, turns: [], model: policy.model,
      modelProvider: policy.modelProvider, reasoningEffort: policy.effort, cwd: workspace, environments: [] },
      model: policy.model, modelProvider: policy.modelProvider, reasoningEffort: policy.effort,
      cwd: workspace, runtimeWorkspaceRoots: [workspace], approvalPolicy: policy.approvalPolicy,
      approvalsReviewer: policy.approvalsReviewer, activePermissionProfile: policy.activePermissionProfile,
      sandbox: policy.sandbox, serviceTier: 'default' };

    server.on('connection', (socket, request) => {
      try {
        assert.equal(request.headers.authorization, `Bearer ${serverToken}`);
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
        socket.on('message', frame => {
          void (async () => {
            const message = JSON.parse(frame.toString()) as Record<string, unknown>;
            if (typeof message.method === 'string') methods.push(message.method);
            if (message.id === undefined) return;
            if (message.method === 'initialize') {
              socket.send(JSON.stringify({ id: message.id, result: { serverInfo: { name: 'loopback-test' } } }));
              return;
            }
            if (message.method === 'thread/start') {
              startRequests++;
              assert.deepEqual(message.params, compileControlledNativeStartParams(policy));
              const reopened = new NativeFirstTurnBootstrapJournal(journalPath);
              try {
                assert.equal(reopened.getThreadStartFenceStatus(scope.operationId), 'passed');
                assert.equal(reopened.get(scope.operationId)?.state, 'thread-reserved');
              } finally { reopened.close(); }
              socket.send(JSON.stringify({ id: message.id, result: response }));
              return;
            }
            if (message.method === 'thread/read') {
              assert.deepEqual(message.params, { threadId, includeTurns: false });
              socket.send(JSON.stringify({ id: message.id, result: {
                thread: { id: threadId, status: { type: 'idle' }, turns: [] },
              } }));
              return;
            }
            if (message.method === 'turn/start') {
              turnStartRequests++;
              const reopened = new NativeFirstTurnBootstrapJournal(journalPath);
              try {
                assert.equal(reopened.getFirstTurnWriteFenceStatus(scope.operationId), 'passed');
                assert.equal(reopened.get(scope.operationId)?.state, 'turn-reserved');
              } finally { reopened.close(); }
              socket.send(JSON.stringify({ id: message.id, result: { turn: {
                id: randomUUID(), status: 'inProgress',
              } } }));
              return;
            }
            if (message.method === 'thread/turns/list') {
              assert.deepEqual(message.params, { threadId, limit: 2,
                sortDirection: 'asc', itemsView: 'summary' });
              socket.send(JSON.stringify({ id: message.id, result: {
                data: [], nextCursor: null, backwardsCursor: null,
              } }));
              return;
            }
            if (message.method === 'thread/goal/get') {
              assert.deepEqual(message.params, { threadId });
              socket.send(JSON.stringify({ id: message.id, result: { goal: null } }));
              return;
            }
            if (message.method === 'thread/queue/list') {
              assert.deepEqual(message.params, { threadId, limit: 2 });
              socket.send(JSON.stringify({ id: message.id, result: {
                data: queueHasPendingItem ? [{ id: 'pending-queue-item' }] : [],
                nextCursor: null,
              } }));
              return;
            }
            throw new Error('Unexpected native request method');
          })().catch(error => { serverError = error; socket.close(1011); });
        });
      } catch (error) { serverError = error; socket.close(1011); }
    });

    let outcome: Awaited<ReturnType<typeof dispatchPreparedNativeFirstThreadStartCanary>> | undefined;
    try {
      const prepared = await prepareNativeFirstThreadStart(journal, scope, policy, client, preflight);
      outcome = await dispatchPreparedNativeFirstThreadStartCanary(journal, prepared);
    } catch (error) {
      if (error instanceof AppServerUnavailableError)
        assert.fail(`Pinned connection unavailable (class=AppServerUnavailableError); ` +
          aclFailureSummary(aclPhasesBeforeConnection));
      throw error;
    }
    if (serverError !== undefined)
      assert.fail('Loopback fake server validation failed (class=loopback-protocol-error)');
    if (!outcome) assert.fail('Canary returned no outcome (class=missing-outcome)');
    if (outcome.kind !== 'accepted')
      assert.fail(`Canary did not accept the start (class=${outcome.diagnostic}; fence=${outcome.writeFence})`);
    assert.equal(outcome.diagnostic, 'accepted');
    assert.equal(outcome.writeFence, 'passed');
    assert.equal(outcome.record.state, 'thread-accepted');
    assert.equal(outcome.record.threadId, threadId);
    assert.equal(startRequests, 1);
    const initialized = await client.initializedSession();
    const idle = await observeNativeFirstTurnCandidate(journal, scope.operationId, client, preflight);
    assert.deepEqual(idle, { operationId: scope.operationId, threadId,
      backendGeneration: initialized.generation, journalRevision: 2, idleAndEmpty: true });
    assert.ok(Number.isSafeInteger(idle.backendGeneration) && idle.backendGeneration > 0);
    const bootstrapJournal = journal;
    const nativeMethods = () => methods.filter(method => method !== 'initialized');
    const qualifiedMethods = ['initialize', 'thread/start', 'thread/read', 'thread/turns/list',
      'thread/goal/get', 'thread/queue/list', 'thread/read'];
    assert.deepEqual(nativeMethods(), qualifiedMethods);

    const acceptedRecord = bootstrapJournal.get(scope.operationId);
    assert.ok(acceptedRecord?.threadId);
    const alternateJournal = new NativeFirstTurnBootstrapJournal(
      path.join(privateDirectory, 'alternate-first-turn.sqlite'));
    try {
      alternateJournal.persistThreadStartIntent({ operationId: acceptedRecord.operationId,
        sourceId: acceptedRecord.sourceId, sourceGeneration: acceptedRecord.sourceGeneration,
        ownerEpoch: acceptedRecord.ownerEpoch, threadStartFingerprint: acceptedRecord.threadStartFingerprint,
        backendIdentity: acceptedRecord.backendIdentity });
      alternateJournal.markThreadStartWriteFencePassed(acceptedRecord.operationId);
      alternateJournal.persistThreadAccepted({ operationId: acceptedRecord.operationId,
        expectedRevision: 1, threadId: acceptedRecord.threadId });
      const beforeAlternateQualification = nativeMethods();
      let alternateQualificationError: unknown;
      try {
        await alternateJournal.qualifyFirstTurnIngressLeaseScope(scope.operationId, client, preflight);
      } catch (error) { alternateQualificationError = error; }
      assert.deepEqual(nativeMethods(), beforeAlternateQualification,
        'an arbitrary bootstrap journal must be rejected before any native read');
      assert.ok(alternateQualificationError instanceof Error,
        'ingress qualification is restricted to the operation’s private bootstrap journal');
    } finally { alternateJournal.close(); }

    queueHasPendingItem = true;
    await assert.rejects(observeNativeFirstTurnCandidate(journal, scope.operationId, client, preflight),
      /Native first-turn idle state unqualified/u);
    assert.equal(serverError, undefined);
    assert.deepEqual(nativeMethods(), [...qualifiedMethods, 'thread/read', 'thread/turns/list',
      'thread/goal/get', 'thread/queue/list']);
    assert.equal(startRequests, 1);
    assert.equal(nativeMethods().filter(method => method === 'thread/start').length, 1);
    assert.equal(nativeMethods().some(method => method === 'turn/start' || method === 'model/turn/start'), false);

    queueHasPendingItem = false;
    const ingressScope = await bootstrapJournal.qualifyFirstTurnIngressLeaseScope(scope.operationId, client, preflight);
    const pendingQueueMethods = [...qualifiedMethods, 'thread/read', 'thread/turns/list',
      'thread/goal/get', 'thread/queue/list'];
    const leaseQualifiedMethods = [...pendingQueueMethods,
      'thread/read', 'thread/turns/list', 'thread/goal/get', 'thread/queue/list', 'thread/read'];
    assert.deepEqual(nativeMethods(), leaseQualifiedMethods);
    bootstrapJournal.acquireFirstTurnIngressLease(ingressScope);
    bootstrapJournal.assertFirstTurnIngressLeaseCurrent(ingressScope);
    assert.throws(() => bootstrapJournal.assertFirstTurnIngressLeaseCurrent({ ...ingressScope }), /ingress/u,
      'copying the public scalar scope cannot copy its in-memory admission authority');
    const reopenedForIngress = new NativeFirstTurnBootstrapJournal(journalPath);
    try {
      reopenedForIngress.assertFirstTurnIngressLeaseCurrent(ingressScope);
      assert.throws(() => reopenedForIngress.acquireFirstTurnIngressLease(ingressScope), /lease|conflict|ingress/u,
        'a separate SQLite handle cannot acquire the already-held singleton slot');
      assert.throws(() => reopenedForIngress.acquireFirstTurnIngressLease({ ...ingressScope }), /ingress/u,
        'a copied scope cannot acquire through a separate SQLite handle');
    } finally { reopenedForIngress.close(); }
    assert.deepEqual(nativeMethods(), leaseQualifiedMethods,
      'lease contention and copied-scope checks use only the durable journal');
    const beforeReservation = nativeMethods();
    assert.throws(() => bootstrapJournal.reserveFirstTurn({ operationId: scope.operationId, expectedRevision: 2,
      clientUserMessageId: 'reserved-only', keyedFingerprint: 'a'.repeat(64) }), /lease|ingress|conflict/u,
      'legacy reservation cannot bypass the held ingress lease');
    assert.equal(bootstrapJournal.get(scope.operationId)?.state, 'thread-accepted');
    assert.equal(bootstrapJournal.get(scope.operationId)?.revision, 2);
    const reservationFenceCheck = new DatabaseConstructor(journalPath, { readonly: true });
    try {
      assert.equal(reservationFenceCheck.prepare(`SELECT 1 AS present FROM native_first_turn_write_fences
        WHERE operation_id=?`).get(scope.operationId), undefined,
      'rejected legacy reservation leaves no first-turn write fence');
    } finally { reservationFenceCheck.close(); }
    const firstTurnSettings = { cwd: workspace, runtimeWorkspaceRoots: [workspace], approvalPolicy: 'never',
      approvalsReviewer: 'user', permissions: ':read-only', sandboxPolicy: { type: 'readOnly', networkAccess: false },
      model: policy.model, serviceTier: 'default', effort: 'medium', summary: null,
      collaborationMode: null, personality: null } as const;
    const firstTurnParams = { threadId, clientUserMessageId: 'canary-first-turn',
      input: [{ type: 'text', text: 'isolated canary input' }], turnTrigger: null, toolOutput: null,
      responsesapiClientMetadata: null, additionalContext: null, environments: null, cwd: workspace,
      runtimeWorkspaceRoots: [workspace], approvalPolicy: 'never', approvalsReviewer: 'user', sandboxPolicy: null,
      permissions: ':read-only', model: policy.model, serviceTier: 'default', serviceTierForTurn: null,
      effort: 'medium', summary: null, personality: null, outputSchema: null, collaborationMode: null,
      multiAgentMode: null, cyberAccessProgram: null } as const;
    const firstTurnIdentity = { operationId: acceptedRecord.operationId, sourceId: acceptedRecord.sourceId,
      sourceGeneration: acceptedRecord.sourceGeneration, ownerEpoch: acceptedRecord.ownerEpoch,
      threadStartFingerprint: acceptedRecord.threadStartFingerprint, backendIdentity: acceptedRecord.backendIdentity };
    const prepared = await prepareAndReserveNativeFirstTurn(bootstrapJournal, firstTurnIdentity, firstTurnParams,
      { taskId: threadId, ownerEpoch: acceptedRecord.ownerEpoch, effectiveSettings: firstTurnSettings }, ingressScope, client);
    assert.equal(bootstrapJournal.getFirstTurnWriteFenceStatus(scope.operationId), 'not-passed');
    assert.equal(bootstrapJournal.get(scope.operationId)?.state, 'turn-reserved');
    await assert.rejects(observeNativeFirstTurnCandidate(bootstrapJournal, scope.operationId, client, preflight),
      /Native first-turn candidate unqualified/u);
    assert.deepEqual(nativeMethods(), beforeReservation,
      'reservation remains local until the protected production dispatcher writes');
    assert.throws(() => bootstrapJournal.markFirstTurnWriteFencePassed(scope.operationId), /lease|ingress|conflict/u,
      'the legacy unscoped marker cannot bypass the ingress lease');
    const fault = new DatabaseConstructor(journalPath);
    try {
      fault.exec(`CREATE TRIGGER reject_ingress_uncertain BEFORE UPDATE ON native_first_turn_ingress_leases
        BEGIN SELECT RAISE(ABORT, 'simulated ingress persistence failure'); END`);
    } finally { fault.close(); }
    assert.throws(() => bootstrapJournal.markFirstTurnWriteFencePassedWithIngressLease(ingressScope), /ingress/u);
    assert.equal(bootstrapJournal.getFirstTurnWriteFenceStatus(scope.operationId), 'not-passed',
      'a failed lease update rolls the fence update back in the same transaction');
    assert.equal(bootstrapJournal.get(scope.operationId)?.state, 'turn-reserved');
    bootstrapJournal.assertFirstTurnIngressLeaseCurrent(ingressScope);
    const removeFault = new DatabaseConstructor(journalPath);
    try { removeFault.exec('DROP TRIGGER reject_ingress_uncertain'); }
    finally { removeFault.close(); }
    await assert.rejects(dispatchPreparedNativeFirstTurnCanary(bootstrapJournal, structuredClone(prepared)), /unqualified/u,
      'a copied preparation cannot consume the opaque production authority');
    const firstTurnOutcome = await dispatchPreparedNativeFirstTurnCanary(bootstrapJournal, prepared);
    assert.equal(firstTurnOutcome.kind, 'accepted');
    assert.equal(firstTurnOutcome.diagnostic, 'accepted');
    assert.equal(firstTurnOutcome.writeFence, 'passed');
    assert.equal(firstTurnOutcome.record.state, 'turn-accepted');
    assert.throws(() => bootstrapJournal.assertFirstTurnIngressLeaseCurrent(ingressScope), /lease|uncertain|current|ingress/u,
      'the atomic boundary retires the held scope into an uncertain write state');
    assert.equal(turnStartRequests, 1);
    await assert.rejects(dispatchPreparedNativeFirstTurnCanary(bootstrapJournal, prepared), /unqualified/u,
      'a consumed preparation cannot dispatch a second native turn');
    assert.equal(turnStartRequests, 1);
    assert.equal(serverError, undefined);
  } finally {
    await client?.close();
    journal?.close();
    for (const socket of sockets) socket.terminate();
    if (listening) await new Promise<void>(resolve => server.close(() => resolve()));
    else server.close();
    let fixtureExists = true;
    try { await lstat(root); }
    catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') fixtureExists = false;
      else throw error;
    }
    if (fixtureExists) {
      try {
        const entry = await lstat(root);
        const resolvedRoot = await realpath(root);
        const [resolvedParent, localParent] = await Promise.all([
          stat(path.dirname(resolvedRoot), { bigint: true }),
          stat(localAppData, { bigint: true }),
        ]);
        const comparable = (value: string) => path.win32.normalize(value).toLowerCase();
        assert.ok(entry.isDirectory() && !entry.isSymbolicLink());
        assert.equal(comparable(path.dirname(root)), comparable(localAppData));
        assert.equal(resolvedParent.dev, localParent.dev);
        assert.equal(resolvedParent.ino, localParent.ino);
        assert.equal(resolvedParent.birthtimeMs, localParent.birthtimeMs);
        assert.match(path.basename(resolvedRoot),
          /^VKodex-first-start-integration-[0-9a-f]{8}-[0-9a-f-]{27}$/u);
        const command = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:VKODEX_TEST_RECYCLE_TARGET, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin, [Microsoft.VisualBasic.FileIO.UICancelOption]::ThrowException)";
        await promisify(execFile)('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
          Buffer.from(command, 'utf16le').toString('base64')], { windowsHide: true, timeout: 60_000,
          env: { ...process.env, VKODEX_TEST_RECYCLE_TARGET: resolvedRoot }, maxBuffer: 64 * 1024 });
        await assert.rejects(lstat(root), { code: 'ENOENT' });
      } catch (error) {
        throw new Error(`Windows integration fixture could not be moved to Recycle Bin; preserved at ${root}`, { cause: error });
      }
    }
  }
});
