// parity.test.mjs — the parity batch from pi-trackers#138: extension control, raw CDP escape
// hatch, clipboard, WebAuthn virtual authenticator, Media players, OPFS, Schema.
//
// Source-level for index.ts (it imports the host SDK), vm-load for the real service_worker.js,
// type-stripped import for commands.ts — the same harness style as the other batches.
//
// Run: node --test test-suite/unit/parity.test.mjs

import vm from "node:vm";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripTypeScriptTypes } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const indexPath = path.resolve(__dirname, "../../extensions/chrome-profile-bridge/index.ts");
const workerPath = path.resolve(__dirname, "../../extensions/chrome-profile-bridge/browser-extension/service_worker.js");
const commandsPath = path.resolve(__dirname, "../../extensions/chrome-profile-bridge/commands.ts");
const indexSrc = fs.readFileSync(indexPath, "utf8");
const workerSrc = fs.readFileSync(workerPath, "utf8");

let failures = 0;
let passes = 0;
function ok(cond, msg) {
  if (cond) passes++; else { failures++; console.error("  ✗ " + msg); }
}
async function errorOf(fn) {
  try { await fn(); return null; } catch (e) { return e; }
}

const PARITY = [
  { name: "chrome_extension", kind: "extension.op", params: ["action", "id"] },
  { name: "chrome_cdp", kind: "cdp.call", params: ["method", "params", "timeoutMs"] },
  { name: "chrome_clipboard", kind: "clipboard.op", params: ["action", "text"] },
  { name: "chrome_webauthn", kind: "webauthn.op", params: ["action", "protocol", "transport", "authenticatorId"] },
  { name: "chrome_media", kind: "media.op", params: ["action", "playerId"] },
  { name: "chrome_opfs", kind: "opfs.op", params: ["action", "path", "text", "recursive"] },
  { name: "chrome_schema", kind: "schema.op", params: ["action", "domain"] },
];

function extractCHROME_TOOL_NAMES(src) {
  const m = /const CHROME_TOOL_NAMES\s*=\s*\[([\s\S]*?)\]\s*as const/.exec(src);
  if (!m) return [];
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}
function extractRegisterToolBlocks(src) {
  const blocks = [];
  const re = /pi\.registerTool\(\{/g;
  let m;
  while ((m = re.exec(src))) {
    const open = src.indexOf("{", m.index);
    let depth = 0, i = open, state = "code";
    for (; i < src.length; i++) {
      const c = src[i];
      if (state === "code") {
        if (c === "{") depth++;
        else if (c === "}") { depth--; if (depth === 0) { i++; break; } }
        else if (c === '"') state = "dq";
        else if (c === "'") state = "sq";
        else if (c === "`") state = "tpl";
      } else if (state === "dq") { if (c === "\\") i++; else if (c === '"') state = "code"; }
      else if (state === "sq") { if (c === "\\") i++; else if (c === "'") state = "code"; }
      else if (state === "tpl") { if (c === "\\") i++; else if (c === "`") state = "code"; }
    }
    const block = src.slice(open, i);
    const nameMatch = /name:\s*"([^"]+)"/.exec(block);
    if (nameMatch) blocks.push({ name: nameMatch[1], block });
    re.lastIndex = i;
  }
  return blocks;
}

const toolNames = extractCHROME_TOOL_NAMES(indexSrc);
const blocksByName = new Map(extractRegisterToolBlocks(indexSrc).map((b) => [b.name, b.block]));

// ---- vm harness for the real worker --------------------------------------
function loadWorker({ tabUrl = "https://example.test/", extraTabs = [], clipboard = null, cdpHandler = null } = {}) {
  const tabs = new Map();
  const primary = { id: 7, windowId: 1, url: tabUrl, title: "Test", active: true, groupId: -1 };
  tabs.set(primary.id, primary);
  for (const t of extraTabs) tabs.set(t.id, { groupId: -1, active: false, windowId: 1, ...t });
  const calls = [];
  const noop = () => {};
  const listener = { addListener: noop, removeListener: noop };
  const chrome = {
    runtime: { id: "unittestextension", getManifest: () => ({ name: "Test Companion", version: "0.0.0" }), getURL: (p) => p, onInstalled: listener, onStartup: listener, lastError: null, reload: () => calls.push(["reload"]) },
    alarms: { onAlarm: listener, create: noop, clear: noop, clearAll: noop },
    action: { onClicked: listener, setBadgeText: noop },
    storage: { session: { get: async () => ({}), set: async () => {} }, local: { get: async () => ({}), set: async () => {} } },
    debugger: {
      attach: async () => {}, detach: async () => {}, getTargets: (cb) => cb([]), onDetach: listener, onEvent: listener,
      sendCommand: (debuggee, method, params, cb) => {
        calls.push([method, params || {}]);
        if (cdpHandler) { const out = cdpHandler(method, params || {}, { tabs, clipboard }); cb(out === undefined ? {} : out); return; }
        if (method === "Runtime.evaluate") { cb({ result: { type: "object", value: clipboard ? clipboard(params) : { ok: true } } }); return; }
        cb({});
      },
    },
    scripting: { executeScript: async () => [{ result: undefined }], registerContentScripts: async () => {}, unregisterContentScripts: async () => {} },
    webNavigation: { onCommitted: listener, onCompleted: listener },
    tabs: {
      onUpdated: listener, onRemoved: listener,
      query: async () => [...tabs.values()].map((t) => ({ ...t })),
      get: async (id) => { const t = tabs.get(Number(id)); if (!t) throw new Error("no tab"); return { ...t }; },
      create: async ({ url = "about:blank", windowId = 1, active = false } = {}) => { calls.push(["tabs.create", url]); const tab = { id: 99, windowId, url, title: "", active, groupId: -1 }; tabs.set(99, tab); return { ...tab }; },
      update: async (id, props) => { const t = tabs.get(Number(id)); if (!t) throw new Error("no tab"); Object.assign(t, props); return { ...t }; },
      remove: async (id) => { calls.push(["tabs.remove", id]); tabs.delete(Number(id)); },
      group: async () => 1, ungroup: async () => {},
    },
    windows: { create: async () => ({ id: 1 }), get: async () => ({ tabs: [...tabs.values()] }), remove: async () => {}, update: async () => {} },
  };
  const sandbox = {
    console, JSON, Date, Math, Promise, Array, Object, String, Number, Boolean, Error, TypeError,
    Map, Set, BigInt, Symbol, structuredClone, URL, encodeURIComponent, decodeURIComponent, URLSearchParams,
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    fetch: async () => { throw new Error("no network in unit test"); },
    navigator: { userAgent: "unit-test" }, WebSocket: function () {}, AbortController, chrome,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(workerSrc, sandbox, { filename: "service_worker.js" });
  return { ctxEval: (code) => vm.runInContext(code, sandbox), calls, tabs };
}

async function run() {
  // ===== (1) catalog + schema + wire routing =====
  {
    for (const t of PARITY) {
      ok(toolNames.includes(t.name), `catalog: ${t.name} is in CHROME_TOOL_NAMES`);
      const block = blocksByName.get(t.name);
      ok(Boolean(block), `catalog: ${t.name} has a pi.registerTool block`);
      if (block) {
        for (const p of t.params) ok(new RegExp("\\b" + p + ":\\s*(Type\\.|StringEnum\\()").test(block), `schema: ${t.name} declares ${p}`);
        ok(block.includes(`authorizedBridgeSend("${t.kind}"`), `wire: ${t.name} routes to ${t.kind}`);
      }
      ok(new RegExp(`case "${t.kind}":`).test(workerSrc), `wire: service worker dispatches ${t.kind}`);
    }
    ok(!/"management"/.test(fs.readFileSync(path.resolve(__dirname, "../../extensions/chrome-profile-bridge/browser-extension/manifest.json"), "utf8")), "manifest: no management permission added (no new install warning)");
    ok(/never shell out to Playwright, Puppeteer/i.test(indexSrc), "primer: tells the agent to use the chrome_* tools, not Playwright/Puppeteer");
    ok(/never start Chrome with/.test(indexSrc) && /remote-debugging-port/.test(indexSrc), "primer: forbids --remote-debugging-port");
    ok(/raw CDP method as a last resort/.test(indexSrc), "primer: chrome_cdp is a last resort");
  }

  // ===== (2) protected URLs: navigate refuses up front, tab management still allowed =====
  {
    const w = loadWorker();
    const err = await errorOf(() => w.ctxEval(`dispatch("page.navigate", { url: "chrome://extensions", sessionKey: "session:s1", waitUntilLoad: false })`));
    ok(err && /protected URL/i.test(String(err.message)), "protected: page.navigate to chrome://extensions is refused");
    ok(err && /no tab was opened/i.test(String(err.message)), "protected: the refusal says no tab was opened");
    ok(!w.calls.some((c) => c[0] === "tabs.create"), "protected: no automation tab was created for the refused navigation");

    // navigator to a normal URL still works
    const okNav = await w.ctxEval(`dispatch("page.navigate", { url: "https://ok.test/", sessionKey: "session:s1", waitUntilLoad: false })`);
    ok(okNav && typeof okNav === "object", "protected: an https navigation is not blocked");
  }
  {
    const w = loadWorker({ extraTabs: [{ id: 41, url: "chrome://extensions/", title: "Extensions" }] });
    const closed = await w.ctxEval(`dispatch("tab.close", { targetId: "41", sessionKey: "session:s1" })`);
    ok(closed && closed.closed === 41, "protected: chrome_tab close works on a chrome:// tab");
    ok(w.calls.some((c) => c[0] === "tabs.remove" && c[1] === 41), "protected: tabs.remove was actually called for the chrome:// tab");

    const w2 = loadWorker({ extraTabs: [{ id: 42, url: "chrome://settings/", title: "Settings" }] });
    const err2 = await errorOf(() => w2.ctxEval(`dispatch("page.snapshot", { targetId: "42", sessionKey: "session:s1" })`));
    ok(err2 && /protected URL/i.test(String(err2.message)), "protected: a chrome:// tab is still refused for page automation");
  }

  // ===== (3) chrome_extension: self-reload needs no permission =====
  {
    const w = loadWorker();
    const self = await w.ctxEval(`dispatch("extension.op", { action: "reload" })`);
    ok(self && self.self === true && self.reloading === true && self.reloadAfterResult === true, "extension: reload with no id targets the companion itself");
    const list = await w.ctxEval(`dispatch("extension.op", { action: "list" })`);
    ok(list && Array.isArray(list.extensions) && list.extensions.length === 1 && list.extensions[0].isSelf === true, "extension: list without chrome.management returns the companion itself");
    ok(list.managementApi === false, "extension: list reports managementApi=false when chrome.management is absent");
  }
  {
    // with chrome.management present: list + reload of another extension uses setEnabled twice
    const w = loadWorker();
    const calls = [];
    w.ctxEval(`
      chrome.management = {
        getAll: async () => [
          { id: "unittestextension", name: "Test Companion", version: "0.0.0", enabled: true, installType: "development", type: "extension" },
          { id: "aaaaabbbbbcccccdddddddddddddddd", name: "Fake Ext", version: "1.2.3", enabled: true, installType: "development", type: "extension" },
        ],
        get: async (id) => ({ id, name: "Fake Ext", version: "1.2.3", enabled: true, installType: "development" }),
        setEnabled: async (id, on) => { globalThis.__calls = (globalThis.__calls || []).concat([[id, on]]); },
      };
    `);
    const list = await w.ctxEval(`dispatch("extension.op", { action: "list" })`);
    ok(list.count === 2 && list.managementApi === true, "extension: list returns every installed extension when management is present");
    const rel = await w.ctxEval(`dispatch("extension.op", { action: "reload", id: "aaaaabbbbbcccccdddddddddddddddd" })`);
    ok(rel && rel.reloading === true && rel.self === false, "extension: reload of another unpacked extension reports success");
    const seq = w.ctxEval("globalThis.__calls");
    ok(Array.isArray(seq) && seq.length === 2 && seq[0][1] === false && seq[1][1] === true, "extension: reload disables then re-enables (the reload-from-disk sequence)");
  }

  // ===== (4) chrome_cdp: validation, background block, truncation =====
  {
    const w = loadWorker();
    const err = await errorOf(() => w.ctxEval(`dispatch("cdp.call", { method: "nope", sessionKey: "session:s1" })`));
    ok(err && /Domain\.method/.test(String(err.message)), "cdp: a malformed method name is rejected");
    const err2 = await errorOf(() => w.ctxEval(`dispatch("cdp.call", { method: "Page.bringToFront", sessionKey: "session:s1" })`));
    ok(err2 && /background mode/i.test(String(err2.message)), "cdp: Page.bringToFront is refused in background mode");
    const res = await loadWorker({ cdpHandler: () => ({ ok: true, n: 7 }) }).ctxEval(`dispatch("cdp.call", { method: "Runtime.evaluate", params: { expression: "1" }, sessionKey: "session:s1" })`);
    ok(res && res.method === "Runtime.evaluate" && res.value && res.value.ok === true, "cdp: a raw method result is returned under value");
    const big = await loadWorker({ cdpHandler: () => ({ blob: "x".repeat(300000) }) }).ctxEval(`dispatch("cdp.call", { method: "DOM.getDocument", sessionKey: "session:s1" })`);
    ok(big && big.truncated === true && typeof big.preview === "string" && big.value === undefined, "cdp: a result over 256 KiB is summarised instead of inlined");
  }

  // ===== (5) chrome_schema =====
  {
    const w = loadWorker({ cdpHandler: (method) => method === "Schema.getDomains" ? { domains: [{ name: "Network", version: "1.2" }, { name: "Accessibility", version: "1.0" }] } : {} });
    const list = await w.ctxEval(`dispatch("schema.op", { action: "domains", sessionKey: "session:s1" })`);
    ok(list && list.count === 2 && list.domains[0].name === "Accessibility", "schema: domains are listed sorted");
    const desc = await w.ctxEval(`dispatch("schema.op", { action: "describe", domain: "network", sessionKey: "session:s1" })`);
    ok(desc && desc.supported === true && desc.version === "1.2", "schema: describe resolves a domain case-insensitively");
    const missing = await errorOf(() => w.ctxEval(`dispatch("schema.op", { action: "describe", domain: "Nope", sessionKey: "session:s1" })`));
    ok(missing && /does not expose/.test(String(missing.message)), "schema: an unsupported domain names the failure");
  }

  // ===== (6) chrome_clipboard =====
  {
    const w = loadWorker({ clipboard: () => ({ ok: true, text: "from clipboard" }) });
    const read = await w.ctxEval(`dispatch("clipboard.op", { action: "read", targetId: "7", sessionKey: "session:s1" })`);
    ok(read && read.text === "from clipboard", "clipboard: read returns the text");
    ok(w.calls.some((c) => c[0] === "Browser.grantPermissions"), "clipboard: read grants the clipboard permission for the origin first");
    const write = await w.ctxEval(`dispatch("clipboard.op", { action: "write", text: "hello", targetId: "7", sessionKey: "session:s1" })`);
    ok(write && write.written === true && write.length === 5, "clipboard: write reports the written length");
  }

  // ===== (7) chrome_opfs =====
  {
    const w = loadWorker({ clipboard: () => ({ unsupported: false, path: "logs/app.txt", entries: [{ name: "app.txt", kind: "file", size: 12 }], count: 1 }) });
    const list = await w.ctxEval(`dispatch("opfs.op", { action: "list", path: "logs", targetId: "7", sessionKey: "session:s1" })`);
    ok(list && list.count === 1 && list.entries[0].name === "app.txt", "opfs: list returns the directory entries");
    ok(w.calls.some((c) => c[0] === "Runtime.evaluate" && /getDirectory/.test(String(c[1].expression))), "opfs: runs navigator.storage.getDirectory in the page");
    ok(w.calls.some((c) => c[0] === "Runtime.evaluate" && /navigator\.storage\.getDirectory/.test(String(c[1].expression))), "opfs: uses the Origin Private File System, not a CDP FileSystem call");
  }
  {
    const w = loadWorker({ clipboard: () => ({ unsupported: true, reason: "navigator.storage.getDirectory is unavailable (secure context required)" }) });
    const out = await w.ctxEval(`dispatch("opfs.op", { action: "list", targetId: "7", sessionKey: "session:s1" })`);
    ok(out && out.unsupported === true, "opfs: an insecure origin reports unsupported instead of throwing");
  }

  // ===== (8) chrome_media + chrome_webauthn: event capture =====
  {
    const w = loadWorker({ cdpHandler: (method) => method === "Media.enable" ? {} : {} });
    const en = await w.ctxEval(`dispatch("media.op", { action: "enable", sessionKey: "session:s1" })`);
    ok(en && en.enabled === true, "media: enable arms capture");
    ok(w.calls.some((c) => c[0] === "Media.enable"), "media: calls the CDP Media.enable domain method");
    const off = await w.ctxEval(`dispatch("media.op", { action: "disable", sessionKey: "session:s1" })`);
    ok(off && off.enabled === false, "media: disable reports off");
    ok(/method\.startsWith\("Media\."\)/.test(workerSrc) && /recordMediaEvent/.test(workerSrc), "media: the worker records Media.* events");
  }
  {
    const w = loadWorker({ cdpHandler: (method) => method === "WebAuthn.addVirtualAuthenticator" ? { authenticatorId: "auth-1" } : {} });
    const added = await w.ctxEval(`dispatch("webauthn.op", { action: "addAuthenticator", sessionKey: "session:s1" })`);
    ok(added && added.authenticatorId === "auth-1" && added.protocol === "ctap2" && added.transport === "internal", "webauthn: addAuthenticator returns the new authenticator id with defaults");
    ok(w.calls.some((c) => c[0] === "WebAuthn.addVirtualAuthenticator"), "webauthn: calls WebAuthn.addVirtualAuthenticator");
    const list = await w.ctxEval(`dispatch("webauthn.op", { action: "listCredentials", sessionKey: "session:s1" })`);
    ok(list && list.authenticatorId === "auth-1", "webauthn: listCredentials defaults to the existing authenticator");
    ok(/method\.startsWith\("WebAuthn\."\)/.test(workerSrc) && /recordWebauthnEvent/.test(workerSrc), "webauthn: the worker records WebAuthn.* events");
  }

  // ===== (9) formatters (pure, commands.ts) =====
  {
    const cmdJs = stripTypeScriptTypes(fs.readFileSync(commandsPath, "utf8"), { mode: "strip" });
    const cmd = await import("data:text/javascript;base64," + Buffer.from(cmdJs).toString("base64"));
    ok(/Reloading the companion extension itself/.test(cmd.formatExtensionResult({ action: "reload", self: true, id: "x", note: "n" })), "format: self reload text");
    ok(/Cannot reload x programmatically/.test(cmd.formatExtensionResult({ action: "reload", unsupported: true, id: "x", reason: "no perm", steps: ["a", "b"] })), "format: unsupported reload explains the manual path");
    ok(/Installed extensions \(2\)/.test(cmd.formatExtensionResult({ action: "list", extensions: [{ id: "a", name: "A", version: "1", installType: "development", enabled: true, isSelf: true }, { id: "b", name: "B", version: "2", installType: "normal", enabled: false }] })), "format: list enumerates extensions");
    ok(/summarised/.test(cmd.formatCdpRawResult({ method: "X.y", tabId: 1, truncated: true, chars: 999999, preview: "..." })), "format: truncated cdp result says summarised");
    ok(/Clipboard \(13 chars\)/.test(cmd.formatClipboardResult({ action: "read", text: "from clipboard", length: 13 })), "format: clipboard read shows the text and length");
    ok(/Virtual authenticator added: auth-1/.test(cmd.formatWebauthnResult({ action: "addAuthenticator", authenticatorId: "auth-1", protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true })), "format: webauthn authenticator line");
    ok(/Wrote 5 character/.test(cmd.formatClipboardResult({ action: "write", written: true, length: 5 })), "format: clipboard write confirms");
    ok(/OPFS wrote 3 char/.test(cmd.formatOpfsResult({ written: 3, path: "a/b.txt" })), "format: opfs write line");
    ok(/OPFS unavailable/.test(cmd.formatOpfsResult({ unsupported: true, reason: "nope" })), "format: opfs unsupported line");
    ok(/Media capture armed/.test(cmd.formatMediaResult({ action: "enable", players: 0, note: "n" })), "format: media enable line");
    ok(/CDP domains supported here \(2\)/.test(cmd.formatSchemaResult({ domains: [{ name: "A", version: "1" }, { name: "B", version: "2" }] })), "format: schema list line");
    ok(/is supported by this Chrome build/.test(cmd.formatSchemaResult({ supported: true, domain: "Network", version: "1.2" })), "format: schema describe line");
  }

  console.log(`parity: ${passes} passed, ${failures} failed`);
  if (failures > 0) process.exitCode = 1;
}

await run();
