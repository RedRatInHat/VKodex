import { test } from "node:test";
import { strict as assert } from "node:assert";
import Database from "better-sqlite3";
import { assertRollbackQueuesEmpty, bindingColumns, installProviderColumn, migrateBindingProviders } from "../src/bridge/application-schema.js";
import { BridgeStore } from "../src/bridge/store.js";
import { readPermissions, replacePermissions } from "../src/bridge/application-access.js";

function setup(quoted = false) {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec("CREATE TABLE " + (quoted ? '"bridge_bindings"' : 'bridge_bindings') + " (" + bindingColumns + ")");
  installProviderColumn(db, "legacy");
  db.exec(`CREATE TABLE history (binding_id TEXT REFERENCES bridge_bindings(id), receipt TEXT);
    INSERT INTO bridge_bindings(rowid,id,host_id,thread_id,title,peer_id,source_id) VALUES(7,'initial','local','same','A',2000000001,'x');
    INSERT INTO bridge_bindings(rowid,id,host_id,thread_id,title,peer_id,source_id,provider,attached)
      VALUES(10,'linked','@opencode','same','B',2000000002,'x','opencode',0);
    INSERT INTO history VALUES('linked','{"address":"frozen"}');`);
  return db;
}

function snapshot(db: Database.Database) {
  return {
    schema: db.prepare("SELECT type,name,sql FROM sqlite_schema ORDER BY name").all(),
    bindings: db.prepare("SELECT rowid,* FROM bridge_bindings ORDER BY id").all(),
    history: db.prepare("SELECT * FROM history ORDER BY rowid").all(),
  };
}

test("legacy rollback protects both generations of an input even without a format change", t => {
  for (const legacy of [true, false]) {
    const store = new BridgeStore(":memory:", { applications: [{ key: "lab" }] });
    t.after(() => store.close());
    const db = store["db"];
    if (legacy) migrateBindingProviders(db, "legacy");
    const before = db.prepare("SELECT sql FROM sqlite_schema WHERE name='bridge_bindings'").get();
    const peerId = 2000000001;
    const batch = { peerId, parts: [], startedAt: 8, updatedAt: 9 };
    store.saveInputBatch({ ...batch, id: "first", state: "dispatching" });
    store.saveInputBatch({ ...batch, id: "next", state: "collecting" });
    assert.throws(() => migrateBindingProviders(db, "legacy"), /sealed inputs/u);
    assert.deepEqual(db.prepare("SELECT sql FROM sqlite_schema WHERE name='bridge_bindings'").get(), before);
    assert.equal(db.pragma("foreign_keys", { simple: true }), 1);
    assert.deepEqual(db.prepare("SELECT batch_id FROM bridge_sealed_input_batches").all(), [{ batch_id: "first" }]);
    store.removeInputBatch(peerId, "first");
    assert.throws(() => migrateBindingProviders(db, "legacy"), /pending input batches/u);
    assert.deepEqual(db.prepare("SELECT batch_id FROM bridge_input_batches").all(), [{ batch_id: "next" }]);
    store.removeInputBatch(peerId, "next");
    migrateBindingProviders(db, "legacy");
  }
});

test("offline rollback recognizes new permission formats independently of the installed adapters", t => {
  const store = new BridgeStore(":memory:", { applications: [{ key: "other" }] });
  t.after(() => store.close());
  const db = store["db"];
  const target = { provider: "lab", id: "example", address: "approved" };
  const write = db.transaction((revision?: number, format?: 2) =>
    replacePermissions(db, target, revision, { text: true }, format));
  const original = write();
  assertRollbackQueuesEmpty(db);
  const extended = write(original, 2);
  assert.throws(() => assertRollbackQueuesEmpty(db), /extended application permissions/u);
  assert.throws(() => migrateBindingProviders(db, "legacy"), /extended application permissions/u);
  assert.equal(readPermissions(db, target, extended)?.format, 2);
  const back = write(extended);
  assert.equal(readPermissions(db, target, back)?.format, undefined);
  assertRollbackQueuesEmpty(db);
  assert.throws(() => readPermissions(db, target, original));
});

test("rollback detects pending VK conflicts but ignores unrelated historical markers", t => {
  const store = new BridgeStore(":memory:", { applications: [{ key: "lab" }] });
  t.after(() => store.close());
  const db = store["db"];
  store.enqueue("test", 2000000001, { text: "answer" });
  assert.equal(store.sending(store.pendingDeliveries()[0]!), true);
  const pending = store.pendingDeliveries()[0]!;
  store.setValue("vk-receipt-conflict:2000000002:" + pending.id, { reason: "content" });
  assertRollbackQueuesEmpty(db);
  store.recordReadbackConflict(pending, "duplicate");
  assert.throws(() => migrateBindingProviders(db, "legacy"), /conflicting VK receipts/u);
  assert.deepEqual(store.pendingDeliveries(), [pending]);
  assert.deepEqual(store.readbackConflict(pending), { reason: "duplicate" });
});

test("ordinary Codex updates retain an existing host beginning with @ on both legacy schemas", t => {
  const task = { hostId: "@legacy", threadId: "same", sourceId: "x", title: "Before", workspace: process.cwd(), updatedAt: 1 };
  for (const provider of [false, true]) {
    const store = new BridgeStore(":memory:", { applications: provider ? [{ key: "lab" }] : [] });
    if (provider) migrateBindingProviders(store["db"], "legacy");
    t.after(() => store.close());
    const db = store["db"];
    db.exec(`INSERT INTO bridge_bindings(id, host_id, thread_id, source_id, title, peer_id, chat_state)
      VALUES ('existing', '@legacy', 'same', 'x', 'Before', 2000000001, 'ready')`);
    const original = store.byPeer(2000000001)!;
    assert.equal(original.id, "existing");
    assert.deepEqual(store.ensureBinding({ ...task, title: "After" }), { ...original, title: "After" });
    assert.throws(() => store.ensureBinding({ ...task, hostId: "@opencode" }), /Reserved host/u);
    assert.equal(store.bindings().length, 1);
  }
});

test("the expanded schema blocks a Codex upsert on another application's address", t => {
  const store = new BridgeStore(":memory:", { applications: [{ key: "lab" }] });
  t.after(() => store.close());
  const db = store["db"];
  migrateBindingProviders(db, "applications");
  db.exec(`INSERT INTO bridge_bindings(id, host_id, thread_id, source_id, title, peer_id, provider, attached)
    VALUES ('held', '@lab', 'same', 'x', 'Original', 2000000001, 'lab', 0)`);
  const task = { hostId: "@lab", threadId: "same", sourceId: "x", title: "Changed", workspace: process.cwd(), updatedAt: 1 };
  assert.throws(() => store.ensureBinding(task));
  assert.throws(() => store.ensureBinding({ ...task, threadId: "other" }));
  assert.deepEqual(db.prepare("SELECT id, title, provider FROM bridge_bindings").all(),
    [{ id: "held", title: "Original", provider: "lab" }]);
  assert.equal(store.byPeer(2000000001), null);
});

test("both legacy spellings roll forward and back with original and post-upgrade rows and receipts", t => {
  for (const quoted of [false, true]) {
    const db = setup(quoted);
    t.after(() => db.close());
    const before = snapshot(db);
    migrateBindingProviders(db, "applications");
    migrateBindingProviders(db, "applications");
    assert.deepEqual(snapshot(db).bindings, before.bindings);
    db.exec(`INSERT INTO bridge_bindings(id,host_id,thread_id,title,peer_id,source_id)
      VALUES('later','local','same','Later',2000000003,'second');
      INSERT INTO history VALUES('later', 'new receipt');`);
    const upgraded = snapshot(db);
    migrateBindingProviders(db, "legacy");
    migrateBindingProviders(db, "legacy");
    assert.deepEqual(snapshot(db), { ...upgraded, schema: before.schema });
    assert.equal(db.pragma("foreign_keys", { simple: true }), 1);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
    assert.throws(() => db.exec("UPDATE bridge_bindings SET attached=1 WHERE id='linked'"));
  }
});

test("independent providers can reuse native IDs but never a peer or another provider's host", t => {
  const db = setup();
  t.after(() => db.close());
  function insert(key: string, peer: number, host = "@" + key, attached = 0, source = "x") {
    db.prepare(`INSERT INTO bridge_bindings(id,provider,host_id,thread_id,title,peer_id,source_id,attached)
      VALUES(?,?,?,'same','Test',?,?,?)`).run(key + peer, key, host, peer, source, attached);
  }
  assert.throws(() => insert("one", 2000000003));
  migrateBindingProviders(db, "applications");
  insert("one", 2000000003);
  insert("two", 2000000004);
  insert("two", 2000000005, "@two", 0, "different");
  assert.throws(() => insert("one", 2000000006));
  assert.throws(() => insert("other", 2000000002));
  assert.throws(() => insert("other", 2000000003));
  assert.throws(() => insert("other", 2000000007, "@one"));
  assert.throws(() => insert("other", 2000000007, "@other", 1));
  assert.throws(() => insert("other", 99));
  assert.throws(() => insert("codex", 2000000007, "@one", 0, "another"));
  for (const invalid of ["", "unbound", "ONE", "one:", "a".repeat(49), "x\0hidden", "7seven"])
    assert.throws(() => insert(invalid, 2000000007));
  assert.throws(() => db.exec("UPDATE bridge_bindings SET title = 'changed' WHERE provider = 'one'"));
  const saved = snapshot(db);
  assert.throws(() => migrateBindingProviders(db, "legacy"), /additional application/u);
  assert.deepEqual(snapshot(db), saved);
  assert.equal(db.pragma("foreign_keys", { simple: true }), 1);
});

test("an unknown index or a reserved host collision aborts the entire rebuild", t => {
  for (const ddl of ["CREATE INDEX extra ON bridge_bindings(title)", "UPDATE bridge_bindings SET host_id='@reserved' WHERE id='initial'"]) {
    const db = setup();
    t.after(() => db.close());
    db.exec(ddl);
    const before = snapshot(db);
    assert.throws(() => migrateBindingProviders(db, "applications"));
    assert.deepEqual(snapshot(db), before);
    assert.equal(db.pragma("foreign_keys", { simple: true }), 1);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
  }
});
