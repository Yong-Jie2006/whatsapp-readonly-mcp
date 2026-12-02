// Message ids after WhatsApp's 2026-07 rename, messages whose text is not loaded, and the disk read (on by default).
// Dummy WhatsApp and dummy data only, no Chrome, no network. Run: node --test tests/unloaded.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

globalThis.tr = (zh, en) => en;
globalThis.window = globalThis;
const { readWhatsApp } = await import("../extension/reader.js");
const { mediaInPage } = await import("../extension/downloader.js");

const G = "120363000000000001@g.us", A = "111@lid";
const K = (n) => `false_${G}_${n}_${A}`;
const OFF = Symbol.for("aifb.diskTextOff");

// Every way out is trapped; every use is recorded
const net = [], forbidden = [];
let modules = new Set();
for (const n of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource"]) globalThis[n] = function () { net.push(n); throw new Error("network: " + n); };
const req = (result) => { const r = { result }; queueMicrotask(() => r.onsuccess?.()); return r; };
globalThis.IDBKeyRange = { bound: (a, b) => [a, b] };

function wa({ mem = [], disk = [], bulkGet, schema = true }) {
  modules = new Set(); delete window[OFF];
  const guard = (o) => new Proxy(o, { get: (t, k) => { if (!(k in t) && typeof k === "string" && k !== "then") forbidden.push("table." + k); return t[k]; } });
  const chat = { id: { _serialized: G, server: "g.us", user: "1" }, formattedTitle: "Dummy Group", t: 1, unreadCount: 2, msgs: { getModelsArray: () => mem }, sendSeen() { forbidden.push("sendSeen"); }, loadEarlierMsgs() { forbidden.push("loadEarlierMsgs"); } };
  window.require = (n) => {
    modules.add(n);
    if (n === "WAWebCollections") return { Chat: { getModelsArray: () => [chat] }, Contact: { getModelsArray: () => [] } };
    if (n === "WAWebSchemaMessage") return schema ? { getMessageTable: () => guard({ bulkGet }) } : null;
    throw new Error("unexpected module " + n);
  };
  globalThis.indexedDB = {
    databases: async () => [{ name: "model-storage" }],
    open: () => req({
      objectStoreNames: { contains: (x) => x === "message", *[Symbol.iterator]() {} }, close() {},
      transaction: (s, mode) => {
        if (mode !== "readonly") forbidden.push("transaction " + mode);
        return { objectStore: () => ({ getAll: ([a, b]) => req(structuredClone(disk.filter((m) => m.id >= a && m.id <= b))), get: (k) => req(disk.find((m) => m.id === k)), openKeyCursor: () => req({ key: disk[0]?.id }), openCursor: () => req(null) }) };
      }
    })
  };
}
const row = (n, t, o = {}) => ({ id: K(n), from: A, author: A, t, type: "chat", msgRowOpaqueData: { _data: new ArrayBuffer(8), iv: new Uint8Array(16), _keyId: 1 }, ...o });
const short = (id) => id.split("_")[2];
const get = async (p = {}) => readWhatsApp("get_messages", { chat: G, limit: 100, ...p });

// ---------- ids ----------
const shapes = {
  _serialized: (n) => ({ _serialized: K(n), fromMe: false, remote: { _serialized: G }, id: n }),
  $1: (n) => ({ $1: K(n), fromMe: false, remote: { $1: G }, id: n }),
  "parts only": (n) => ({ fromMe: false, remote: { _serialized: G }, id: n, participant: { _serialized: A } })
};
for (const [name, shape] of Object.entries(shapes)) {
  test(`loaded messages keep their text and id when the id comes as: ${name}`, async () => {
    const mem = ["A", "B"].map((n, i) => ({ id: shape(n), from: A, author: A, t: i + 1, type: "chat", body: "hello " + n }));
    wa({ mem, disk: [row("A", 1), row("B", 2)] });
    const r = await get();
    assert.deepEqual(r.messages.map((m) => [m.id, m.text]), [[K("A"), "hello A"], [K("B"), "hello B"]]);
    const s = await readWhatsApp("search_messages", { keyword: "hello" });
    assert.equal(s.count, 2);
    assert.ok(s.results.every((x) => x.id));
    wa({ mem: [{ id: shape("V"), from: A, author: A, t: 1, type: "image", isViewOnce: true }] });
    assert.equal((await mediaInPage("fetch", { message_id: K("V") })).code, "VIEW_ONCE"); // found, and still refused
  });
}
test("search keeps every hit even when a message has no usable id", async () => {
  wa({ mem: [1, 2, 3].map((t) => ({ id: {}, from: A, author: A, t, type: "chat", body: "hello " + t })) });
  assert.equal((await readWhatsApp("search_messages", { keyword: "hello" })).count, 3);
});

// ---------- text not loaded ----------
test("text that is not loaded is said to be missing, not shown as an empty message", async () => {
  wa({ disk: [row("A", 1), row("IMG", 2, { type: "image" }), row("S", 3, { type: "sticker" }), row("T", 4, { body: "stored text" })] });
  const r = await get();
  assert.deepEqual(r.messages.map((m) => [m.text, m.text_loaded]), [["[text not loaded]", false], ["[image]", false], ["[sticker]", undefined], ["stored text", undefined]]);
  assert.equal(r.text_not_loaded, 2);
  assert.match(r.note, /Do not guess/);
  assert.ok(!modules.has("WAWebSchemaMessage"));
});

test("a placeholder is never recorded as what the user actually sent", async () => {
  let saved = {};
  globalThis.chrome = { storage: { local: { get: async (k) => structuredClone(typeof k === "string" ? { [k]: saved[k] } : saved), set: async (o) => { saved = { ...saved, ...structuredClone(o) }; }, remove: async () => {} } } };
  const D = await import("../extension/drafts.js");
  await D.addDraft({ chat: { id: G, name: "g", is_group: true }, text: "draft", source: "t", note: "", contextTime: null });
  const mine = (o) => [{ id: "1", from_me: true, time: new Date(Date.now() + 5000).toISOString(), type: "chat", ...o }];
  const one = async () => structuredClone((await D.listDrafts({ chatId: G }))[0]);
  await D.reconcile(G, mine({ text: "[text not loaded]", text_loaded: false }));
  const a = await one();
  assert.equal(a.status, "replied");
  assert.ok(!a.actual_reply);
  await D.reconcile(G, mine({ text: "real reply" }));
  assert.equal((await one()).actual_reply.text, "real reply");
});

// ---------- optional disk read ----------
const vi = (n) => { const o = []; while (n > 127) { o.push((n % 128) | 128); n = Math.floor(n / 128); } o.push(n); return o; };
const ld = (f, b) => [...vi(f * 8 + 2), ...vi(b.length), ...b];
const s = (f, t) => ld(f, [...new TextEncoder().encode(t)]);
const opaque = (...parts) => new Uint8Array([...ld(1, parts.flat()), ...ld(2, s(1, "QUOTED"))]).buffer;
const disk = [row("A", 1), row("IMG", 3, { type: "image" }), row("IMG0", 4, { type: "image" }), row("VO", 5, { type: "image", isViewOnce: true }), row("EXP", 6, { expiredTimestamp: 100 }),
  row("POLL", 7, { type: "poll_creation" }), row("LONG", 8), row("LOC", 9, { type: "location" }), row("NOENC", 10, { msgRowOpaqueData: undefined }), row("MEM", 11)];
const plain = { A: opaque(s(1, "hello 你好 😊"), [6 * 8, 1], [7 * 8 + 1, 1, 2, 3, 4, 5, 6, 7, 8], [...vi(22 * 8), ...vi(123456)]), IMG: opaque(s(1, "/9j/AAAA"), s(3, "my caption")), IMG0: opaque(s(1, "/9j/AAAA")),
  VO: opaque(s(3, "SECRET")), EXP: opaque(s(1, "SECRET")), POLL: opaque(s(17, "lunch?")), LONG: opaque(s(1, "x".repeat(3000))), LOC: opaque(s(16, "Dummy Place")), NOENC: opaque(s(1, "n/a")), MEM: opaque(s(1, "disk copy")) };
const mem = [{ id: shapes.$1("MEM"), from: A, author: A, t: 11, type: "chat", body: "memory copy" }];
let calls = [];
const good = async (ids) => { calls.push(ids); return ids.map((id) => ({ ...disk.find((m) => m.id === id), msgRowOpaqueData: plain[short(id)] })); };
const setup = (bulkGet, schema) => { calls = []; wa({ mem, disk, bulkGet, schema }); };
const on = (p) => get({ disk_text: true, ...p });

test("the disk read is on by default, an AI cannot change it, and only the switch turns it on", async () => {
  const bg = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
  assert.match(bg, /^const DISK_TEXT = true;/m);
  assert.match(bg, /\{ \.\.\.p, disk_text: DISK_TEXT \}/); // overwrites whatever the caller passed
  for (const v of [undefined, false, "true", 1]) { setup(good); await get({ disk_text: v }); assert.equal(calls.length, 0); assert.ok(!modules.has("WAWebSchemaMessage")); }
});
test("disk read: text, captions, polls and places; photo data is never shown as text", async () => {
  setup(good);
  const r = await on(), t = Object.fromEntries(r.messages.map((m) => [short(m.id), m]));
  assert.equal(t.A.text, "hello 你好 😊");
  assert.equal(t.IMG.text, "[image] my caption");
  assert.equal(t.IMG0.text, "[image]"); assert.equal(t.IMG0.text_loaded, undefined);
  assert.equal(t.POLL.poll.question, "lunch?"); assert.match(t.LOC.text, /Dummy Place/);
  assert.equal(t.LONG.text.length, 2000);
  assert.equal(t.MEM.text, "memory copy");
  assert.equal(calls.length, 1);
});
test("disk read: view-once, expired, unencrypted and already loaded messages are never asked for; nothing leaks", async () => {
  setup(good);
  const r = await on();
  assert.ok(!calls.flat().some((id) => ["VO", "EXP", "NOENC", "MEM"].includes(short(id))));
  assert.ok(!/SECRET|QUOTED/.test(JSON.stringify(r)));
  setup(async (ids) => ids.map((id) => ({ ...disk.find((m) => m.id === id), isViewOnce: true, msgRowOpaqueData: plain.VO })));
  assert.ok(!JSON.stringify(await on()).includes("SECRET"));
  setup(async (ids) => ids.map(() => ({ id: "false_other@g.us_X_1@lid", msgRowOpaqueData: plain.A })));
  assert.ok(!JSON.stringify(await on()).includes("hello"));
});
test("disk read: an error, a hang, bad data or a missing module falls back, and is not tried again", async () => {
  let n = 0;
  setup(async () => { n++; throw new Error("decrypt"); });
  assert.ok((await on()).text_not_loaded > 0); await on(); assert.equal(n, 1);
  n = 0; setup(() => { n++; return new Promise(() => {}); });
  const t0 = Date.now();
  assert.ok((await on()).ok); await on(); assert.equal(n, 1); assert.ok(Date.now() - t0 < 5000);
  setup(async (ids) => ids.map((id) => ({ id, msgRowOpaqueData: new Uint8Array([10, 200, 1, 2]).buffer })));
  assert.ok((await on()).text_not_loaded > 0);
  setup(good, false);
  assert.ok((await on()).text_not_loaded > 0);
});
test("through all of it: no network, no database write, no other table function, no read receipt", async () => {
  setup(good); await on();
  assert.deepEqual([...modules].sort(), ["WAWebCollections", "WAWebSchemaMessage"]);
  assert.deepEqual([net, forbidden], [[], []]);
});
