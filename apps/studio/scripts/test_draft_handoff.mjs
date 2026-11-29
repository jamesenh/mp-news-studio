import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import vm from "node:vm";
import { checkDraftHandoff, claimDraftHandoff, issueDraftHandoff, verifyDraftHandoff } from "../src/services/draft-handoff.ts";
import { claimNextPublishOperation, createPublishOperation, reportPublishOperationResult } from "../src/services/publishing.ts";

const site = "https://studio.example";
const secret = "fake-publisher";

function fixture() {
  const sql = new DatabaseSync(":memory:");
  sql.exec(fs.readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8"));
  sql.exec(`INSERT INTO articles (id, current_version, created_at, updated_at) VALUES ('art-a', 1, 't', 't'), ('art-other', 1, 't', 't');
    INSERT INTO article_versions (id, article_id, version, title, created_at) VALUES
      ('v1', 'art-a', 1, 'Saved title', 't'), ('v2', 'art-a', 2, 'Next title', 't'), ('other', 'art-other', 1, 'Other', 't');`);
  const db = { prepare(query) {
    const stmt = sql.prepare(query);
    const bind = (...args) => ({
      first: async () => stmt.get(...args) ?? null,
      all: async () => ({ results: stmt.all(...args) }),
      run: async () => ({ meta: stmt.run(...args) }),
    });
    return { ...bind(), bind };
  } };
  return { sql, db, issue: (version) => issueDraftHandoff(db, secret, site, "default", "art-a", version) };
}

test("read-only issue, scoped claim and single draft add/update", async () => {
  const { sql, db, issue } = fixture();
  const v1 = await issue(1);
  assert.equal(v1.title, "Saved title");
  assert.equal(v1.action, "draft_add");
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM wechat_operations").get().n, 0);
  const other = await createPublishOperation(db, { article_id: "art-other", action: "draft_add" });
  assert.equal(await verifyDraftHandoff(secret, "https://different.example", v1.ticket), null);
  assert.equal(await verifyDraftHandoff(secret, site, "A" + v1.ticket), null);
  const savedTime = Date.now;
  try {
    Date.now = () => v1.expires_at * 1000;
    assert.equal(await verifyDraftHandoff(secret, site, v1.ticket), null);
  } finally { Date.now = savedTime; }
  const data = await verifyDraftHandoff(secret, site, v1.ticket);
  const [a, b] = await Promise.all([claimDraftHandoff(db, data, "fake"), claimDraftHandoff(db, data, "fake")]);
  assert.equal(a.task.article_id, "art-a");
  assert.equal(b.operation.status, "running");
  assert.equal(b.task, null);
  assert.equal(sql.prepare("SELECT status FROM wechat_operations WHERE id = ?").get(other.id).status, "queued");
  assert.equal(await checkDraftHandoff(db, a.task.operation_id), true);
  assert.equal((await claimNextPublishOperation(db, "ordinary")).operation_id, other.id);
  await reportPublishOperationResult(db, a.task.operation_id, { status: "succeeded", draft_media_id: "mock-draft-1", result: { readback_verified: true } });
  const replay = await claimDraftHandoff(db, data, "fake");
  assert.equal(replay.task, null);
  assert.equal(replay.operation.draft_media_id, "mock-draft-1");
  const sameVersion = await issue(1);
  assert.equal(sameVersion.action, "draft_update");
  assert.equal((await claimDraftHandoff(db, sameVersion, "fake")).task, null);
  sql.exec("UPDATE articles SET current_version = 2 WHERE id = 'art-a'");
  assert.equal(await issue(1), null);
  const v2 = await issue(2);
  assert.equal(v2.action, "draft_update");
  const next = await claimDraftHandoff(db, v2, "fake");
  assert.equal(next.task.draft_media_id, "mock-draft-1");
  sql.exec("UPDATE articles SET current_version = 1, status = 'draft' WHERE id = 'art-a'");
  assert.equal(await checkDraftHandoff(db, next.task.operation_id), false);
  await reportPublishOperationResult(db, next.task.operation_id, { status: "succeeded" });
  assert.equal(sql.prepare("SELECT status FROM articles WHERE id = 'art-a'").get().status, "draft");
});

test("stale tickets, changed bindings and uncertain other versions do not create rows", async () => {
  const { sql, db, issue } = fixture();
  const original = await issue(1);
  sql.exec("UPDATE articles SET current_version = 2 WHERE id = 'art-a'");
  assert.equal((await claimDraftHandoff(db, original, "fake")).task, null);
  const v2 = await issue(2);
  sql.exec(`INSERT INTO wechat_operations (id, account_key, article_id, article_version, action, idempotency_key, status, created_at, updated_at)
    VALUES ('old', 'default', 'art-a', 1, 'draft_add', 'old-key', 'needs_reconciliation', 't', 't')`);
  assert.equal((await claimDraftHandoff(db, v2, "fake")).task, null);
  sql.exec("UPDATE wechat_operations SET status = 'succeeded', draft_media_id = 'existing' WHERE id = 'old'");
  assert.equal((await claimDraftHandoff(db, v2, "fake")).task, null);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM wechat_operations").get().n, 1);
});

test("desktop/mobile open, copy, permission fallback and cancel issue no write requests", async () => {
  const elements = new Map();
  const node = (id) => {
    if (!elements.has(id)) elements.set(id, {
      handlers: {}, addEventListener(event, fn) { this.handlers[event] = fn; }, showModal() { this.open = true; },
      close() { this.open = false; }, focus() {}, select() { this.selected = true; },
    });
    return elements.get(id);
  };
  const writes = [];
  const requests = [];
  const context = vm.createContext({
    document: { getElementById: node, querySelectorAll: () => [] },
    window: { location: { origin: site }, matchMedia: () => ({ addEventListener() {} }), addEventListener() {} },
    localStorage: { getItem: () => null }, navigator: { clipboard: { writeText: async (text) => { writes.push(text); } } },
    fetch: async (path, options) => {
      requests.push({ path, method: options.method ?? "GET" });
      return { ok: true, json: async () => ({ article_id: "art-a", article_version: 1, title: "已保存的标题",
        account_key: "default", action: "draft_add", expires_at: Date.now() / 1000 + 3600, ticket: "mock.signed" }) };
    },
  });
  const src = fs.readFileSync(new URL("../src/web/app.js", import.meta.url), "utf8");
  const script = src.slice(0, src.lastIndexOf("  applyTheme();"));
  vm.runInContext(script + `state.currentArticle = { id: 'art-a', current_version: 1, current: { title: '已保存的标题' } }; bindStaticEvents(); })();`, context);
  const text = node("wechat-handoff-text");
  for (const id of ["btn-sync-wechat", "mbtn-sync"]) {
    await node(id).handlers.click();
    assert.match(text.value, /已保存版本：v1/);
    assert.match(text.value, /首次新增草稿/);
    assert.match(text.value, /python -m app.cli draft-handoff --ticket mock.signed/);
    await node("btn-copy-wechat-handoff").handlers.click();
    node("wechat-handoff").close();
  }
  context.navigator.clipboard.writeText = async () => { throw Error("permission denied"); };
  await node("btn-sync-wechat").handlers.click();
  await node("btn-copy-wechat-handoff").handlers.click();
  assert.equal(text.selected, true);
  assert.equal(writes.length, 2);
  assert.deepEqual(requests, Array.from({ length: 3 }, () => ({ path: "/api/editor/articles/art-a/draft-handoff?version=1", method: "GET" })));
});