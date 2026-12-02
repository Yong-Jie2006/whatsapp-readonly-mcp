// Daily WhatsApp Web check: has WhatsApp changed something this extension relies on?
// Opens https://web.whatsapp.com LOGGED OUT in a throwaway headless Chrome. No account, no QR scan, no login.
// WhatsApp's live connection (WebSocket) is replaced by a dummy that never connects, and its log uploads are blocked,
// so the page only downloads WhatsApp Web's public files, like any visitor's browser does.
// Then compares what the page has with what our code uses (read from extension/*.js, so the list stays current)
// and runs the real reader.js in the page.
//
// Run: node scripts/whatsapp-check.mjs            (needs Chrome; set CHROME_PATH if it is somewhere else)
// Exit: 0 all good · 1 WhatsApp changed something we use · 2 WhatsApp Web did not load (network, blocked, browser) · 3 a live connection opened (safety stop)
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => readFileSync(join(ROOT, f), "utf8");

// Functions our code calls, beyond loading the modules. [what to check, path from the module, file that uses it]
// any: at least one of the paths must work (the code tries them in turn)
export const CALLS = [
  { label: "Chat list", module: "WAWebCollections", paths: ["Chat.getModelsArray"], used: "reader.js, indexer.js, actions.js" },
  { label: "Find a chat by id", module: "WAWebCollections", paths: ["Chat.get"], used: "actions.js" },
  { label: "Open chat now", module: "WAWebCollections", paths: ["Chat.getActive"], used: "actions.js" },
  { label: "Chat change events", module: "WAWebCollections", paths: ["Chat.on"], used: "indexer.js" },
  { label: "Contact names", module: "WAWebCollections", paths: ["Contact.getModelsArray"], used: "reader.js, indexer.js" },
  { label: "Disk read of unloaded text", module: "WAWebSchemaMessage", paths: ["getMessageTable().bulkGet"], used: "reader.js" },
  { label: "Media download", module: "WAWebDownloadManager", paths: ["downloadManager.downloadAndMaybeDecrypt"], used: "downloader.js" },
  { label: "Open a chat (draft link)", module: "WAWebCmd", paths: ["Cmd.openChatBottom", "Cmd.openChatAt"], any: true, used: "actions.js" }
];

// What our source code relies on, read from the files themselves
export function sourceFacts(src = (f) => read(f)) {
  // Every file that runs inside the WhatsApp page
  const modules = new Set();
  for (const f of ["reader.js", "indexer.js", "downloader.js", "actions.js", "media.js"]) {
    let code = "";
    try { code = src("extension/" + f); } catch (_) { continue; }
    for (const m of code.matchAll(/require\("([A-Za-z0-9_.$]+)"\)/g)) modules.add(m[1]);
  }
  const reader = src("extension/reader.js");
  // Names the reader reads full ids from, e.g. x._serialized || x.$1
  const serNames = [...new Set([...reader.matchAll(/\.(_serialized|\$\d+)\b/g)].map((m) => m[1]))];
  // const FIELDS = { 1: "body", 3: "caption", ... }
  const fieldsSrc = reader.match(/const FIELDS = \{([^}]*)\}/)?.[1] || "";
  const fields = Object.fromEntries([...fieldsSrc.matchAll(/(\d+):\s*"(\w+)"/g)].map((m) => [m[2], Number(m[1])]));
  // The stored message is read from field N of the row: walk(..., (f, b) => { if (f === N) ...
  const rowField = Number(reader.match(/walk\(new Uint8Array\(buf\), \(f, b\) => \{ if \(f === (\d+)\)/)?.[1]);
  return { modules: [...modules].sort(), serNames, fields, rowField };
}

// Runs inside the WhatsApp Web page. Must be self-contained: it is turned into text.
function pageSnapshot(input) {
  const R = window.require;
  const snap = { version: (window.Debug && window.Debug.VERSION) || null, require: typeof R, modules: {}, calls: {} };
  if (typeof R !== "function") return snap;
  const get = (n) => { try { const m = R(n); return m == null ? null : m; } catch (_) { return null; } };
  for (const n of input.modules) snap.modules[n] = !!get(n);
  for (const c of input.calls) {
    snap.calls[c.label] = c.paths.map((p) => {
      try {
        let v = get(c.module);
        for (const part of p.split(".")) { if (v == null) return false; v = part.endsWith("()") ? v[part.slice(0, -2)]() : v[part]; }
        return typeof v === "function";
      } catch (_) { return false; }
    });
  }
  // Message ids: which property WhatsApp's id class stores the full id in (renamed _serialized -> $1 in 2026-07)
  try { snap.msgKeyProp = String(get("WAWebMsgKey")).match(/this\.([$\w]+)=\w+\.join\("_"\)/)?.[1] || null; } catch (_) { snap.msgKeyProp = null; }
  try { const MK = String(get("WAWebMsgKey")); snap.msgKeyParts = ["fromMe", "remote", "id", "participant"].filter((p) => MK.includes("this." + p + "=")); } catch (_) { snap.msgKeyParts = []; }
  // Chat and contact ids: our code reads chat.id._serialized directly
  try { snap.widProps = Object.getOwnPropertyNames(get("WAWebWidFactory").createWid("120363000000000001@g.us")); } catch (_) { snap.widProps = null; }
  // Layout of the stored message our disk read decodes
  try {
    const pb = get("WAWebProtobufsMdStorageMsgRowOpaqueData.pb");
    const spec = (s) => Object.fromEntries(Object.entries((s && s.internalSpec) || {}).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, [v[0], typeof v[1] === "number" ? v[1] : null]]));
    snap.row = spec(pb.MsgRowOpaqueDataSpec);
    snap.msg = spec(pb.MsgOpaqueDataSpec);
  } catch (_) { snap.row = null; snap.msg = null; }
  return snap;
}

// Runs our real reader in the page (read-only; logged out there are no chats)
async function pageReader(src) {
  globalThis.tr = (zh, en) => en;
  const readWhatsApp = (0, eval)("(" + src.slice(src.indexOf("async function readWhatsApp")) + ")");
  const out = {};
  for (const [op, p] of [["list_chats", {}], ["search_messages", { keyword: "hello" }], ["get_messages", { chat: "nobody here" }]]) {
    try { const r = await readWhatsApp(op, p); out[op] = { ok: r.ok, code: r.code || null }; } catch (e) { out[op] = { ok: false, code: "THREW " + String(e && e.message).slice(0, 120) }; }
  }
  return out;
}

const STRING = 12; // WhatsApp's protobuf type code for text, as seen in its own specs

// Pure comparison, unit-tested in tests/whatsapp-check.test.mjs
export function compare(snap, facts, reader) {
  const out = [];
  const add = (ok, what, detail) => out.push({ ok, what, detail });
  add(snap.require === "function", "window.require", snap.require === "function" ? "found" : "missing: WhatsApp changed how its code is loaded; nothing will work");
  for (const m of facts.modules) add(!!snap.modules?.[m], "Module " + m, snap.modules?.[m] ? "found" : "missing or renamed");
  for (const c of CALLS) {
    const got = snap.calls?.[c.label] || [];
    const ok = c.any ? got.some(Boolean) : got.length === c.paths.length && got.every(Boolean);
    add(ok, c.label, (ok ? "found: " : "missing: ") + c.paths.map((p, i) => `${c.module}.${p}${got[i] ? "" : " ✗"}`).join(c.any ? " or " : ", ") + ` (used by ${c.used})`);
  }
  add(!!snap.msgKeyProp && facts.serNames.includes(snap.msgKeyProp), "Message id property",
    snap.msgKeyProp ? `WhatsApp stores message ids in .${snap.msgKeyProp}; reader.js reads ${facts.serNames.map((n) => "." + n).join(" or ")}` : "could not find where WhatsApp's message id class stores the id");
  const parts = ["fromMe", "remote", "id", "participant"].filter((p) => !(snap.msgKeyParts || []).includes(p));
  add(!parts.length, "Message id parts (fallback)", parts.length ? "no longer set: " + parts.join(", ") : "fromMe, remote, id, participant");
  add(!!snap.widProps?.includes("_serialized"), "Chat id property", snap.widProps ? `chat ids have ${snap.widProps.join(", ")}; our code reads ._serialized` : "could not build a chat id");
  // Only when reader.js has the disk read
  if (Object.keys(facts.fields).length) add(snap.row?.currentMsg?.[0] === facts.rowField, "Stored message: field of the message",
    snap.row ? `WhatsApp: currentMsg = field ${snap.row.currentMsg?.[0]}; reader.js reads field ${facts.rowField}` : "layout (WAWebProtobufsMdStorageMsgRowOpaqueData.pb) not found");
  for (const [name, num] of Object.entries(facts.fields)) {
    const w = snap.msg?.[name];
    add(!!w && w[0] === num && w[1] === STRING, `Stored message: ${name}`, w ? `WhatsApp: field ${w[0]}${w[1] === STRING ? " (text)" : ` (type ${w[1]}, not text)`}; reader.js reads field ${num}` : "no longer in WhatsApp's layout");
  }
  if (reader) {
    add(reader.list_chats?.ok === true, "Reader: list chats", JSON.stringify(reader.list_chats));
    add(reader.search_messages?.ok === true, "Reader: search", JSON.stringify(reader.search_messages));
    add(reader.get_messages?.code === "CHAT_NOT_FOUND", "Reader: read a chat", `expected CHAT_NOT_FOUND with no account, got ${JSON.stringify(reader.get_messages)}`);
  }
  return out;
}

// ---------------- browser ----------------
const BLOCK = ["*/ajax/bz*", "*crashlogs.whatsapp.net*", "*/graphql*", "*.cdn.whatsapp.net*", "*mmg.whatsapp.net*"];
const NO_SOCKET = `(() => { const W = class extends EventTarget { constructor(u) { super(); this.url = String(u); this.readyState = 0;
  setTimeout(() => { this.readyState = 3; const e = new Event("error"); this.onerror?.(e); this.dispatchEvent(e); const c = new CloseEvent("close", { code: 1006 }); this.onclose?.(c); this.dispatchEvent(c); }, 0); }
  send() {} close() { this.readyState = 3; } };
  ["CONNECTING", "OPEN", "CLOSING", "CLOSED"].forEach((k, i) => { W[k] = i; W.prototype[k] = i; });
  globalThis.WebSocket = W; })();`;

async function visit(chrome, facts, readerSrc, log) {
  const dir = mkdtempSync(join(tmpdir(), "wa-check-"));
  const p = spawn(chrome, ["--headless=new", ...(process.env.CI ? ["--no-sandbox"] : []), "--no-first-run", "--disable-extensions", "--disable-sync",
    "--remote-debugging-port=0", `--user-data-dir=${dir}`, "about:blank"], { stdio: "ignore" });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const net = { sockets: 0, blocked: 0, requests: 0 };
  let ws;
  try {
    let port;
    for (let i = 0; i < 150 && !port; i++) { await sleep(100); try { port = readFileSync(join(dir, "DevToolsActivePort"), "utf8").split("\n")[0]; } catch (_) {} }
    if (!port) throw Object.assign(new Error("Chrome did not start"), { exit: 2 });
    const page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page");
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    let n = 0; const wait = new Map();
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id) return wait.get(m.id)?.(m);
      if (m.method === "Network.webSocketCreated" || m.method === "Network.webSocketHandshakeResponseReceived") net.sockets++;
      if (m.method === "Network.requestWillBeSent") net.requests++;
      if (m.method === "Network.loadingFailed" && m.params.blockedReason) net.blocked++;
    };
    const cdp = (method, params = {}) => new Promise((r) => { const id = ++n; wait.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
    const run = async (expr) => {
      const r = (await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result;
      if (r?.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r?.result?.value;
    };
    await cdp("Page.enable");
    await cdp("Network.enable");
    await cdp("Network.setBlockedURLs", { urls: BLOCK });
    await cdp("Page.addScriptToEvaluateOnNewDocument", { source: NO_SOCKET });
    const ua = await run("navigator.userAgent");
    await cdp("Network.setUserAgentOverride", { userAgent: ua.replace("HeadlessChrome", "Chrome") });
    await cdp("Page.navigate", { url: "https://web.whatsapp.com/" });
    const input = { modules: facts.modules, calls: CALLS.map(({ label, module, paths }) => ({ label, module, paths })) };
    // Up to a minute for the page to finish setting up. Some parts appear after the modules
    // (the message table throws for the first ~second), so wait until everything is there,
    // and only call something missing if it is still missing at the end.
    let snap;
    const ready = (s) => s?.require === "function" && Object.values(s.modules).every(Boolean) && s.msg
      && CALLS.every((c) => (c.any ? s.calls[c.label]?.some(Boolean) : s.calls[c.label]?.every(Boolean)));
    for (let s = 0; s < 60; s++) {
      await sleep(1000);
      if (net.sockets) throw Object.assign(new Error("A live connection to WhatsApp opened; the dummy WebSocket no longer works. Stopped."), { exit: 3 });
      snap = (await run(`(${pageSnapshot})(${JSON.stringify(input)})`).catch(() => null)) || snap;
      if (ready(snap)) { log(`Ready after ${s + 1} s`); break; }
    }
    if (snap?.require !== "function") {
      const what = await run("(document.title + ' | ' + (document.body ? document.body.innerText : '')).slice(0, 200)").catch(() => "");
      throw Object.assign(new Error("WhatsApp Web did not load its code. Page: " + JSON.stringify(what)), { exit: 2 });
    }
    const reader = await run(`(${pageReader})(${JSON.stringify(readerSrc)})`);
    await sleep(500);
    if (net.sockets) throw Object.assign(new Error("A live connection to WhatsApp opened; the dummy WebSocket no longer works. Stopped."), { exit: 3 });
    log(`Requests: ${net.requests}, blocked uploads: ${net.blocked}, live connections: ${net.sockets}`);
    return { snap, reader };
  } finally {
    try { ws?.close(); } catch (_) {}
    p.kill("SIGKILL");
    await sleep(500);
    try { rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
}

async function main() {
  const chrome = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "C:/Program Files/Google/Chrome/Application/chrome.exe"].find((p) => p && existsSync(p));
  const lines = [];
  const log = (s) => { lines.push(s); console.log(s); };
  // GitHub shows the step summary on the run page; WA_CHECK_REPORT is the file the workflow posts to an issue
  const summary = (title) => { for (const f of [process.env.GITHUB_STEP_SUMMARY, process.env.WA_CHECK_REPORT]) if (f) appendFileSync(f, `## ${title}\n\n${lines.join("\n")}\n`); };
  if (!chrome) { log("Chrome not found. Set CHROME_PATH."); summary("WhatsApp check: could not run"); process.exit(2); }
  const facts = sourceFacts();
  let got, err;
  for (let attempt = 1; attempt <= 2 && !got; attempt++) {
    try { got = await visit(chrome, facts, read("extension/reader.js"), log); }
    catch (e) { err = e; log(`Attempt ${attempt}: ${e.message}`); if (e.exit === 3) break; }
  }
  if (!got) { summary("WhatsApp check: could not run"); process.exit(err?.exit || 2); }
  const res = compare(got.snap, facts, got.reader);
  const bad = res.filter((r) => !r.ok);
  log(`WhatsApp Web ${got.snap.version || "(version unknown)"}, checked ${res.length} things our code relies on.`);
  log("");
  log("| | What | Detail |");
  log("|---|---|---|");
  for (const r of res) log(`| ${r.ok ? "✅" : "❌"} | ${r.what} | ${r.detail.replace(/\|/g, "\\|")} |`);
  log("");
  log(bad.length ? `**${bad.length} changed.** The extension may be broken for users. Check it on a real account, then fix the code.` : "All good.");
  summary(bad.length ? "WhatsApp check: something changed" : "WhatsApp check: all good");
  process.exit(bad.length ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
