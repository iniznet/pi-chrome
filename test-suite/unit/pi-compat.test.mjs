// pi-compat.test.mjs — the extension loads and registers its whole surface against the
// pinned pi 1.10.0 SDK. The other suites read index.ts as source text (it imports the host SDK,
// so they cannot evaluate it); this one evaluates it: jiti transpiles the real entry, the factory
// runs against a fake ExtensionAPI, and the session_start handler is driven with auto-authorize
// on so activation registers the tools.
//
// Guards three promises the package makes but nothing else checks:
//   1. the shipped entry evaluates under the pinned @earendil-works/pi-coding-agent + typebox;
//   2. /chrome and the three lifecycle events are registered through the current ExtensionAPI;
//   3. every tool named in CHROME_TOOL_NAMES is registered with an object schema and execute().
//
// Run: node --test test-suite/unit/pi-compat.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "../..");
const indexPath = path.join(root, "extensions/chrome-profile-bridge/index.ts");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const installedVersion = (name) => {
  try {
    const file = path.join(root, "node_modules", ...name.split("/"), "package.json");
    return JSON.parse(fs.readFileSync(file, "utf8")).version;
  } catch { return undefined; }
};

test("package pins the pi 1.10.0 SDK and typecheck gate", () => {
  assert.equal(pkg.devDependencies?.["@earendil-works/pi-coding-agent"], "1.10.0");
  assert.equal(pkg.devDependencies?.["@earendil-works/pi-ai"], "1.10.0");
  assert.equal(pkg.devDependencies?.typebox, "1.3.27");
  assert.equal(pkg.scripts?.typecheck, "tsc --noEmit");
  assert.equal(pkg.engines?.node, ">=22.19");
  assert.match(pkg.scripts.test, /auth-auto\.test\.mjs/);
  assert.match(pkg.scripts.test, /pi-compat\.test\.mjs/);
  for (const name of ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai", "typebox"]) {
    const want = pkg.devDependencies[name];
    assert.equal(installedVersion(name), want, name + " installed copy matches the pin");
  }
});

test("the real entry evaluates and registers /chrome plus the three lifecycle events", async () => {
  // Hold the port the bridge would bind so start() takes the client branch: the test must not
  // open a second bridge on the machine, and must not depend on port 17318 being free.
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  process.env.PI_CHROME_BRIDGE_PORT = String(blocker.address().port);
  process.env.PI_CHROME_AUTO_AUTHORIZE = "1";
  process.env.PI_CHROME_BRIDGE_HOST = "127.0.0.1";

  const { createJiti } = await import("jiti");
  const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
  const loaded = await jiti.import(indexPath, { default: true });
  const factory = typeof loaded === "function" ? loaded : loaded?.default;
  assert.equal(typeof factory, "function", "index.ts default-exports an extension factory");

  const tools = new Map();
  const commands = [];
  const events = new Map();
  let activeTools = [];
  const sent = [];
  const pi = {
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand(name, options) { commands.push({ name, options }); },
    on(event, handler) { events.set(event, handler); return () => {}; },
    getActiveTools() { return activeTools; },
    setActiveTools(next) { activeTools = next; },
    getAllTools() { return []; },
    getSettings() { return {}; },
    exec() { return Promise.resolve({ code: 0, stdout: "", stderr: "" }); },
    sendMessage(message, options) { sent.push({ message, options }); },
  };
  factory(pi);

  assert.deepEqual(commands.map((c) => c.name), ["chrome"]);
  assert.equal(typeof commands[0].options.handler, "function");
  assert.equal(typeof commands[0].options.getArgumentCompletions, "function");
  assert.deepEqual([...events.keys()].sort(), ["before_agent_start", "session_shutdown", "session_start"]);

  const ctx = {
    cwd: root,
    ui: { setStatus() {}, notify() {}, theme: { fg: (_style, text) => text } },
    sessionManager: { getSessionId: () => "pi-compat-test-session" },
  };
  try {
    await events.get("session_start")({ type: "session_start", reason: "startup" }, ctx);
  } finally {
    events.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, ctx);
    await new Promise((resolve) => blocker.close(resolve));
  }

  const declared = fs.readFileSync(indexPath, "utf8")
    .match(/const CHROME_TOOL_NAMES = \[([\s\S]*?)\] as const;/)[1]
    .match(/"[a-z0-9_]+"/g)
    .map((quoted) => quoted.slice(1, -1));
  assert.equal(declared.length, 112, "CHROME_TOOL_NAMES lists every shipped tool");
  assert.deepEqual([...tools.keys()].sort(), [...declared].sort(), "registered tools equal the activation list");

  for (const [name, tool] of tools) {
    assert.match(name, /^chrome_/, name + " uses the chrome_ prefix");
    assert.ok(typeof tool.description === "string" && tool.description.length > 0, name + " has a description");
    assert.equal(tool.parameters?.type, "object", name + " declares an object parameter schema");
    assert.equal(typeof tool.execute, "function", name + " has execute()");
  }
  assert.deepEqual([...new Set(activeTools)].sort(), [...declared].sort(), "auto-authorize activates the whole surface");
});

test("session_start with auto-authorize off registers nothing and leaves tools inactive", async () => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  process.env.PI_CHROME_BRIDGE_PORT = String(blocker.address().port);
  process.env.PI_CHROME_AUTO_AUTHORIZE = "0";

  const { createJiti } = await import("jiti");
  const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
  const loaded = await jiti.import(indexPath, { default: true });
  const factory = typeof loaded === "function" ? loaded : loaded?.default;

  const tools = new Map();
  const events = new Map();
  let activeTools = ["read"];
  const pi = {
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand() {},
    on(event, handler) { events.set(event, handler); return () => {}; },
    getActiveTools() { return activeTools; },
    setActiveTools(next) { activeTools = next; },
    getAllTools() { return []; },
    getSettings() { return { piChrome: { autoAuthorize: false } }; },
    exec() { return Promise.resolve({ code: 0, stdout: "", stderr: "" }); },
    sendMessage() {},
  };
  factory(pi);
  const ctx = {
    cwd: root,
    ui: { setStatus() {}, notify() {}, theme: { fg: (_style, text) => text } },
    sessionManager: { getSessionId: () => "pi-compat-test-locked" },
  };
  try {
    // Drop the previous test's persisted grant so this one starts locked.
    delete globalThis.__piChromeProfileBridgeAuth__;
    await events.get("session_start")({ type: "session_start", reason: "startup" }, ctx);
  } finally {
    events.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, ctx);
    await new Promise((resolve) => blocker.close(resolve));
  }

  assert.equal(tools.size, 0, "a locked session registers no chrome_* tools");
  assert.deepEqual(activeTools, ["read"], "a locked session leaves the active tool set alone");
});
