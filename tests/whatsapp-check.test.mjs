// The daily WhatsApp check (scripts/whatsapp-check.mjs): does it notice each kind of change, and only real ones?
// Offline: fake page snapshots, no Chrome, no network. Run: node --test tests/whatsapp-check.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CALLS, compare, sourceFacts } from "../scripts/whatsapp-check.mjs";

const facts = sourceFacts();
const READER = { list_chats: { ok: true, code: null }, search_messages: { ok: true, code: null }, get_messages: { ok: false, code: "CHAT_NOT_FOUND" } };
// What today's WhatsApp Web looks like to the check
const good = () => ({
  version: "2.3000.0", require: "function",
  modules: Object.fromEntries(facts.modules.map((m) => [m, true])),
  calls: Object.fromEntries(CALLS.map((c) => [c.label, c.paths.map(() => true)])),
  msgKeyProp: "$1", msgKeyParts: ["fromMe", "remote", "id", "participant"],
  widProps: ["server", "user", "_serialized"],
  row: { currentMsg: [1, 14], quotedMsg: [2, 14] },
  msg: Object.fromEntries(Object.entries(facts.fields).map(([k, v]) => [k, [v, 12]]))
});
const failed = (snap, reader = READER, f = facts) => compare(snap, f, reader).filter((r) => !r.ok).map((r) => r.what);

test("the check reads what our code relies on from the code itself", () => {
  for (const m of ["WAWebCollections", "WAWebSchemaMessage", "WAWebDownloadManager", "WAWebCmd"]) assert.ok(facts.modules.includes(m), m);
  assert.deepEqual(facts.serNames.sort(), ["$1", "_serialized"]);
  assert.equal(facts.rowField, 1);
  assert.deepEqual(facts.fields, { body: 1, caption: 3, title: 12, description: 13, loc: 16, pollName: 17, eventName: 33, eventDescription: 35 });
  // Every module listed in CALLS is one our code loads
  for (const c of CALLS) assert.ok(facts.modules.includes(c.module), c.module);
});

test("today's WhatsApp Web passes", () => assert.deepEqual(failed(good()), []));

test("the 2026-07 id rename is caught: a reader that only knows _serialized fails", () => {
  const old = readFileSync(new URL("../extension/reader.js", import.meta.url), "utf8").replace(/ \|\| x\.\$1/g, "").replace(/\.\$1\b/g, "._serialized");
  const oldFacts = sourceFacts((f) => (f === "extension/reader.js" ? old : readFileSync(new URL("../" + f, import.meta.url), "utf8")));
  assert.deepEqual(oldFacts.serNames, ["_serialized"]);
  assert.deepEqual(failed(good(), READER, oldFacts), ["Message id property"]);
});

test("each kind of WhatsApp change is caught, by name", () => {
  const cases = [
    ["window.require", (s) => { s.require = "undefined"; }],
    ["Module WAWebSchemaMessage", (s) => { s.modules.WAWebSchemaMessage = false; }],
    ["Disk read of unloaded text", (s) => { s.calls["Disk read of unloaded text"] = [false]; }],
    ["Chat change events", (s) => { s.calls["Chat change events"] = [false]; }],
    ["Open a chat (draft link)", (s) => { s.calls["Open a chat (draft link)"] = [false, false]; }],
    ["Message id property", (s) => { s.msgKeyProp = "$2"; }],
    ["Message id property", (s) => { s.msgKeyProp = null; }],
    ["Message id parts (fallback)", (s) => { s.msgKeyParts = ["fromMe", "remote", "id"]; }],
    ["Chat id property", (s) => { s.widProps = ["server", "user", "$1"]; }],
    ["Stored message: field of the message", (s) => { s.row.currentMsg = [3, 14]; }],
    ["Stored message: caption", (s) => { s.msg.caption = [4, 12]; }],
    ["Stored message: body", (s) => { s.msg.body = [1, 13]; }], // same number, no longer text
    ["Stored message: pollName", (s) => { delete s.msg.pollName; }]
  ];
  for (const [what, change] of cases) { const s = good(); change(s); assert.deepEqual(failed(s), [what], what); }
});

test("only one of the two ways to open a chat is needed", () => {
  const s = good(); s.calls["Open a chat (draft link)"] = [false, true];
  assert.deepEqual(failed(s), []);
});

test("the real reader failing in the page is caught", () => {
  assert.deepEqual(failed(good(), { ...READER, list_chats: { ok: false, code: "WA_NO_CHATS" } }), ["Reader: list chats"]);
  assert.deepEqual(failed(good(), { ...READER, get_messages: { ok: false, code: "WA_NOT_READY" } }), ["Reader: read a chat"]);
  assert.deepEqual(failed(good(), { ...READER, search_messages: { ok: false, code: "THREW x" } }), ["Reader: search"]);
});

test("the check keeps WhatsApp's live connection off and blocks its log uploads", () => {
  const src = readFileSync(new URL("../scripts/whatsapp-check.mjs", import.meta.url), "utf8");
  assert.match(src, /addScriptToEvaluateOnNewDocument", \{ source: NO_SOCKET \}/);
  assert.match(src, /globalThis\.WebSocket = W/);
  assert.match(src, /exit: 3/); // stops if a live connection opens anyway
  for (const u of ["*/ajax/bz*", "*crashlogs.whatsapp.net*"]) assert.ok(src.includes(JSON.stringify(u)), u);
  assert.ok(!/login|qr|scan|cookie|localStorage\.setItem|setupGlobalsForTests/i.test(src.replace(/^\s*\/\/.*$/gm, "")), "never logs in or fakes an account");
});
