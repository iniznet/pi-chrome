const BRIDGE_URL = "http://127.0.0.1:17318";
const CLIENT_NAME = `Pi Chrome Connector ${chrome.runtime.id}`;
const POLL_ERROR_BACKOFF_MS = 2000;
const DEFAULT_GROUP_COLOR = "blue";
const PI_GROUP_RE = /^Pi(\b|\s*-)/i;
const VALID_GROUP_COLORS = new Set(["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"]);
const COMMAND_TIMEOUT_MS = 25_000;
// Safety ceiling for host-provided per-command timeouts (the host budget already reaches 120s
// for fullPage screenshots and 60s+ for waitFor); commands beyond this are clamped, never ignored.
const COMMAND_TIMEOUT_CEILING_MS = 300_000;
// Non-destructive timeout for Runtime.evaluate: slow page.evaluate (awaitPromise) must reject
// WITHOUT detaching the debugger, unlike input-dispatch CDP calls (see cdpRaw).
const CDP_EVALUATE_TIMEOUT_MS = 30_000;
const CDP_COMMAND_TIMEOUT_MS = 5_000;
const SCRIPTING_TIMEOUT_MS = 8_000;
const ATTACH_TIMEOUT_MS = 3_000;
const JOURNAL_STORAGE_KEY = "piChromeExecutedCommands";
const JOURNAL_MAX_ENTRIES = 200;
const JOURNAL_TTL_MS = 10 * 60 * 1000; // 10 minutes
// The journal persists only compact digests (never full results), so a total byte budget plus
// oldest-first eviction keeps it far under storage.session's quota.
const JOURNAL_MAX_BYTES = 256 * 1024; // 256KB
// Small in-memory LRU of recent full results used to replay a deduplicated id's real outcome.
const RECENT_RESULTS_MAX = 40;
const RECENT_RESULTS_MAX_BYTES = 2 * 1024 * 1024;
const RECENT_RESULT_MAX_ENTRY_BYTES = 512 * 1024;
// Sub-frame snapshot merge: bounded concurrency plus a total wall-clock budget; frames beyond
// the budget become 'skipped' placeholders instead of failing the whole snapshot command.
const SUBFRAME_SNAPSHOT_CONCURRENCY = 4;
const SUBFRAME_SNAPSHOT_BUDGET_MS = 10_000;
// Full-page screenshots default to jpeg (far smaller than PNG tiles) and cap pathological pages.
const MAX_FULLPAGE_TILES = 30;
// Bridge-down polling: exponential backoff capped at ~30s, and stop after N consecutive failures
// (re-armed by the keepalive alarm / action.onClicked).
const POLL_BACKOFF_CAP_MS = 30_000;
const POLL_MAX_CONSECUTIVE_FAILURES = 10;
// No session traffic for this long (and no owned automation targets) => the extension is idle;
// polling stops and heartbeats are skipped so the MV3 worker can suspend.
const POLL_IDLE_EXIT_MS = 5 * 60 * 1000;
const HEARTBEAT_IDLE_SKIP_MS = 2 * 60 * 1000;
// When idle, the /next probe aborts after this long so the SW does not sit in the bridge's 25s
// long-poll forever; the keepalive alarm re-arms the probe each cycle.
const POLL_IDLE_PROBE_MS = 5000;
const TAB_REGISTRY_STORAGE_KEY = "piChromeTabRegistry";
const SNAPSHOT_DOM_NODE_BUDGET = 8000;
const SNAPSHOT_DOM_TIME_BUDGET_MS = 250;
const SNAPSHOT_MAX_MERGED_ELEMENTS = 400;
let polling = false;

// =================== pi-chrome automation target ownership ===================
// pi-chrome must never hijack the user's active tab. When a page/navigation action runs without
// an explicit target (targetId/urlIncludes/titleIncludes), we route it to a dedicated automation
// target that pi-chrome created and owns. We prefer a separate Chrome window so the user's
// windows are left untouched; if the windows API is unavailable we fall back to a dedicated tab.
//
// Ownership is SESSION-SCOPED, keyed by the calling Pi session's `sessionKey` (forwarded on the
// wire). One Chrome extension / service worker brokers commands for *all* Pi sessions (see the
// client/server bridge in index.ts), so a single global target would make concurrent sessions
// fight over one window. A per-session map gives each session its own isolated window and lets
// cleanup close exactly that session's target — never another session's, never a user's.
//
// State is mirrored to chrome.storage.session so a service-worker restart (MV3 can suspend the
// worker at any time) re-hydrates ownership instead of orphaning the window it already created.
// storage.session is cleared on browser restart; any window restored by Chrome's session-restore
// is then untracked and simply left alone (we only ever close ids we still recognize as ours).
const automationTargets = new Map(); // sessionKey -> { windowId?: number, tabId: number }
const DEFAULT_SESSION_KEY = "__default__";
const AUTOMATION_STORAGE_KEY = "piChromeAutomationTargets";
let automationHydrated = false;

function sessionKeyOf(params) {
  return params && typeof params.sessionKey === "string" && params.sessionKey
    ? params.sessionKey
    : DEFAULT_SESSION_KEY;
}

// Re-hydrate the in-memory ownership map from storage.session once per worker lifetime. Best
// effort: storage may be unavailable on old Chrome, and a failure just means we may create a
// fresh window (a harmless orphan) rather than reusing one.
async function hydrateAutomationTargets() {
  if (automationHydrated) return;
  automationHydrated = true;
  try {
    const stored = await chrome.storage?.session?.get?.(AUTOMATION_STORAGE_KEY);
    const saved = stored && stored[AUTOMATION_STORAGE_KEY];
    if (saved && typeof saved === "object") {
      for (const [key, value] of Object.entries(saved)) {
        if (value && typeof value.tabId === "number") {
          automationTargets.set(key, {
            windowId: typeof value.windowId === "number" ? value.windowId : undefined,
            tabId: value.tabId,
          });
        }
      }
    }
  } catch {
    // Ignore: treat as "no persisted state".
  }
}

async function persistAutomationTargets() {
  try {
    const obj = {};
    for (const [key, value] of automationTargets) {
      obj[key] = { windowId: typeof value.windowId === "number" ? value.windowId : null, tabId: value.tabId };
    }
    await chrome.storage?.session?.set?.({ [AUTOMATION_STORAGE_KEY]: obj });
  } catch {
    // Ignore: persistence is an optimization, not a correctness requirement.
  }
}

// =================== named tab registry (tab.save / tab.list) ===================
// Subagents and workflows can bind names to tabs ("handles") so a label->tabId binding survives
// worker restarts and each Pi session can enumerate/clean up exactly its own handles. Ownership
// is session-scoped like automation targets: a name may only be re-bound by the session that
// created it, and automation.cleanup drops that session's handles too. Mirrored to
// chrome.storage.session so MV3 worker suspension does not lose the registry.
const tabRegistry = new Map(); // name -> RegistryEntry {name, tabId, windowId?, url?, title?, ownerSessionKey, savedAt}
let registryHydrated = false;

async function hydrateTabRegistry() {
  if (registryHydrated) return;
  registryHydrated = true;
  try {
    const stored = await chrome.storage?.session?.get?.(TAB_REGISTRY_STORAGE_KEY);
    const saved = stored && stored[TAB_REGISTRY_STORAGE_KEY];
    if (saved && typeof saved === "object") {
      for (const [name, entry] of Object.entries(saved)) {
        if (entry && typeof entry.tabId === "number") tabRegistry.set(name, { ...entry, name });
      }
    }
  } catch {
    // Ignore: treat as "no persisted state".
  }
}

async function persistTabRegistry() {
  try {
    const obj = {};
    for (const [name, entry] of tabRegistry) obj[name] = { ...entry };
    await chrome.storage?.session?.set?.({ [TAB_REGISTRY_STORAGE_KEY]: obj });
  } catch {
    // Ignore: persistence is an optimization, not a correctness requirement.
  }
}

// True if `tabId` is a pi-chrome-owned automation tab. Pass `sessionKey` to check a specific
// session; omit it to check ownership across *any* session (used as a safety predicate so we
// never operate on a user-created tab). Never infers ownership from "active".
function isPiChromeOwnedTarget(tabId, sessionKey) {
  if (typeof tabId !== "number") return false;
  if (sessionKey !== undefined) {
    const t = automationTargets.get(sessionKey);
    return !!t && t.tabId === tabId;
  }
  for (const t of automationTargets.values()) if (t.tabId === tabId) return true;
  return false;
}

// QoL blank-automation-tab flag: true when the resolved target is this session's OWNED
// automation tab (came via the implicit automation-target path, never an explicit targetId) and
// its page is blank (about:blank / '' / chrome://newtab). The host appends a hint telling the
// agent to run chrome_tab list instead of being stuck on pi-chrome's empty dedicated tab.
function isBlankAutomationTarget(tab, params, resolution) {
  if (!tab || typeof tab.id !== "number") return false;
  if (!resolution || !resolution.viaAutomationTarget) return false;
  if (!isPiChromeOwnedTarget(tab.id, sessionKeyOf(params))) return false;
  const url = String(tab.url || "");
  return url === "" || url === "about:blank" || url === "chrome://newtab";
}

// Create a fresh automation target for `sessionKey`. If this session already has a tab group,
// create the tab inside that group's window so one Pi session keeps one Chrome tab group (Chrome
// groups cannot span windows). If no group exists yet, prefer an isolated window; fall back to a
// tab. When the tab is created in a pre-existing group window, leave windowId unset so cleanup only
// closes our tab, never that whole window.
async function createAutomationTarget(sessionKey, groupTitle) {
  const existingGroup = groupTitle ? await findGroupRecordByTitle(groupTitle) : null;
  if (existingGroup && typeof existingGroup.windowId === "number") {
    const tab = await chrome.tabs.create({ url: "about:blank", active: false, windowId: existingGroup.windowId });
    automationTargets.set(sessionKey, { windowId: undefined, tabId: typeof tab.id === "number" ? tab.id : undefined });
    await persistAutomationTargets();
    return tab;
  }
  if (chrome.windows && typeof chrome.windows.create === "function") {
    try {
      const win = await chrome.windows.create({ url: "about:blank", focused: false });
      const created = win && Array.isArray(win.tabs) ? win.tabs[0] : undefined;
      if (created && typeof created.id === "number") {
        automationTargets.set(sessionKey, { windowId: typeof win.id === "number" ? win.id : undefined, tabId: created.id });
        await persistAutomationTargets();
        return created;
      }
    } catch {
      // Window creation can fail (policy, headless, etc.); fall back to a dedicated tab below.
    }
  }
  // Tab fallback: the tab lives in a pre-existing (user/shared) window we did NOT create, so we
  // must leave windowId unset — cleanup then closes only our tab, never the user's window.
  const tab = await chrome.tabs.create({ url: "about:blank", active: false });
  automationTargets.set(sessionKey, { windowId: undefined, tabId: typeof tab.id === "number" ? tab.id : undefined });
  await persistAutomationTargets();
  return tab;
}

// Return the session's owned automation target if it still exists, else null. Robust to the user
// (or Chrome) having closed it: a stale entry is forgotten so callers can recreate cleanly.
async function resolveOwnedAutomationTarget(sessionKey) {
  await hydrateAutomationTargets();
  const t = automationTargets.get(sessionKey);
  if (!t || typeof t.tabId !== "number") return null;
  const existing = await chrome.tabs.get(t.tabId).catch(() => null);
  if (existing && typeof existing.id === "number") return existing;
  automationTargets.delete(sessionKey);
  await persistAutomationTargets();
  return null;
}

// Return the session's dedicated automation target, creating it on first use (or after the user
// closed it). Used by page/navigation actions that need a live surface to drive.
async function getOrCreateAutomationTarget(sessionKey, groupTitle) {
  return (await resolveOwnedAutomationTarget(sessionKey)) || createAutomationTarget(sessionKey, groupTitle);
}

// Close only the session's pi-chrome-owned window/tab, and only if it still exists. Never touches
// user tabs/windows or other sessions' targets. Safe to call repeatedly and when nothing exists.
async function cleanupAutomationTarget(sessionKey) {
  await hydrateAutomationTargets();
  const t = automationTargets.get(sessionKey);
  automationTargets.delete(sessionKey);
  await persistAutomationTargets();
  if (!t) return { closedWindowId: null, closedTabId: null };
  const { windowId, tabId } = t;
  // The session's target tab is going away; drop its network-capture state and captured entries.
  if (typeof tabId === "number") {
    networkModeTabs.delete(tabId);
    blockedUrlsPerTab.delete(tabId);
    cdpNetworkEntries.delete(tabId);
  }
  if (typeof windowId === "number" && chrome.windows && typeof chrome.windows.remove === "function") {
    const win = await chrome.windows.get(windowId, { populate: true }).catch(() => null);
    if (win) {
      // Only remove the whole window when it still contains exactly the owned tab. A user may
      // have dragged other tabs into the Pi window since we created it — removing the window
      // then would silently close the user's tabs. Fall back to closing just our tab.
      let tabs = Array.isArray(win.tabs) ? win.tabs : null;
      if (!tabs) tabs = await chrome.tabs.query({ windowId }).catch(() => []);
      const onlyOwnedTab = tabs.length === 1 && tabs[0] && tabs[0].id === tabId;
      if (onlyOwnedTab) {
        await chrome.windows.remove(windowId).catch(() => {});
        return { closedWindowId: windowId, closedTabId: typeof tabId === "number" ? tabId : null };
      }
      if (typeof tabId === "number") {
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (tab) {
          await chrome.tabs.remove(tabId).catch(() => {});
          return { closedWindowId: null, closedTabId: tabId };
        }
      }
      return { closedWindowId: null, closedTabId: null };
    }
  }
  if (typeof tabId === "number") {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab) {
      await chrome.tabs.remove(tabId).catch(() => {});
      return { closedWindowId: null, closedTabId: tabId };
    }
  }
  return { closedWindowId: null, closedTabId: null };
}

function withTimeout(promise, ms, label, onTimeout) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(async () => {
        try { await onTimeout?.(); } catch {}
        reject(new Error(`${label} timed out after ${ms}ms`));
      }, ms);
    }),
  ]);
}

// =================== Chrome input (CDP) layer ===================
// Tracks which tabs we have attached chrome.debugger to.
const attachedTabs = new Map(); // tabId -> { detachAt: number, pointer: {x,y} }
const INPUT_IDLE_DETACH_MS = 15_000;
const CDP_VERSION = "1.3";

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function rng(min, max) { return min + Math.random() * (max - min); }

// =================== JS dialogs (alert/confirm/prompt/beforeunload) ===================
// Pending CDP-reported dialogs per tab (one modal dialog at a time per tab) plus the set of
// tabs with an active chrome_dialog waiter. The onEvent listener records dialogs here and
// auto-dismisses alert() (no accept/dismiss semantics) so a stray alert never wedges the
// action chain; confirm/prompt/beforeunload stay pending for chrome_dialog to decide.
const pendingDialogs = new Map(); // tabId -> { tabId, dialogType, message, url, defaultPrompt, hasBrowserHandler, openedAt }
const dialogWaiters = new Set(); // tabId with an in-flight chrome_dialog wait

// =================== device/UA/touch emulation ===================
// Emulation overrides live on the CDP target and die with the debugger attach, so after
// page.emulate set we extend the attach keepalive (and remember what we set) until cleared.
const emulatedTabs = new Map(); // tabId -> { width, height, deviceScaleFactor, mobile, touch, ua, platform, acceptLanguage }
const EMULATE_ATTACH_KEEPALIVE_MS = 10 * 60 * 1000;

// =================== downloads ===================
const DOWNLOAD_WAIT_DEFAULT_MS = 60_000;
const DOWNLOAD_WAIT_MAX_MS = 180_000;

// =================== CDP Network-domain observability (feat-cdp-network / feat-har) ===================
// The in-page fetch/XHR instrumentation cannot see browser-initiated document/static requests.
// When the agent opts into network capture mode (chrome_network_capture), we keep the debugger
// attach alive (skipping the idle-detach), enable the CDP Network domain, and record
// requestWillBeSent / responseReceived / loadingFinished / loadingFailed / dataReceived events
// into cdpNetworkEntries. Capture is per-tab; the session automation tab makes that effectively
// per-session. Entries survive a detach so HAR export keeps working after the mode is turned off.
const CDP_NETWORK_MAX_ENTRIES_PER_TAB = 2000;
const CDP_NETWORK_MAX_BODY_CHARS = 200_000;
const NETWORK_MODE_KEEPALIVE_MS = 30 * 60 * 1000;
const NETWORK_LIST_MAX_RETURNED = 200;
const NETWORK_HAR_MAX_ENTRIES = 500;
// Stop fetching response bodies past this total so a busy tab cannot push the /result payload
// past the bridge's 8MB result cap (endpoint-limits).
const NETWORK_HAR_BODY_BUDGET_CHARS = 4_000_000;
const NETWORK_TEXT_MIME_RE = /^(text\/|application\/(json|xml|javascript|x-www-form-urlencoded|graphql))/;
const networkModeTabs = new Set(); // tabId with opt-in persistent CDP Network capture
const blockedUrlsPerTab = new Map(); // tabId -> string[] patterns last applied via Network.setBlockedURLs
const cdpNetworkEntries = new Map(); // tabId -> Map<requestId, entry>
const cacheDisabledPerTab = new Map(); // tabId -> boolean (Network.setCacheDisabled; re-applied on re-attach)
const throttlePerTab = new Map(); // tabId -> { offline, latencyMs, downloadThroughput, uploadThroughput }
const THROTTLE_MODE_KEEPALIVE_MS = 10 * 60 * 1000;

// =================== M0 shared plumbing: keepalive mode registry ===================
// Long-lived modes (network capture, emulation, blocked URLs — later throttle/headers/media/
// pseudo/console-capture/input-lock/breakpoints/interception/tracing/heap/recording) each:
//   1. register here so the idle-detach sweep keeps the debugger attach alive while active,
//   2. tear down centrally in onDetach (never leave stale per-tab state behind),
//   3. declare a re-apply hook so a fresh attach (cdp() auto-recover or a later command) can
//      restore the CDP overrides that die with the session — the ensureNetworkCapture pattern.
// Mode intent is persisted to chrome.storage.session so a Chrome-initiated detach (DevTools
// opens, user cancels the attach) or an MV3 worker suspend does not silently drop an active
// mode; the next command on that tab restores + re-applies it (risk #1 / #2).
const INITIATOR_STACK_MAX_FRAMES = 20;
const INITIATOR_PARENT_DEPTH = 3;
const INITIATOR_CHAIN_MAX_DEPTH = 16;
const INITIATOR_CHAIN_MAX_DEPENDENTS = 50;
const NODE_RESOLVE_OBJECT_GROUP = "pi-chrome-node-resolve";
const KEEPALIVE_MODE_STORAGE_KEY = "piChromeKeepaliveModes";
const PAUSED_KEEPALIVE_MS = 24 * 60 * 60 * 1000; // paused pages are re-extended each sweep tick
const MODE_NETWORK = "network";
const MODE_EMULATE = "emulate";
const MODE_BLOCKED_URLS = "blockedUrls";
const MODE_THROTTLE = "throttle";
const MODE_HEADERS = "headers";
const MODE_MEDIA = "media";
const MODE_PSEUDO = "pseudo";
const MODE_CONSOLE_CAPTURE = "consoleCapture";
const MODE_INPUT_LOCK = "inputLock";
const MODE_PAUSED = "paused";
const MODE_TRACING = "tracing";
const MODE_HEAP_RECORDING = "heapRecording";
const MODE_BREAKPOINTS = "breakpoints";
const MODE_INTERCEPT = "intercept";
const MODE_RECORD_SESSION = "sessionRecord";
const MODE_PAUSE_EXCEPTIONS = "pauseExceptions";
const MODE_ANIMATIONS = "animations"; // paused-all animation lock holds the attach
const MODE_CPU_PROFILE = "cpuProfile"; // Profiler recording holds the attach
const MODE_BACKGROUND_SERVICE = "backgroundService"; // BackgroundService observation holds the attach
const MODE_STORAGE_WATCH = "storageWatch"; // Storage track*ForOrigin watching holds the attach
const MODE_EVENT_BREAKPOINTS = "eventBreakpoints"; // DOMDebugger event-listener breakpoints
const MODE_DOM_BREAKPOINTS = "domBreakpoints"; // DOMDebugger DOM breakpoints
const MODE_VIRTUAL_TIME = "virtualTime"; // Emulation virtual-time policy holds the attach

// P1A caps: debugger family + console/exceptions + network deep-dive. Bounded rings everywhere
// mirroring CDP_NETWORK_MAX_ENTRIES_PER_TAB (2000) and the 500-entry console cap (risk #11); the
// per-paused-request intercept timeout is the mandatory safety rail for Fetch interception (#5).
const DEBUG_BREAKPOINTS_KEEPALIVE_MS = 60 * 60 * 1000; // breakpoints / pause-on-exceptions hold the attach
const SCRIPT_INVENTORY_MAX = 2000; // Debugger.scriptParsed inventory cap
const SCRIPT_SOURCE_MAX_CHARS = 2 * 1024 * 1024; // minified script payload cap (risk #4)
const PAUSED_FRAMES_MAX = 50; // cached call-frames cap (mirrors the existing slice(0,50))
const PAUSED_SCOPES_PER_FRAME = 3; // scope-chain previews per frame
const CALLSTACK_SCOPE_PROPERTIES_MAX = 20; // properties previewed per scope
const EXCEPTION_RING_MAX = 500;
const CONSOLE_RING_MAX = 500;
const LOG_RING_MAX = 500;
const WS_FRAMES_MAX = 2000; // mirrors CDP_NETWORK_MAX_ENTRIES_PER_TAB
const WS_PAYLOAD_PREVIEW_MAX = 2048; // WS payload preview cap (risk #10)
const INTERCEPT_MODE_KEEPALIVE_MS = 60 * 60 * 1000;
const INTERCEPT_PAUSED_TIMEOUT_MS = 30_000; // per-paused-request auto-continue (risk #5)
const INTERCEPT_PAUSED_MAX = 200; // bounded paused-request ring
const INTERCEPT_RESOLVED_MAX = 200;

// P1A per-tab state (all in-memory; long-lived intent rides the keepalive registry).
const breakpointsPerTab = new Map(); // tabId -> BreakpointRecord[] { breakpointId, url?, scriptId?, lineNumber, condition?, locations? }
const scriptInventoryPerTab = new Map(); // tabId -> Map<scriptId, { scriptId, url, startLine, startColumn, endLine, endColumn, isModule, sourceMapURL }>
const pauseOnExceptionsPerTab = new Map(); // tabId -> "none" | "uncaught" | "all"
const runtimeExceptionsPerTab = new Map(); // tabId -> ring of Runtime.exceptionThrown summaries
const consoleCaptureTabs = new Set(); // tabId with console.capture mode on
const consoleEntriesPerTab = new Map(); // tabId -> ring of Runtime.consoleAPICalled summaries
const logEntriesPerTab = new Map(); // tabId -> ring of Log.entryAdded summaries
const headersPerTab = new Map(); // tabId -> { name: value } extra HTTP headers
const wsFramesPerTab = new Map(); // tabId -> ring of Network.webSocket* summaries
const interceptPerTab = new Map(); // tabId -> { patterns, paused: Map<requestId, record>, resolved: ring }

// P1B caps: CSS/A11y + input/events + storage/system/visual/perf. Bounded rings everywhere
// (risk #11); the XHR-breakpoint capture is a temp breakpoint + auto-resume + remove-in-finally
// pattern (risk #5); CPU profiles return a top-self-time summary first and only inline the full
// profile JSON when it fits under the bridge caps (risk #4).
const CSS_MATCHED_RULES_MAX = 200; // matched cascade rules per node
const CSS_MEDIA_QUERIES_MAX = 500; // media queries (text list)
const AX_TREE_MAX_NODES = 4000; // getFullAXTree payload cap before pruning
const AX_TREE_DEPTH_MAX = 8; // default prune depth for huge trees
const AX_SUMMARY_ROLES_MAX = 30; // role histogram cap
const MUTATION_WAIT_MAX_MS = 30_000; // per-wait budget (mirrors input-timeout rails)
const MUTATION_WAIT_MAX_RECORDS = 100; // records collected per wait
const XHR_BREAK_MAX_WAIT_MS = 30_000; // temp XHR-breakpoint capture window
const CACHE_STORAGE_ENTRIES_MAX = 200; // requestEntries page cap
const CACHE_STORAGE_BODY_PREVIEW_MAX = 2048; // cache response body preview cap (risk #10)
const SERVICE_WORKER_RING_MAX = 500; // registrations / versions / errors rings
const ANIMATION_RING_MAX = 500; // Animation.* event ring
const ANIMATION_KEEPALIVE_MS = 60 * 60 * 1000; // paused-all holds the attach
const CPU_PROFILE_KEEPALIVE_MS = 30 * 60 * 1000; // while recording, hold the attach
const CPU_PROFILE_INLINE_MAX_CHARS = 2_000_000; // full profile inlined only under ~2MB
const CPU_PROFILE_SUMMARY_MAX_FRAMES = 25; // top-self-time table rows
const COVERAGE_MAX_FILES = 500; // per-file coverage table cap
const TARGET_EVAL_ATTACH_TIMEOUT_MS = 5_000; // worker-target attach window
const PRINT_TO_PDF_TIMEOUT_MS = 60_000; // Page.printToPDF is slow on tall pages

// P1B per-tab state (in-memory; long-lived intent rides the keepalive registry).
const forcedPseudoPerTab = new Map(); // tabId -> { uid?, selector?, forcedPseudoClasses: string[] } (MODE_PSEUDO)
const inputLockTabs = new Set(); // tabId with Input.setIgnoreInputEvents { ignore: true } (MODE_INPUT_LOCK)
const serviceWorkerPerTab = new Map(); // tabId -> { registrations: ring, versions: ring, errors: ring }
const animationPerTab = new Map(); // tabId -> { events: ring, pausedIds: Set<string> }
const cpuProfilePerTab = new Map(); // tabId -> { recording: boolean }
const attachedTargets = new Map(); // targetId -> { tabId?: number } (chrome_target_evaluate; cleanup in onDetach)
const xhrBreakWaiters = new Map(); // tabId -> { resolve, reject, timer, url } (chrome_capture_fetch_stack)

// =================== P2: audits, trace/heap, replay, breakpoints, virtual time ===================
// P2 caps. The bridge /result cap (8MB) is the binding constraint for file-export-heavy tools
// (trace / heap / mhtml / DOM snapshot / session replay): the SW accumulates artifacts under a
// bounded byte budget (never one giant concat — chunked incremental writes), inlines only what
// fits, and returns summaryOnly/tooLarge markers otherwise (constraint #4 / risk #4).
const DOM_SNAPSHOT_MAX_INLINE_BYTES = 6 * 1024 * 1024; // captureSnapshot JSON inline budget
const CSS_AUDIT_MAX_ELEMENTS = 500; // css.audit element scan cap
const CSS_AUDIT_MAX_COMPARISONS = 5000; // overlap-pair budget (O(n^2) guard)
const CSS_AUDIT_MAX_CONTRAST = 100; // contrast checks per audit
const A11Y_AUDIT_MAX_VIOLATIONS = 200; // listed a11y violations cap
const A11Y_AUDIT_MAX_CONTRAST = 100; // a11y contrast checks per audit
const TRACE_MAX_BUFFER_BYTES = 6 * 1024 * 1024; // Tracing.dataCollected accumulated JSON budget
const TRACE_MAX_EVENTS = 400_000; // trace event count cap
const TRACE_SUMMARY_TOP = 15; // hot-path summary rows
const TRACE_CATEGORIES_MAX = 500; // Tracing.getCategories cap
const TRACE_KEEPALIVE_MS = 30 * 60 * 1000;
const TRACE_COMPLETE_WAIT_MS = 20_000; // Tracing.end -> tracingComplete window
const HEAP_SNAPSHOT_MAX_BYTES = 6 * 1024 * 1024; // inline-able .heapsnapshot JSON budget
const HEAP_SNAPSHOT_SUMMARY_TOP = 15; // top self-size node rows
const HEAP_SAMPLING_KEEPALIVE_MS = 30 * 60 * 1000;
const HEAP_SAMPLING_INLINE_MAX_CHARS = 2_000_000; // sampling profile inline budget
const HEAP_SAMPLING_SUMMARY_TOP = 15; // top self-size allocation rows
const SESSION_RECORD_KEEPALIVE_MS = 60 * 60 * 1000;
const SESSION_RECORD_MAX_DURATION_MS = 60_000; // bounded recording window (risk #11)
const SESSION_RECORD_DEFAULT_DURATION_MS = 10_000;
const SESSION_RECORD_MAX_EVENTS = 4000; // timeline event cap
const SESSION_RECORD_MAX_MUTATIONS = 1000; // injected mutation-record cap
const SESSION_RECORD_MAX_SCREENSHOTS = 30;
const SESSION_RECORD_SCREENSHOT_BUDGET_BYTES = 4 * 1024 * 1024; // total screenshot budget
const SESSION_RECORD_SCREENSHOT_INTERVAL_MS = 1000;
const SESSION_RECORD_EXPORT_WAIT_MS = 30_000; // final screenshot drain window
const BACKGROUND_SERVICE_RING_MAX = 500; // BackgroundService event ring
const BACKGROUND_SERVICE_KEEPALIVE_MS = 60 * 60 * 1000;
const STORAGE_WATCH_RING_MAX = 500; // Storage.*Updated event ring
const STORAGE_WATCH_KEEPALIVE_MS = 60 * 60 * 1000;
const EVENT_BREAK_KEEPALIVE_MS = 60 * 60 * 1000;
const EVENT_BREAK_MAX_WAIT_MS = 30_000; // capture-variant window (risk #5)
const EVENT_BREAK_PAUSES_MAX = 200; // persistent-mode pause ring
const DOM_BREAK_PAUSES_MAX = 200;
const VIRTUAL_TIME_KEEPALIVE_MS = 30 * 60 * 1000;
const VIRTUAL_TIME_BUDGET_WAIT_MS = 30_000; // budgetExpired wait window
const VIRTUAL_TIME_MAX_BUDGET_MS = 5 * 60_000; // max advance budget (deterministic replay cap)
const DEVICE_MATRIX_MAX_PROFILES = 6;
const MHTML_MAX_BASE64_CHARS = 6 * 1024 * 1024; // leave headroom under the 8MB result cap
const NETWORK_CERT_TABLE_NAMES_MAX = 50;

// Bounded ring-buffer push shared by every recorder (console/exceptions/log/WS/animation/
// background-service/storage-watch/pause events). Caps mirror CDP_NETWORK_MAX_ENTRIES_PER_TAB
// and the 500-entry console cap (risk #11).
function ringPush(ring, item, cap) {
  ring.push(item);
  if (ring.length > cap) ring.splice(0, ring.length - cap);
}

// P2 per-tab state (in-memory; long-lived intent rides the keepalive registry).
const domSnapshotPerTab = new Map(); // tabId -> transient captureSnapshot buffer (one-shot)
const tracingPerTab = new Map(); // tabId -> { recording, categories, events[], bytes, eventCount, startedAt, truncated, lost } (MODE_TRACING)
const tracingCompleteWaiters = new Map(); // tabId -> { resolve, timer } (tracing.stop waits for tracingComplete)
const heapSnapshotPerTab = new Map(); // tabId -> transient addHeapSnapshotChunk buffer (one-shot)
const heapSamplingPerTab = new Map(); // tabId -> { sampling: boolean } (MODE_HEAP_RECORDING)
const sessionRecordPerTab = new Map(); // tabId -> { recording, startedAt, durationMs, screenshotIntervalMs, events[], mutations[], screenshots[], screenshotBytes, truncated, injected, lost } (MODE_RECORD_SESSION)
const backgroundServicePerTab = new Map(); // tabId -> { observing: Set<service>, events: ring, recording: Set<service> } (MODE_BACKGROUND_SERVICE)
const storageWatchPerTab = new Map(); // tabId -> { tracking: Set<"indexedDB"|"cacheStorage">, events: ring, before: { databases: [string], caches: [string] } } (MODE_STORAGE_WATCH)
const eventBreakPerTab = new Map(); // tabId -> { breakpoints: Set<eventName>, pauses: ring } (MODE_EVENT_BREAKPOINTS)
const eventBreakWaiters = new Map(); // tabId -> { resolve, reject, timer, eventNames } (debug.eventBreak capture)
const domBreakPerTab = new Map(); // tabId -> { types: Set<type>, node: { uid?, selector? }, pauses: ring } (MODE_DOM_BREAKPOINTS)
const domBreakWaiters = new Map(); // tabId -> { resolve, reject, timer, type } (debug.domBreak capture)
const virtualTimePerTab = new Map(); // tabId -> { policy, budgetMs, budgetExpired, virtualTimeTicksBase } (MODE_VIRTUAL_TIME)
const virtualTimeWaiters = new Map(); // tabId -> { resolve, timer } (page.virtualTime waits for budgetExpired)
const deviceMatrixPerTab = new Map(); // tabId -> transient per-profile sweep state (one-shot)
const recordingScreenshotTimers = new Map(); // tabId -> interval id (session recording screenshot loop)

// CDP event timestamps arrive in SECONDS since epoch; normalize to ms so console/exception/log
// rings sort cleanly and render human-readable timestamps.
function normalizeCdpTimestamp(ts) {
  return typeof ts === "number" ? Math.round(ts * 1000) : Date.now();
}

// Per-tab paused-page state (Debugger.paused / Debugger.resumed). While paused the main thread
// is frozen: evaluate/snapshot/input would hang forever, so ensurePageUsable auto-resumes first
// and the idle-detach sweep exempts paused tabs (a detach force-resumes and silently loses the
// pause). See TOOL_CONTRACTS.md §3.5.
const pausedTabs = new Map(); // tabId -> { reason, callFrames, timestamp }
const pauseResumeEvents = []; // bounded diagnostics ring, like attachDebugLog
function recordPauseResumeEvent(entry) {
  pauseResumeEvents.push({ ...entry, t: Date.now() });
  if (pauseResumeEvents.length > 20) pauseResumeEvents.shift();
}

const keepaliveModes = {
  [MODE_NETWORK]: {
    keepaliveMs: NETWORK_MODE_KEEPALIVE_MS,
    persist: true,
    snapshot: (tabId) => {
      if (!networkModeTabs.has(tabId)) return null;
      const snap = { enabled: true, blockedUrls: blockedUrlsPerTab.get(tabId) || [] };
      // Network.setCacheDisabled dies with the attach — carry the value so re-attach restores it.
      if (cacheDisabledPerTab.has(tabId)) snap.cacheDisabled = cacheDisabledPerTab.get(tabId);
      return snap;
    },
    restore: (tabId, snap) => {
      if (snap && snap.enabled) {
        networkModeTabs.add(tabId);
        if (Array.isArray(snap.blockedUrls)) blockedUrlsPerTab.set(tabId, snap.blockedUrls);
        if (typeof snap.cacheDisabled === "boolean") cacheDisabledPerTab.set(tabId, snap.cacheDisabled);
      }
    },
    reapply: async (tabId, snap) => {
      if (snap && snap.enabled) await ensureNetworkCapture(tabId);
    },
    onDetach: (tabId) => {
      networkModeTabs.delete(tabId);
      blockedUrlsPerTab.delete(tabId);
      cacheDisabledPerTab.delete(tabId);
    },
  },
  [MODE_EMULATE]: {
    keepaliveMs: EMULATE_ATTACH_KEEPALIVE_MS,
    persist: true,
    // The single per-tab emulation record carries device metrics/UA/touch PLUS the media-feature
    // block (chrome_emulate_media) and env overrides (locale/timezone/geolocation/idle), so a
    // fresh attach re-applies the whole emulation surface with one snapshot (TOOL_CONTRACTS §5.5/§5.6).
    snapshot: (tabId) => (emulatedTabs.has(tabId) ? { ...emulatedTabs.get(tabId) } : null),
    restore: (tabId, snap) => { if (snap) emulatedTabs.set(tabId, snap); },
    reapply: async (tabId, snap) => { if (snap) await applyEmulationOverrides(tabId, snap); },
    onDetach: (tabId) => emulatedTabs.delete(tabId),
  },
  [MODE_MEDIA]: {
    keepaliveMs: EMULATE_ATTACH_KEEPALIVE_MS,
    persist: true,
    // Media features live inside the shared emulatedTabs record (media + cpuThrottleRate keys) so
    // clear/reset never leaves a half-applied emulation surface. Snapshot/restore mirror that slice.
    snapshot: (tabId) => {
      const record = emulatedTabs.get(tabId);
      if (!record || (!record.media && record.cpuThrottleRate === undefined)) return null;
      return { media: record.media ? { ...record.media } : undefined, cpuThrottleRate: record.cpuThrottleRate };
    },
    restore: (tabId, snap) => {
      if (!snap) return;
      const record = emulatedTabs.get(tabId) || {};
      if (snap.media && typeof snap.media === "object") record.media = snap.media;
      if (snap.cpuThrottleRate !== undefined) record.cpuThrottleRate = snap.cpuThrottleRate;
      emulatedTabs.set(tabId, record);
    },
    reapply: async (tabId, snap) => {
      if (snap) await applyMediaOverrides(tabId, snap.media || {}, snap.cpuThrottleRate).catch(() => undefined);
    },
    onDetach: (tabId) => {
      // The shared record is dropped by MODE_EMULATE.onDetach; here only clear the media slice so
      // cleanupModesForTab runs both hooks without ordering surprises.
      const record = emulatedTabs.get(tabId);
      if (record) {
        delete record.media;
        delete record.cpuThrottleRate;
      }
    },
  },
  [MODE_THROTTLE]: {
    keepaliveMs: THROTTLE_MODE_KEEPALIVE_MS,
    persist: true,
    snapshot: (tabId) => (throttlePerTab.has(tabId) ? { ...throttlePerTab.get(tabId) } : null),
    restore: (tabId, snap) => { if (snap) throttlePerTab.set(tabId, snap); },
    reapply: async (tabId, snap) => {
      // Network.emulateNetworkConditions dies with the attach; restore the throttling profile and
      // (best-effort) re-enable the Network domain first — it may not be on if capture is off.
      if (!snap) return;
      try { await enableNetworkDomain(tabId); } catch {}
      await cdp(tabId, "Network.emulateNetworkConditions", networkConditionsFor(snap)).catch(() => undefined);
    },
    onDetach: (tabId) => throttlePerTab.delete(tabId),
  },
  [MODE_BLOCKED_URLS]: {
    keepaliveMs: NETWORK_MODE_KEEPALIVE_MS,
    persist: false,
    snapshot: (tabId) => (blockedUrlsPerTab.has(tabId) ? { urls: blockedUrlsPerTab.get(tabId) || [] } : null),
    restore: (tabId, snap) => { if (snap && Array.isArray(snap.urls)) blockedUrlsPerTab.set(tabId, snap.urls); },
    reapply: async (tabId, snap) => {
      if (snap && Array.isArray(snap.urls) && snap.urls.length) {
        await cdp(tabId, "Network.setBlockedURLs", { urls: snap.urls }).catch(() => undefined);
      }
    },
    onDetach: (tabId) => blockedUrlsPerTab.delete(tabId),
  },
  [MODE_PAUSED]: {
    // A paused page must never idle-detach (detaching force-resumes it, losing the pause).
    keepaliveMs: PAUSED_KEEPALIVE_MS,
    persist: false,
    snapshot: () => null,
    restore: () => {},
    reapply: null,
    onDetach: (tabId) => { pausedTabs.delete(tabId); },
  },
  [MODE_BREAKPOINTS]: {
    // JS breakpoints die with the attach (Debugger domain state) — re-apply on re-attach from
    // the persisted records; the onDetach hook just drops the per-tab records.
    keepaliveMs: DEBUG_BREAKPOINTS_KEEPALIVE_MS,
    persist: true,
    snapshot: (tabId) => {
      const records = breakpointsPerTab.get(tabId);
      return records && records.length ? { breakpoints: records.map((b) => ({ ...b })) } : null;
    },
    restore: (tabId, snap) => {
      if (snap && Array.isArray(snap.breakpoints) && snap.breakpoints.length) {
        breakpointsPerTab.set(tabId, snap.breakpoints.map((b) => ({ ...b })));
      }
    },
    reapply: async (tabId, snap) => {
      if (!snap || !Array.isArray(snap.breakpoints) || !snap.breakpoints.length) return;
      await enableCdpDomain(tabId, "Debugger").catch(() => undefined);
      const reapplied = [];
      for (const b of snap.breakpoints) {
        try {
          const res = await cdp(tabId, "Debugger.setBreakpointByUrl", {
            ...(b.url ? { url: b.url } : {}),
            ...(b.scriptId ? { scriptId: b.scriptId } : {}),
            lineNumber: b.lineNumber,
            ...(b.condition ? { condition: b.condition } : {}),
          });
          reapplied.push({ ...b, breakpointId: res?.breakpointId || b.breakpointId });
        } catch {
          // A stale breakpoint (script no longer on the page) is re-applied on the next attach.
          reapplied.push({ ...b });
        }
      }
      breakpointsPerTab.set(tabId, reapplied);
    },
    onDetach: (tabId) => breakpointsPerTab.delete(tabId),
  },
  [MODE_PAUSE_EXCEPTIONS]: {
    // Debugger.setPauseOnExceptions state dies with the attach; persist so a re-attach restores
    // the chosen "uncaught"/"all" behavior instead of silently reverting to the default.
    keepaliveMs: DEBUG_BREAKPOINTS_KEEPALIVE_MS,
    persist: true,
    snapshot: (tabId) => (pauseOnExceptionsPerTab.has(tabId) ? { state: pauseOnExceptionsPerTab.get(tabId) } : null),
    restore: (tabId, snap) => { if (snap && snap.state) pauseOnExceptionsPerTab.set(tabId, snap.state); },
    reapply: async (tabId, snap) => {
      if (!snap || !snap.state) return;
      await enableCdpDomain(tabId, "Debugger").catch(() => undefined);
      await cdp(tabId, "Debugger.setPauseOnExceptions", { state: snap.state }).catch(() => undefined);
    },
    onDetach: (tabId) => pauseOnExceptionsPerTab.delete(tabId),
  },
  [MODE_CONSOLE_CAPTURE]: {
    // console.capture is a persistent mode (network.mode-style keepalive + persist + re-apply).
    // Only the intent is persisted — the rings themselves are in-memory and best-effort across
    // an MV3 suspend (surfaced as "recording lost" rather than silently dropped).
    keepaliveMs: NETWORK_MODE_KEEPALIVE_MS,
    persist: true,
    snapshot: (tabId) => (consoleCaptureTabs.has(tabId) ? { enabled: true } : null),
    restore: (tabId, snap) => { if (snap && snap.enabled) consoleCaptureTabs.add(tabId); },
    reapply: async (tabId) => {
      if (!consoleCaptureTabs.has(tabId)) return;
      await enableCdpDomain(tabId, "Runtime").catch(() => undefined);
      await enableCdpDomain(tabId, "Log").catch(() => undefined);
    },
    onDetach: (tabId) => consoleCaptureTabs.delete(tabId),
  },
  [MODE_HEADERS]: {
    // Network.setExtraHTTPHeaders dies with the attach — persist + re-apply like blockedUrls.
    keepaliveMs: NETWORK_MODE_KEEPALIVE_MS,
    persist: true,
    snapshot: (tabId) => {
      const h = headersPerTab.get(tabId);
      return h && Object.keys(h).length ? { headers: { ...h } } : null;
    },
    restore: (tabId, snap) => {
      if (snap && snap.headers && typeof snap.headers === "object" && Object.keys(snap.headers).length) {
        headersPerTab.set(tabId, { ...snap.headers });
      }
    },
    reapply: async (tabId, snap) => {
      if (!snap || !snap.headers || !Object.keys(snap.headers).length) return;
      await enableNetworkDomain(tabId).catch(() => undefined);
      await cdp(tabId, "Network.setExtraHTTPHeaders", { headers: snap.headers }).catch(() => undefined);
    },
    onDetach: (tabId) => headersPerTab.delete(tabId),
  },
  [MODE_INTERCEPT]: {
    // Fetch interception: paused requests auto-continue after INTERCEPT_PAUSED_TIMEOUT_MS so an
    // unresolved pause can never wedge the page's network stack (risk #5). Fetch.enable dies
    // with the attach — persist the patterns and re-apply on re-attach.
    keepaliveMs: INTERCEPT_MODE_KEEPALIVE_MS,
    persist: true,
    snapshot: (tabId) => {
      const st = interceptPerTab.get(tabId);
      return st ? { patterns: st.patterns.slice() } : null;
    },
    restore: (tabId, snap) => {
      if (snap && Array.isArray(snap.patterns)) {
        interceptPerTab.set(tabId, { patterns: snap.patterns.slice(), paused: new Map(), resolved: [] });
      }
    },
    reapply: async (tabId, snap) => {
      const st = interceptPerTab.get(tabId);
      if (!st) return;
      // Fetch.enable IS the domain enable (a bare enableCdpDomain("Fetch") would pause ALL
      // requests with an empty pattern set — never do that).
      await cdp(tabId, "Fetch.enable", { patterns: st.patterns.map((urlPattern) => ({ urlPattern })) }).catch(() => undefined);
    },
    onDetach: (tabId) => {
      const st = interceptPerTab.get(tabId);
      if (st) {
        for (const p of st.paused.values()) clearTimeout(p.timer);
        st.paused.clear();
        void cdp(tabId, "Fetch.disable", {}).catch(() => undefined);
      }
      interceptPerTab.delete(tabId);
    },
  },
  [MODE_PSEUDO]: {
    // CSS.forcePseudoState dies with the attach — persist the per-node force set and re-apply
    // it on a fresh attach so a forced :hover/:focus survives a re-attach (risk #2).
    keepaliveMs: DEBUG_BREAKPOINTS_KEEPALIVE_MS,
    persist: true,
    snapshot: (tabId) => {
      const rec = forcedPseudoPerTab.get(tabId);
      return rec ? { ...rec, forcedPseudoClasses: rec.forcedPseudoClasses.slice() } : null;
    },
    restore: (tabId, snap) => {
      if (snap && Array.isArray(snap.forcedPseudoClasses)) forcedPseudoPerTab.set(tabId, { ...snap });
    },
    reapply: async (tabId, snap) => {
      if (!snap || !Array.isArray(snap.forcedPseudoClasses) || !snap.forcedPseudoClasses.length) return;
      await enableCdpDomain(tabId, "CSS").catch(() => undefined);
      try {
        const resolved = await resolveCdpNode(tabId, snap);
        await cdp(tabId, "CSS.forcePseudoState", { nodeId: resolved.nodeId, forcedPseudoClasses: snap.forcedPseudoClasses }).catch(() => undefined);
        await cdp(tabId, "Runtime.releaseObject", { objectId: resolved.objectId }).catch(() => undefined);
      } catch {
        // The element may have detached since the attach dropped — the next force command or
        // fresh snapshot re-establishes it; never let a re-apply failure wedge the mode.
      }
    },
    onDetach: (tabId) => forcedPseudoPerTab.delete(tabId),
  },
  [MODE_INPUT_LOCK]: {
    // Input.setIgnoreInputEvents blocks humans from racing automation — auto-clear on detach
    // (CDP resets it anyway, but the mode must not outlive the attach it depends on). The mode
    // also holds the attach while locked so an idle-detach cannot silently unlock mid-run.
    keepaliveMs: DEBUG_BREAKPOINTS_KEEPALIVE_MS,
    persist: false,
    snapshot: (tabId) => (inputLockTabs.has(tabId) ? { ignoring: true } : null),
    restore: (tabId, snap) => { if (snap && snap.ignoring) inputLockTabs.add(tabId); },
    reapply: async (tabId) => {
      if (!inputLockTabs.has(tabId)) return;
      await cdp(tabId, "Input.setIgnoreInputEvents", { ignore: true }).catch(() => undefined);
    },
    onDetach: (tabId) => inputLockTabs.delete(tabId),
  },
  [MODE_ANIMATIONS]: {
    // While chrome_animations paused-all is active the attach is held so a re-attach does not
    // silently resume the page's animations. Animation domain state dies with the attach; the
    // onDetach hook just drops the per-tab state (persist:false — a paused-all lock is a live
    // session concern, not a durable intent).
    keepaliveMs: ANIMATION_KEEPALIVE_MS,
    persist: false,
    snapshot: (tabId) => {
      const st = animationPerTab.get(tabId);
      return st && st.pausedIds.size ? { pausedIds: Array.from(st.pausedIds) } : null;
    },
    restore: (tabId, snap) => {
      if (snap && Array.isArray(snap.pausedIds)) {
        const st = animationPerTab.get(tabId) || { events: [], pausedIds: new Set() };
        st.pausedIds = new Set(snap.pausedIds);
        animationPerTab.set(tabId, st);
      }
    },
    reapply: async (tabId, snap) => {
      if (!snap || !Array.isArray(snap.pausedIds) || !snap.pausedIds.length) return;
      await enableCdpDomain(tabId, "Animation").catch(() => undefined);
      await cdp(tabId, "Animation.setPaused", { animations: snap.pausedIds, paused: true }).catch(() => undefined);
    },
    onDetach: (tabId) => animationPerTab.delete(tabId),
  },
  [MODE_CPU_PROFILE]: {
    // Profiler.start holds the attach while recording (a suspend would silently lose the
    // profile). The recording flag is intentionally not persisted: an MV3 suspend mid-record
    // surfaces as "recording lost" (chrome_cpu_profile stop) instead of a phantom resume.
    keepaliveMs: CPU_PROFILE_KEEPALIVE_MS,
    persist: false,
    snapshot: (tabId) => (cpuProfilePerTab.get(tabId)?.recording ? { recording: true } : null),
    restore: (tabId, snap) => {
      if (snap && snap.recording) cpuProfilePerTab.set(tabId, { recording: true });
    },
    reapply: async (tabId) => {
      if (!cpuProfilePerTab.get(tabId)?.recording) return;
      await enableCdpDomain(tabId, "Profiler").catch(() => undefined);
      await cdp(tabId, "Profiler.start", {}).catch(() => undefined);
    },
    onDetach: (tabId) => cpuProfilePerTab.delete(tabId),
  },
  [MODE_TRACING]: {
    // Tracing recording holds the attach while active. The intent (categories) is persisted so
    // a re-attach restarts the recording instead of silently ending it; the buffered events die
    // with the attach, so onDetach marks the buffer lost and tracing.stop surfaces a clear
    // "recording lost" error rather than an empty trace (constraint #1).
    keepaliveMs: TRACE_KEEPALIVE_MS,
    persist: true,
    snapshot: (tabId) => {
      const rec = tracingPerTab.get(tabId);
      return rec && rec.recording ? { recording: true, categories: rec.categories ? rec.categories.slice() : [] } : null;
    },
    restore: (tabId, snap) => {
      if (snap && snap.recording) {
        tracingPerTab.set(tabId, { recording: true, categories: Array.isArray(snap.categories) ? snap.categories.slice() : [], events: [], bytes: 0, eventCount: 0, startedAt: Date.now(), truncated: false, reapplied: true });
      }
    },
    reapply: async (tabId) => {
      const rec = tracingPerTab.get(tabId);
      if (!rec || !rec.recording) return;
      await startTraceRecording(tabId, rec.categories || []).catch(() => undefined);
    },
    onDetach: (tabId) => {
      const rec = tracingPerTab.get(tabId);
      if (rec) { rec.lost = true; rec.recording = false; }
    },
  },
  [MODE_HEAP_RECORDING]: {
    // HeapProfiler.startSampling holds the attach while sampling (allocation profile). Intent is
    // persisted so a re-attach restarts sampling; a lost record surfaces as "recording lost".
    keepaliveMs: HEAP_SAMPLING_KEEPALIVE_MS,
    persist: true,
    snapshot: (tabId) => (heapSamplingPerTab.get(tabId)?.sampling ? { sampling: true } : null),
    restore: (tabId, snap) => {
      if (snap && snap.sampling) heapSamplingPerTab.set(tabId, { sampling: true });
    },
    reapply: async (tabId) => {
      if (!heapSamplingPerTab.get(tabId)?.sampling) return;
      await enableCdpDomain(tabId, "HeapProfiler").catch(() => undefined);
      await cdp(tabId, "HeapProfiler.startSampling", {}).catch(() => undefined);
    },
    onDetach: (tabId) => heapSamplingPerTab.delete(tabId),
  },
  [MODE_RECORD_SESSION]: {
    // Session recording holds the attach while active. The intent is persisted (re-attach
    // re-injects the recorder + re-enables the domains) but the collected timeline dies with the
    // attach/suspend — session.export surfaces "recording lost" instead of a partial timeline.
    keepaliveMs: SESSION_RECORD_KEEPALIVE_MS,
    persist: true,
    snapshot: (tabId) => {
      const rec = sessionRecordPerTab.get(tabId);
      return rec && rec.recording
        ? { recording: true, startedAt: rec.startedAt, durationMs: rec.durationMs, screenshotIntervalMs: rec.screenshotIntervalMs }
        : null;
    },
    restore: (tabId, snap) => {
      if (snap && snap.recording) {
        sessionRecordPerTab.set(tabId, {
          recording: true, startedAt: Number(snap.startedAt) || Date.now(), durationMs: Number(snap.durationMs) || SESSION_RECORD_DEFAULT_DURATION_MS,
          screenshotIntervalMs: Number(snap.screenshotIntervalMs) || SESSION_RECORD_SCREENSHOT_INTERVAL_MS,
          events: [], mutations: [], screenshots: [], screenshotBytes: 0, truncated: false, reapplied: true,
        });
      }
    },
    reapply: async (tabId) => {
      const rec = sessionRecordPerTab.get(tabId);
      if (!rec || !rec.recording) return;
      await reapplySessionRecording(tabId).catch(() => undefined);
    },
    onDetach: (tabId) => {
      const rec = sessionRecordPerTab.get(tabId);
      if (rec) { rec.lost = true; rec.recording = false; }
      const timer = recordingScreenshotTimers.get(tabId);
      if (timer) { clearInterval(timer); recordingScreenshotTimers.delete(tabId); }
    },
  },
  [MODE_BACKGROUND_SERVICE]: {
    // BackgroundService observation holds the attach while active; the observed services and
    // event ring are re-established on re-attach (the ring itself is best-effort across a
    // suspend — a fresh observer restarts collection).
    keepaliveMs: BACKGROUND_SERVICE_KEEPALIVE_MS,
    persist: true,
    snapshot: (tabId) => {
      const st = backgroundServicePerTab.get(tabId);
      return st && st.observing.size ? { observing: Array.from(st.observing) } : null;
    },
    restore: (tabId, snap) => {
      if (snap && Array.isArray(snap.observing)) {
        backgroundServicePerTab.set(tabId, { observing: new Set(snap.observing), recording: new Set(snap.observing), events: [] });
      }
    },
    reapply: async (tabId, snap) => {
      const st = backgroundServicePerTab.get(tabId);
      if (!st) return;
      for (const service of st.observing) {
        await cdp(tabId, "BackgroundService.startObserving", { service, mode: "recording" }).catch(() => undefined);
      }
    },
    onDetach: (tabId) => backgroundServicePerTab.delete(tabId),
  },
  [MODE_STORAGE_WATCH]: {
    // Storage mutation watching holds the attach while active; the tracked origins/kind set is
    // persisted and re-applied on re-attach (the before-state and event ring are in-memory only).
    keepaliveMs: STORAGE_WATCH_KEEPALIVE_MS,
    persist: true,
    snapshot: (tabId) => {
      const st = storageWatchPerTab.get(tabId);
      return st && st.tracking.size ? { tracking: Array.from(st.tracking), origin: st.origin || null } : null;
    },
    restore: (tabId, snap) => {
      if (snap && Array.isArray(snap.tracking)) {
        storageWatchPerTab.set(tabId, { tracking: new Set(snap.tracking), origin: snap.origin || null, events: [], before: { databases: [], caches: [] } });
      }
    },
    reapply: async (tabId, snap) => {
      const st = storageWatchPerTab.get(tabId);
      if (!st || !st.origin) return;
      if (st.tracking.has("indexedDB")) await cdp(tabId, "Storage.trackIndexedDBForOrigin", { origin: st.origin }).catch(() => undefined);
      if (st.tracking.has("cacheStorage")) await cdp(tabId, "Storage.trackCacheStorageForOrigin", { origin: st.origin }).catch(() => undefined);
    },
    onDetach: (tabId) => storageWatchPerTab.delete(tabId),
  },
  [MODE_EVENT_BREAKPOINTS]: {
    // Event-listener breakpoints die with the attach (DOMDebugger domain state) — persist the
    // event-name set and re-apply on re-attach. Pauses (reason EventListener) are recorded and
    // auto-resumed by the Debugger.paused branch (rail), never left frozen.
    keepaliveMs: EVENT_BREAK_KEEPALIVE_MS,
    persist: true,
    snapshot: (tabId) => {
      const st = eventBreakPerTab.get(tabId);
      return st && st.breakpoints.size ? { breakpoints: Array.from(st.breakpoints) } : null;
    },
    restore: (tabId, snap) => {
      if (snap && Array.isArray(snap.breakpoints)) {
        eventBreakPerTab.set(tabId, { breakpoints: new Set(snap.breakpoints), pauses: [] });
      }
    },
    reapply: async (tabId) => {
      const st = eventBreakPerTab.get(tabId);
      if (!st) return;
      await enableCdpDomain(tabId, "Debugger").catch(() => undefined);
      await enableCdpDomain(tabId, "DOMDebugger").catch(() => undefined);
      for (const name of st.breakpoints) {
        await cdp(tabId, "DOMDebugger.setEventListenerBreakpoints", { eventListener: name }).catch(() => undefined);
      }
    },
    onDetach: (tabId) => eventBreakPerTab.delete(tabId),
  },
  [MODE_DOM_BREAKPOINTS]: {
    // DOM breakpoints die with the attach — persist the node reference + type set and re-apply on
    // re-attach (re-resolving the node via the M0 resolver). Pauses (reason DOM) are recorded and
    // auto-resumed by the Debugger.paused branch (rail).
    keepaliveMs: EVENT_BREAK_KEEPALIVE_MS,
    persist: true,
    snapshot: (tabId) => {
      const st = domBreakPerTab.get(tabId);
      return st && st.types.size ? { types: Array.from(st.types), node: st.node ? { ...st.node } : null } : null;
    },
    restore: (tabId, snap) => {
      if (snap && Array.isArray(snap.types)) {
        domBreakPerTab.set(tabId, { types: new Set(snap.types), node: snap.node || null, pauses: [] });
      }
    },
    reapply: async (tabId, snap) => {
      const st = domBreakPerTab.get(tabId);
      if (!st || !st.node) return;
      await enableCdpDomain(tabId, "Debugger").catch(() => undefined);
      await enableCdpDomain(tabId, "DOMDebugger").catch(() => undefined);
      try {
        const resolved = await resolveCdpNode(tabId, st.node);
        for (const type of st.types) {
          await cdp(tabId, "DOMDebugger.setDOMBreakpoint", { nodeId: resolved.nodeId, type }).catch(() => undefined);
        }
        await cdp(tabId, "Runtime.releaseObject", { objectId: resolved.objectId }).catch(() => undefined);
      } catch {
        // Element may have detached since the last attach — the next domBreak set command or a
        // fresh snapshot re-establishes it; never let a re-apply failure wedge the mode.
      }
    },
    onDetach: (tabId) => domBreakPerTab.delete(tabId),
  },
  [MODE_VIRTUAL_TIME]: {
    // Deterministic virtual-time policy holds the attach while active (Emulation state dies with
    // the attach). Persisted so a re-attach restores the policy; page.pdf refuses to combine
    // with an active virtual-time policy (printToPDF hangs under virtual time).
    keepaliveMs: VIRTUAL_TIME_KEEPALIVE_MS,
    persist: true,
    snapshot: (tabId) => {
      const vt = virtualTimePerTab.get(tabId);
      return vt ? { policy: vt.policy, budgetMs: vt.budgetMs ?? null, virtualTimeTicksBase: vt.virtualTimeTicksBase ?? null } : null;
    },
    restore: (tabId, snap) => {
      if (snap && snap.policy) {
        virtualTimePerTab.set(tabId, { policy: snap.policy, budgetMs: snap.budgetMs ?? null, budgetExpired: false, virtualTimeTicksBase: snap.virtualTimeTicksBase ?? null });
      }
    },
    reapply: async (tabId, snap) => {
      if (!snap || !snap.policy) return;
      const params = { policy: snap.policy };
      if (typeof snap.budgetMs === "number" && snap.budgetMs > 0) params.budget = snap.budgetMs;
      await cdp(tabId, "Emulation.setVirtualTimePolicy", params).catch(() => undefined);
    },
    onDetach: (tabId) => virtualTimePerTab.delete(tabId),
  },
};

// Per-tab active mode membership. The idle-detach sweep consults this; onDetach drains it.
const modesPerTab = new Map(); // tabId -> Set<modeId>
let keepaliveIntentHydrated = false;

function modesForTab(tabId) {
  let set = modesPerTab.get(tabId);
  if (!set) { set = new Set(); modesPerTab.set(tabId, set); }
  return set;
}

function registerMode(tabId, modeId) {
  const desc = keepaliveModes[modeId];
  if (!desc) return;
  modesForTab(tabId).add(modeId);
  const entry = attachedTabs.get(tabId);
  if (entry) extendAttachKeepalive(tabId, entry);
  void persistKeepaliveIntent();
}

function unregisterMode(tabId, modeId) {
  const set = modesPerTab.get(tabId);
  if (set) {
    set.delete(modeId);
    if (set.size === 0) modesPerTab.delete(tabId);
  }
  const entry = attachedTabs.get(tabId);
  if (entry) extendAttachKeepalive(tabId, entry);
  void persistKeepaliveIntent();
}

// Recompute the attach's detachAt from the longest keepalive among active modes (default idle
// window when none). Paused tabs use PAUSED_KEEPALIVE_MS and are re-extended by the sweep.
function extendAttachKeepalive(tabId, entry) {
  let keepalive = 0;
  const set = modesPerTab.get(tabId);
  if (set) {
    for (const modeId of set) {
      const desc = keepaliveModes[modeId];
      if (desc && desc.keepaliveMs > keepalive) keepalive = desc.keepaliveMs;
    }
  }
  entry.detachAt = Date.now() + (keepalive > 0 ? keepalive : INPUT_IDLE_DETACH_MS);
}

// Centralized per-tab teardown for onDetach / detachDebugger: run each active mode's onDetach
// hook (frees CDP-dependent state), drop the per-tab membership. Persisted intent is retained
// so the next command on this tab restores + re-applies the modes.
function cleanupModesForTab(tabId) {
  const set = modesPerTab.get(tabId);
  if (set) {
    for (const modeId of set) {
      const desc = keepaliveModes[modeId];
      if (desc && typeof desc.onDetach === "function") desc.onDetach(tabId);
    }
    modesPerTab.delete(tabId);
  }
}

// Re-apply active modes after a FRESH attach (CDP domain state died with the old session).
async function reapplyModesForTab(tabId) {
  const set = modesPerTab.get(tabId);
  if (!set) return;
  for (const modeId of set) {
    const desc = keepaliveModes[modeId];
    if (!desc || typeof desc.reapply !== "function") continue;
    try {
      await desc.reapply(tabId, desc.snapshot ? desc.snapshot(tabId) : null);
    } catch (error) {
      console.warn(`[pi-chrome] re-apply of mode ${modeId} on tab ${tabId} failed: ${String(error?.message || error)}`);
    }
  }
}

// Restore persisted mode intent after a fresh attach (survived Chrome-initiated detach / worker
// suspend), then re-apply the CDP overrides. Idempotent within a worker lifetime.
async function restoreModesForTab(tabId) {
  await hydrateKeepaliveIntent();
  if (!modesPerTab.has(tabId)) {
    try {
      const stored = await chrome.storage?.session?.get?.(KEEPALIVE_MODE_STORAGE_KEY);
      const saved = stored && stored[KEEPALIVE_MODE_STORAGE_KEY];
      const modeSnaps = saved && saved[String(tabId)];
      if (modeSnaps && typeof modeSnaps === "object") {
        for (const [modeId, snap] of Object.entries(modeSnaps)) {
          const desc = keepaliveModes[modeId];
          if (!desc || typeof desc.restore !== "function") continue;
          try { desc.restore(tabId, snap); } catch {}
          modesForTab(tabId).add(modeId);
        }
      }
    } catch {}
  }
  await reapplyModesForTab(tabId);
}

async function persistKeepaliveIntent() {
  try {
    const obj = {};
    for (const [tabId, set] of modesPerTab) {
      const modeSnaps = {};
      for (const modeId of set) {
        const desc = keepaliveModes[modeId];
        if (!desc || !desc.persist || typeof desc.snapshot !== "function") continue;
        const snap = desc.snapshot(tabId);
        if (snap !== null && snap !== undefined) modeSnaps[modeId] = snap;
      }
      if (Object.keys(modeSnaps).length) obj[String(tabId)] = modeSnaps;
    }
    await chrome.storage?.session?.set?.({ [KEEPALIVE_MODE_STORAGE_KEY]: obj });
  } catch {
    // Persistence is best-effort: mode intent loss only degrades re-apply, never correctness.
  }
}

// One-time per-worker hydrate: restore persisted mode intent into the in-memory stores so a
// restarted SW keeps its long-lived modes (MV3 suspend risk #1).
async function hydrateKeepaliveIntent() {
  if (keepaliveIntentHydrated) return;
  keepaliveIntentHydrated = true;
  try {
    const stored = await chrome.storage?.session?.get?.(KEEPALIVE_MODE_STORAGE_KEY);
    const saved = stored && stored[KEEPALIVE_MODE_STORAGE_KEY];
    if (saved && typeof saved === "object") {
      for (const [tabIdStr, modeSnaps] of Object.entries(saved)) {
        const tabId = Number(tabIdStr);
        if (!Number.isInteger(tabId) || !modeSnaps || typeof modeSnaps !== "object") continue;
        for (const [modeId, snap] of Object.entries(modeSnaps)) {
          const desc = keepaliveModes[modeId];
          if (!desc || typeof desc.restore !== "function") continue;
          try { desc.restore(tabId, snap); } catch {}
          modesForTab(tabId).add(modeId);
        }
      }
    }
  } catch {
    // Ignore: treat as "no persisted mode intent".
  }
}

// Resume a paused page before a command that would deadlock on the frozen main thread
// (evaluate / snapshot / input / screenshot). Returns a note { wasPaused, reason, ... } or null
// so callers can surface "page is paused" prominently. Never throws: a failed resume falls
// through to the CDP command's own timeout instead of silently hanging (constraint #3).
async function ensurePageUsable(tabId, label) {
  const paused = pausedTabs.get(tabId);
  if (!paused) return null;
  try {
    await cdpRaw(tabId, "Debugger.resume", {});
  } catch (error) {
    console.warn(`[pi-chrome] auto-resume before ${label} failed on tab ${tabId}: ${String(error?.message || error)}`);
  }
  pausedTabs.delete(tabId);
  unregisterMode(tabId, MODE_PAUSED);
  const note = { wasPaused: true, reason: paused.reason, resumedBefore: label, at: Date.now() };
  recordPauseResumeEvent({ tabId, ...note });
  return note;
}

// Run `fn` under the paused-page rail and merge any resume note into an object result.
async function withPauseRail(tabId, label, fn) {
  const note = await ensurePageUsable(tabId, label);
  const result = await fn();
  if (note && result && typeof result === "object" && !Array.isArray(result)) {
    result.pausedAutoResumed = note;
  }
  return result;
}

function inputStatus() {
  return {
    attachedTabs: Array.from(attachedTabs.keys()),
    permissionGranted: typeof chrome !== "undefined" && !!chrome.debugger,
    networkCaptureTabs: Array.from(networkModeTabs.keys()),
    activeModes: Array.from(modesPerTab.entries()).map(([tabId, set]) => ({ tabId, modes: Array.from(set) })),
    pausedTabs: Array.from(pausedTabs.keys()),
    recentPauseResumes: pauseResumeEvents.slice(),
    consoleCaptureTabs: Array.from(consoleCaptureTabs.keys()),
    interceptTabs: Array.from(interceptPerTab.keys()),
    headerTabs: Array.from(headersPerTab.keys()),
    exceptionCounts: Array.from(runtimeExceptionsPerTab.entries()).map(([tabId, ring]) => ({ tabId, count: ring.length })),
    wsFrameCounts: Array.from(wsFramesPerTab.entries()).map(([tabId, ring]) => ({ tabId, count: ring.length })),
    pseudoStateTabs: Array.from(forcedPseudoPerTab.keys()),
    inputLockTabs: Array.from(inputLockTabs.keys()),
    animationPausedTabs: Array.from(animationPerTab.entries()).filter(([, st]) => st.pausedIds.size > 0).map(([tabId, st]) => ({ tabId, paused: st.pausedIds.size })),
    cpuProfileTabs: Array.from(cpuProfilePerTab.entries()).filter(([, r]) => r.recording).map(([tabId]) => tabId),
    attachedWorkerTargets: Array.from(attachedTargets.keys()),
    tracingTabs: Array.from(tracingPerTab.entries()).filter(([, r]) => r.recording).map(([tabId]) => tabId),
    heapSamplingTabs: Array.from(heapSamplingPerTab.entries()).filter(([, r]) => r.sampling).map(([tabId]) => tabId),
    sessionRecordingTabs: Array.from(sessionRecordPerTab.entries()).filter(([, r]) => r.recording).map(([tabId]) => tabId),
    backgroundServiceTabs: Array.from(backgroundServicePerTab.entries()).filter(([, s]) => s.observing.size > 0).map(([tabId, s]) => ({ tabId, observing: Array.from(s.observing) })),
    storageWatchTabs: Array.from(storageWatchPerTab.entries()).filter(([, s]) => s.tracking.size > 0).map(([tabId, s]) => ({ tabId, tracking: Array.from(s.tracking) })),
    eventBreakTabs: Array.from(eventBreakPerTab.entries()).filter(([, s]) => s.breakpoints.size > 0).map(([tabId]) => tabId),
    domBreakTabs: Array.from(domBreakPerTab.entries()).filter(([, s]) => s.types.size > 0).map(([tabId]) => tabId),
    virtualTimeTabs: Array.from(virtualTimePerTab.keys()),
  };
}

// Last few attach failures, kept for diagnostics.
const attachDebugLog = [];
function recordAttachEvent(entry) {
  attachDebugLog.push({ ...entry, t: Date.now() });
  if (attachDebugLog.length > 20) attachDebugLog.shift();
}

function normalPageTarget(target, tabId) {
  const url = String(target?.url || "");
  return target?.tabId === tabId && target?.type === "page" && !url.startsWith("chrome://") && !url.startsWith("chrome-extension://") && !url.startsWith("devtools://");
}

async function pageDebuggeeForTab(tabId) {
  const targets = await new Promise((resolve) => chrome.debugger.getTargets((t) => resolve(t || []))).catch(() => []);
  const target = targets.find((t) => normalPageTarget(t, tabId));
  return target?.id ? { targetId: target.id } : { tabId };
}

async function debuggerAttachRaw(tabId, preferredDebuggee) {
  const debuggee = preferredDebuggee || { tabId };
  await withTimeout(
    chrome.debugger.attach(debuggee, CDP_VERSION),
    ATTACH_TIMEOUT_MS,
    `Chrome debugger attach to tab ${tabId}`,
    async () => {
      attachedTabs.delete(tabId);
      try { await chrome.debugger.detach(debuggee); } catch {}
    },
  );
  return debuggee;
}

async function attachDebugger(tabId) {
  if (!chrome.debugger) throw new Error("chrome.debugger API unavailable; reload the extension to grant the new permission");
  if (attachedTabs.has(tabId)) {
    const entry = attachedTabs.get(tabId);
    // Active keepalive modes (network capture, emulation, paused page, ...) extend the attach
    // lifetime instead of the default idle-detach window.
    extendAttachKeepalive(tabId, entry);
    return entry;
  }
  // Before each attach, force-detach any stale CDP target this extension owns on the tab.
  // Chrome sometimes keeps a half-dead session around (extension reload mid-attach, etc.) and
  // surfaces it as "Cannot access a chrome-extension://" on the next attach attempt.
  try {
    const targets = await new Promise((resolve) => chrome.debugger.getTargets((t) => resolve(t || [])));
    for (const tgt of targets) {
      if (tgt.tabId === tabId && tgt.attached) {
        recordAttachEvent({ kind: "stale-target-found", tabId, target: { id: tgt.id, type: tgt.type, url: tgt.url, extensionId: tgt.extensionId } });
        try { await chrome.debugger.detach({ tabId }); } catch {}
        await sleep(80);
        break;
      }
    }
  } catch {}
  let attachedDebuggee = null;
  const attemptAttach = async (debuggee) => {
    try {
      attachedDebuggee = await debuggerAttachRaw(tabId, debuggee);
      return null;
    } catch (error) {
      return error;
    }
  };
  const retryPageTargetIfExtensionBlocked = async (err, kind) => {
    if (!/Cannot access a chrome-extension:\/\/ URL of different extension/i.test(String(err?.message || err))) return err;
    const pageDebuggee = await pageDebuggeeForTab(tabId);
    recordAttachEvent({ kind, tabId, debuggee: pageDebuggee });
    return attemptAttach(pageDebuggee);
  };
  let err = await attemptAttach();
  if (err) err = await retryPageTargetIfExtensionBlocked(err, "attach-page-target-retry");
  if (err) {
    const msg = String(err?.message || err);
    const transient = /Cannot access a chrome-extension|Cannot access contents of|No tab with id|Debugger is not attached|Another debugger|Target closed/i.test(msg);
    const tabSnapshot = await chrome.tabs.get(tabId).catch(() => null);
    recordAttachEvent({ kind: "attach-failed", tabId, message: msg, tabUrl: tabSnapshot?.url, transient });
    if (!transient) throw err;
    if (!tabSnapshot || (tabSnapshot.url || "").startsWith("chrome://") || (tabSnapshot.url || "").startsWith("chrome-extension://")) {
      throw new Error(`Chrome can't attach the debugger to this tab (${tabSnapshot?.url ?? "unknown"}). Open a normal http(s) tab and try again.`);
    }
    await sleep(180);
    err = await attemptAttach();
    if (err) err = await retryPageTargetIfExtensionBlocked(err, "attach-page-target-retry2");
    if (err) {
      recordAttachEvent({ kind: "attach-retry-failed", tabId, message: String(err.message || err), tabUrl: tabSnapshot?.url });
      // One more try after a longer settle. Some Chrome builds need ~500ms after a navigation
      // for content-script registration on the tab to drain before chrome.debugger.attach
      // will accept the target.
      await sleep(500);
      err = await attemptAttach();
      if (err) err = await retryPageTargetIfExtensionBlocked(err, "attach-page-target-retry3");
      if (err) {
        recordAttachEvent({ kind: "attach-retry2-failed", tabId, message: String(err.message || err), tabUrl: tabSnapshot?.url });
        const meta = await describeInputTarget(tabId);
        throw new Error(`Chrome debugger attach failed for tab ${tabId}: ${String(err.message || err)}${targetMetaSuffix(meta)}`);
      }
    }
  }
  recordAttachEvent({ kind: "attached", tabId, debuggee: attachedDebuggee });
  // Seed pointer in a plausible "just left the address bar" location.
  const entry = { detachAt: Date.now() + INPUT_IDLE_DETACH_MS, pointer: { x: 120 + Math.random() * 200, y: 80 + Math.random() * 120 }, debuggee: attachedDebuggee || { tabId } };
  attachedTabs.set(tabId, entry);
  // Best-effort Page.enable so JS-dialog events (alert/confirm/prompt/beforeunload) are reported
  // while the debugger is attached (dialog-handling): a dialog that opens during a page.* command
  // is recorded / auto-dismissed by the onEvent listener instead of hard-blocking the chain.
  // Deliberately NOT routed through cdpRaw: its timeout path force-detaches, which would tear
  // down the attach we just made if Page.enable ever stalled.
  void withTimeout(new Promise((resolve, reject) => {
    chrome.debugger.sendCommand(entry.debuggee || { tabId }, "Page.enable", {}, (result) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(result);
    });
  }), CDP_COMMAND_TIMEOUT_MS, "CDP Page.enable").catch(() => undefined);
  // M0: restore + re-apply persisted keepalive modes (network capture, emulation, ...) whose CDP
  // domain state died with the previous session (risk #2). Best-effort: a re-apply failure is
  // logged, never fatal — the mode intent is still restored for the next attempt.
  await restoreModesForTab(tabId).catch((error) => {
    console.warn(`[pi-chrome] restore modes on tab ${tabId} failed: ${String(error?.message || error)}`);
  });
  return entry;
}

async function describeInputTarget(tabId) {
  const tab = await chrome.tabs.get(Number(tabId)).catch(() => null);
  const active = (await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []))[0] || null;
  let targets = [];
  try { targets = await new Promise((resolve) => chrome.debugger.getTargets((t) => resolve(t || []))); } catch {}
  return {
    resolvedTab: tab ? { id: tab.id, windowId: tab.windowId, url: tab.url, status: tab.status, title: tab.title, active: tab.active } : null,
    activeTab: active ? { id: active.id, windowId: active.windowId, url: active.url, status: active.status, title: active.title, active: active.active } : null,
    attachedTabs: Array.from(attachedTabs.keys()),
    cdpTargets: targets.map((t) => ({ id: t.id, tabId: t.tabId, type: t.type, url: t.url, attached: t.attached, extensionId: t.extensionId })),
  };
}

function targetMetaSuffix(meta) {
  return `\nTarget metadata: ${JSON.stringify(meta).slice(0, 4000)}`;
}

async function inputDebug(params) {
  const requested = params?.targetId ? await describeInputTarget(Number(params.targetId)) : await describeInputTarget(-1);
  return {
    extensionVersion: chrome.runtime.getManifest().version,
    extensionId: chrome.runtime.id,
    ...requested,
    recentAttachEvents: attachDebugLog.slice(),
  };
}

async function detachDebugger(tabId) {
  const entry = attachedTabs.get(tabId);
  if (!entry) return;
  attachedTabs.delete(tabId);
  try { await chrome.debugger.detach(entry.debuggee || { tabId }); } catch {}
}

async function detachAll() {
  const ids = Array.from(attachedTabs.keys());
  await Promise.all(ids.map(detachDebugger));
}

if (chrome.debugger && chrome.debugger.onDetach) {
  chrome.debugger.onDetach.addListener(({ tabId, targetId }, reason) => {
    // chrome_target_evaluate attaches chrome.debugger to non-page targets ({ targetId })
    // — clean those registrations on any detach (worker restarts, DevTools takeover).
    if (targetId !== undefined && attachedTargets.delete(targetId)) {
      const w = xhrBreakWaiters.get(targetId);
      if (w) { xhrBreakWaiters.delete(targetId); if (w.timer) clearTimeout(w.timer); }
    }
    if (tabId !== undefined) {
      attachedTabs.delete(tabId);
      // A detach kills every CDP domain on the target: pending JS dialogs are dismissed by Chrome
      // and Emulation overrides are reset, so forget what we knew about this tab. M0 keepalive
      // registry centralizes the per-tab teardown (network capture flags, blocked-URL patterns,
      // emulation state, paused state) via each mode's onDetach hook. Captured entries are
      // retained so chrome_network_export still has data after the mode was turned off or Chrome
      // detached us. Persisted mode intent is kept so the next command restores + re-applies it.
      pendingDialogs.delete(tabId);
      dialogWaiters.delete(tabId);
      cleanupModesForTab(tabId);
    }
    if (reason === "canceled_by_user") {
      console.warn(`[pi-chrome] debugger canceled by user on tab ${tabId}; Chrome input will reattach on next call`);
    }
  });
}

// Routes CDP Network-domain events into the per-tab capture store. Only active while the agent
// opted into network capture mode (networkModeTabs) — the default idle-detach model stays intact.
function handleCdpNetworkEvent(tabId, method, params) {
  if (!networkModeTabs.has(tabId) || !params || typeof params !== "object") return;
  const requestId = params.requestId;
  if (requestId === undefined || requestId === null) return;
  let tabEntries = cdpNetworkEntries.get(tabId);
  if (!tabEntries) {
    tabEntries = new Map();
    cdpNetworkEntries.set(tabId, tabEntries);
  }
  // Redirects re-fire requestWillBeSent with the same requestId; chain the previous hop.
  if (method === "Network.requestWillBeSent") {
    const prior = tabEntries.get(requestId);
    const req = params.request || {};
    const entry = prior || {
      requestId,
      method: String(req.method || "GET").toUpperCase(),
      url: String(req.url || ""),
      startedAt: Date.now(),
      source: "cdp",
      resourceType: String(params.type || ""),
      requestHeaders: objectToHeaderList(req.headers),
      postData: typeof req.postData === "string" ? req.postData.slice(0, CDP_NETWORK_MAX_BODY_CHARS) : undefined,
      timings: {},
      redirects: [],
    };
    if (prior) {
      entry.redirects.push({
        url: entry.url,
        status: entry.status,
        statusText: entry.statusText || "",
        responseHeaders: entry.responseHeaders || [],
      });
      entry.url = String(req.url || "");
      entry.method = String(req.method || "GET").toUpperCase();
      entry.requestHeaders = objectToHeaderList(req.headers);
      entry.postData = typeof req.postData === "string" ? req.postData.slice(0, CDP_NETWORK_MAX_BODY_CHARS) : undefined;
    }
    if (params.redirectResponse) {
      const rr = params.redirectResponse;
      entry.redirects.push({
        url: entry.url,
        status: rr.status,
        statusText: rr.statusText || "",
        mimeType: rr.mimeType || "",
        responseHeaders: objectToHeaderList(rr.headers),
      });
    }
    if (typeof params.timestamp === "number") entry.requestTimestamp = params.timestamp;
    if (params.documentURL) entry.documentURL = String(params.documentURL);
    if (params.frameId) entry.frameId = String(params.frameId);
    // M0: keep the FULL initiator object (type/url/line/column + CAPPED stack with parent chains)
    // instead of only the type string — chrome_network_initiator_chain rebuilds the DevTools-style
    // request-initiator tree from it (gap report §4.3 / TOOL_CONTRACTS §3.4).
    if (params.initiator) entry.initiator = captureInitiator(params.initiator);
    if (params.initiator && params.initiator.type) entry.initiatorType = String(params.initiator.type);
    tabEntries.set(requestId, entry);
    trimCdpNetworkEntries(tabEntries);
  } else if (method === "Network.requestWillBeSentExtraInfo") {
    // P1A chrome_network_cause: extraInfo carries the ACTUAL request headers (with cookie blocks)
    // and client security state — the causality surface for failed/blocked requests.
    const entry = tabEntries.get(requestId);
    if (!entry) return;
    entry.requestExtraInfo = {
      headers: objectToHeaderList(params.headers),
      associatedCookies: Array.isArray(params.associatedCookies) ? params.associatedCookies.slice(0, 50).map((c) => ({ name: String(c?.cookie?.name || ""), domain: String(c?.cookie?.domain || ""), blockedReasons: Array.isArray(c?.blockedReasons) ? c.blockedReasons.map(String) : [], exempted: c?.exempted === true })) : [],
      blockedRequestCookies: Array.isArray(params.blockedRequestCookies) ? params.blockedRequestCookies.slice(0, 50).map((c) => ({ name: String(c?.cookie?.name || ""), domain: String(c?.cookie?.domain || ""), blockedReasons: Array.isArray(c?.blockedReasons) ? c.blockedReasons.map(String) : [] })) : [],
      clientSecurityState: params.clientSecurityState ? { ...params.clientSecurityState } : undefined,
      connectTiming: params.connectTiming ? { requestTime: params.connectTiming.requestTime } : undefined,
    };
  } else if (method === "Network.responseReceivedExtraInfo") {
    const entry = tabEntries.get(requestId);
    if (!entry) return;
    entry.responseExtraInfo = {
      statusCode: typeof params.statusCode === "number" ? params.statusCode : null,
      headers: objectToHeaderList(params.headers),
      headersText: typeof params.headersText === "string" ? params.headersText.slice(0, 4000) : undefined,
      blockedCookies: Array.isArray(params.blockedCookies) ? params.blockedCookies.slice(0, 50).map((c) => ({ name: String(c?.cookie?.name || ""), domain: String(c?.cookie?.domain || ""), blockedReasons: Array.isArray(c?.blockedReasons) ? c.blockedReasons.map(String) : [] })) : [],
      cookiePartitionKey: params.cookiePartitionKey ? String(params.cookiePartitionKey) : undefined,
    };
  } else if (method === "Network.responseReceived") {
    const entry = tabEntries.get(requestId);
    if (!entry) return;
    const resp = params.response || {};
    entry.status = resp.status;
    entry.statusText = resp.statusText || "";
    entry.mimeType = resp.mimeType || "";
    entry.responseHeaders = objectToHeaderList(resp.headers);
    entry.protocol = resp.protocol || "";
    entry.fromServiceWorker = resp.fromServiceWorker === true;
    entry.fromCache = resp.fromDiskCache === true || resp.fromMemoryCache === true;
    // P1A chrome_network_cause: TLS/security details for the request (certificate, cipher, ...).
    if (resp.securityDetails && typeof resp.securityDetails === "object") entry.securityDetails = { ...resp.securityDetails };
    if (typeof params.timestamp === "number") entry.responseTimestamp = params.timestamp;
    if (resp.timing && typeof resp.timing === "object") entry.timings = { ...resp.timing };
    if (resp.remoteIPAddress) entry.serverIPAddress = String(resp.remoteIPAddress);
    if (typeof resp.encodedDataLength === "number") entry.encodedDataLength = resp.encodedDataLength;
  } else if (method === "Network.loadingFinished") {
    const entry = tabEntries.get(requestId);
    if (!entry) return;
    if (typeof params.timestamp === "number") entry.finishedTimestamp = params.timestamp;
    if (typeof params.encodedDataLength === "number") entry.encodedDataLength = params.encodedDataLength;
    entry.finishedAt = Date.now();
    entry.durationMs = entry.finishedAt - entry.startedAt;
  } else if (method === "Network.loadingFailed") {
    const entry = tabEntries.get(requestId);
    if (!entry) return;
    entry.errorText = String(params.errorText || "Failed");
    entry.canceled = params.canceled === true;
    // P1A chrome_network_cause: the blockedReason (cors, mixed-content, ...) + CORS error status
    // are the "why did this fail" answers DevTools surfaces in the Network panel.
    if (typeof params.blockedReason === "string") entry.blockedReason = params.blockedReason;
    if (params.corsErrorStatus && typeof params.corsErrorStatus === "object") entry.corsErrorStatus = { ...params.corsErrorStatus };
    if (typeof params.timestamp === "number") entry.failedTimestamp = params.timestamp;
    entry.failedAt = Date.now();
    entry.durationMs = entry.failedAt - entry.startedAt;
  } else if (method === "Network.dataReceived") {
    const entry = tabEntries.get(requestId);
    if (!entry) return;
    entry.dataLength = (entry.dataLength || 0) + (params.dataLength || 0);
    if (typeof params.encodedDataLength === "number") entry.encodedDataLength = (entry.encodedDataLength || 0) + params.encodedDataLength;
  } else if (method.startsWith("Network.webSocket")) {
    // P1A chrome_websocket_messages: WebSocket lifecycle + frames are Network-domain events.
    recordWebSocketEvent(tabId, method, params);
  }
}

// Normalize a Network.requestWillBeSent initiator into a capped, serializable record so
// chrome_network_initiator_chain can rebuild the DevTools-style request-initiator tree. The full
// CDP initiator carries { type, url, lineNumber, columnNumber, stack { callFrames, parent } } and
// is discarded today — only the type string survives. We keep the origin of the triggering
// script/document plus a CAPPED call stack (functionName/url/line/column), following parent
// chains to depth INITIATOR_PARENT_DEPTH with a hard frame budget (bounded ring, risk #11).
function captureInitiator(initiator) {
  if (!initiator || typeof initiator !== "object") return null;
  const record = { type: String(initiator.type || "") };
  if (typeof initiator.url === "string" && initiator.url) record.url = initiator.url;
  if (typeof initiator.lineNumber === "number") record.lineNumber = initiator.lineNumber;
  if (typeof initiator.columnNumber === "number") record.columnNumber = initiator.columnNumber;
  if (initiator.stack && typeof initiator.stack === "object") {
    const frames = [];
    let stack = initiator.stack;
    let depth = 0;
    while (stack && depth <= INITIATOR_PARENT_DEPTH && frames.length < INITIATOR_STACK_MAX_FRAMES) {
      const callFrames = Array.isArray(stack.callFrames) ? stack.callFrames : [];
      for (const cf of callFrames) {
        if (frames.length >= INITIATOR_STACK_MAX_FRAMES) break;
        frames.push({
          functionName: typeof cf.functionName === "string" ? cf.functionName : "",
          url: typeof cf.url === "string" ? cf.url : "",
          lineNumber: typeof cf.lineNumber === "number" ? cf.lineNumber : null,
          columnNumber: typeof cf.columnNumber === "number" ? cf.columnNumber : null,
        });
      }
      stack = stack.parent || null;
      depth++;
    }
    record.stack = frames;
  }
  return record;
}

function objectToHeaderList(headers) {
  if (!headers || typeof headers !== "object") return [];
  return Object.entries(headers).map(([name, value]) => ({ name, value: String(value) }));
}

// Oldest-first eviction (Map preserves insertion order) so capture never grows unbounded.
function trimCdpNetworkEntries(tabEntries) {
  if (tabEntries.size <= CDP_NETWORK_MAX_ENTRIES_PER_TAB) return;
  const overflow = tabEntries.size - CDP_NETWORK_MAX_ENTRIES_PER_TAB;
  for (const key of Array.from(tabEntries.keys()).slice(0, overflow)) tabEntries.delete(key);
}

// Feeds the chrome_dialog tool. Records every Page.javascriptDialogOpening and auto-dismisses
// alert() dialogs (no accept/dismiss semantics) that no chrome_dialog call is waiting for, so a
// stray alert() never hard-blocks the action chain. confirm/prompt/beforeunload stay pending for
// the agent to handle explicitly via chrome_dialog (dialog-handling).
if (chrome.debugger && chrome.debugger.onEvent) {
  chrome.debugger.onEvent.addListener((source, method, eventParams) => {
    if (source.tabId === undefined) return;
    const tabId = source.tabId;
    if (method === "Page.javascriptDialogOpening") {
      const info = {
        tabId,
        dialogType: String(eventParams?.type || "alert"),
        message: String(eventParams?.message || ""),
        url: String(eventParams?.url || ""),
        defaultPrompt: String(eventParams?.defaultPrompt || ""),
        hasBrowserHandler: eventParams?.hasBrowserHandler === true,
        openedAt: Date.now(),
      };
      pendingDialogs.set(tabId, info);
      if (info.dialogType === "alert" && !dialogWaiters.has(tabId)) {
        pendingDialogs.delete(tabId);
        void cdpRaw(tabId, "Page.handleJavaScriptDialog", { accept: false }).catch(() => undefined);
      }
      return;
    }
    if (method === "Debugger.paused") {
      // Record the pause so ensurePageUsable can auto-resume before any evaluate/snapshot/input
      // command and the idle-detach sweep exempts the tab (a detach would force-resume, losing
      // the pause). Call frames are preview-capped (bounded buffers, risk #11); the full stack is
      // re-derivable via Debugger.getStackTrace when a debugger tool needs it. P1A: each cached
      // frame also carries callFrameId / scriptId / a capped scope chain so chrome_get_call_stack
      // and chrome_evaluate_in_frame work without re-questioning the debugger.
      pausedTabs.set(tabId, {
        reason: String(eventParams?.reason || "other"),
        callFrames: Array.isArray(eventParams?.callFrames)
          ? eventParams.callFrames.map((cf) => ({
              callFrameId: typeof cf?.callFrameId === "string" ? cf.callFrameId : null,
              functionName: String(cf?.functionName || ""),
              url: String(cf?.url || ""),
              scriptId: typeof cf?.scriptId === "string" ? cf.scriptId : null,
              lineNumber: typeof cf?.lineNumber === "number" ? cf.lineNumber : null,
              columnNumber: typeof cf?.columnNumber === "number" ? cf.columnNumber : null,
              scopeChain: Array.isArray(cf?.scopeChain)
                ? cf.scopeChain.slice(0, PAUSED_SCOPES_PER_FRAME).map((s) => ({
                    type: String(s?.type || ""),
                    object: s?.object && typeof s.object.objectId === "string" ? { objectId: s.object.objectId } : null,
                  }))
                : [],
            })).slice(0, PAUSED_FRAMES_MAX)
          : [],
        timestamp: Date.now(),
      });
      registerMode(tabId, MODE_PAUSED);
      // chrome_capture_fetch_stack: an XHR breakpoint pause wakes the waiting handler with the
      // cached frames (the breakpoint is removed and the page resumed by the handler). A pause
      // with no waiter is a leftover temp breakpoint (timeout raced the pause) — resume it so
      // the page is never left frozen by a stale XHR breakpoint.
      if (String(eventParams?.reason || "other") === "XHR") {
        const waiter = xhrBreakWaiters.get(tabId);
        if (waiter) {
          xhrBreakWaiters.delete(tabId);
          if (waiter.timer) clearTimeout(waiter.timer);
          waiter.resolve({ pausedAt: Date.now() });
        } else {
          pausedTabs.delete(tabId);
          unregisterMode(tabId, MODE_PAUSED);
          void cdp(tabId, "Debugger.resume", {}).catch(() => undefined);
        }
        return;
      }
      // P2 event/DOM breakpoints (debug.eventBreak / debug.domBreak): a pause wakes the capture
      // waiter, or (persistent mode) is recorded into the bounded ring and the page auto-resumed
      // (rail) — a persistent breakpoint must never leave the page frozen. A pause with neither
      // waiter nor active mode is a stale leftover breakpoint; resume it too.
      if (String(eventParams?.reason || "other") === "EventListener") {
        const waiter = eventBreakWaiters.get(tabId);
        if (waiter) {
          eventBreakWaiters.delete(tabId);
          if (waiter.timer) clearTimeout(waiter.timer);
          waiter.resolve({ pausedAt: Date.now() });
        } else {
          const st = eventBreakPerTab.get(tabId);
          if (st && st.breakpoints.size > 0) recordBreakPause(st.pauses, pausedTabs.get(tabId), EVENT_BREAK_PAUSES_MAX);
          pausedTabs.delete(tabId);
          unregisterMode(tabId, MODE_PAUSED);
          void cdp(tabId, "Debugger.resume", {}).catch(() => undefined);
        }
        return;
      }
      if (String(eventParams?.reason || "other") === "DOM") {
        const waiter = domBreakWaiters.get(tabId);
        if (waiter) {
          domBreakWaiters.delete(tabId);
          if (waiter.timer) clearTimeout(waiter.timer);
          waiter.resolve({ pausedAt: Date.now() });
        } else {
          const st = domBreakPerTab.get(tabId);
          if (st && st.types.size > 0) recordBreakPause(st.pauses, pausedTabs.get(tabId), DOM_BREAK_PAUSES_MAX);
          pausedTabs.delete(tabId);
          unregisterMode(tabId, MODE_PAUSED);
          void cdp(tabId, "Debugger.resume", {}).catch(() => undefined);
        }
        return;
      }
      return;
    }
    if (method === "Debugger.resumed") {
      if (pausedTabs.delete(tabId)) unregisterMode(tabId, MODE_PAUSED);
      return;
    }
    if (method === "Debugger.scriptParsed") {
      // Bounded script inventory feeding chrome_get_script_source (scriptId -> meta). Oldest
      // entries are evicted first so the inventory can never grow unbounded (risk #11).
      if (!eventParams || typeof eventParams.scriptId !== "string") return;
      let inv = scriptInventoryPerTab.get(tabId);
      if (!inv) { inv = new Map(); scriptInventoryPerTab.set(tabId, inv); }
      inv.set(eventParams.scriptId, {
        scriptId: eventParams.scriptId,
        url: String(eventParams.url || ""),
        startLine: typeof eventParams.startLine === "number" ? eventParams.startLine : null,
        startColumn: typeof eventParams.startColumn === "number" ? eventParams.startColumn : null,
        endLine: typeof eventParams.endLine === "number" ? eventParams.endLine : null,
        endColumn: typeof eventParams.endColumn === "number" ? eventParams.endColumn : null,
        isModule: eventParams.isModule === true,
        sourceMapURL: typeof eventParams.sourceMapURL === "string" ? eventParams.sourceMapURL : null,
      });
      if (inv.size > SCRIPT_INVENTORY_MAX) {
        for (const key of Array.from(inv.keys()).slice(0, inv.size - SCRIPT_INVENTORY_MAX)) inv.delete(key);
      }
      return;
    }
    if (method === "Runtime.consoleAPICalled") {
      // console.capture is a persistent mode: only record console API calls while the mode is on
      // (they are very chatty). Exceptions and Log entries are recorded whenever their domains
      // are enabled so chrome_list_js_exceptions / chrome_browser_log always see them.
      if (!consoleCaptureTabs.has(tabId)) return;
      const entry = summarizeConsoleApiCall(eventParams);
      let ring = consoleEntriesPerTab.get(tabId);
      if (!ring) { ring = []; consoleEntriesPerTab.set(tabId, ring); }
      ringPush(ring, entry, CONSOLE_RING_MAX);
      return;
    }
    if (method === "Runtime.exceptionThrown") {
      if (!eventParams || !eventParams.exceptionDetails) return;
      const entry = summarizeException(eventParams.exceptionDetails, eventParams.timestamp);
      let ring = runtimeExceptionsPerTab.get(tabId);
      if (!ring) { ring = []; runtimeExceptionsPerTab.set(tabId, ring); }
      ringPush(ring, entry, EXCEPTION_RING_MAX);
      return;
    }
    if (method === "Log.entryAdded") {
      if (!eventParams || !eventParams.entry) return;
      const e = eventParams.entry;
      const entry = {
        timestamp: normalizeCdpTimestamp(e.timestamp),
        level: String(e.level || "info"),
        text: String(e.text || "").slice(0, 2000),
        source: String(e.source || ""),
        url: String(e.url || ""),
        lineNumber: typeof e.lineNumber === "number" ? e.lineNumber : null,
      };
      let ring = logEntriesPerTab.get(tabId);
      if (!ring) { ring = []; logEntriesPerTab.set(tabId, ring); }
      ringPush(ring, entry, LOG_RING_MAX);
      return;
    }
    if (method === "Fetch.requestPaused") {
      handleFetchRequestPaused(tabId, eventParams);
      return;
    }
    if (method.startsWith("Animation.")) {
      recordAnimationEvent(tabId, method, eventParams);
      return;
    }
    if (method.startsWith("ServiceWorker.")) {
      recordServiceWorkerEvent(tabId, method, eventParams);
      return;
    }
    if (method.startsWith("WebAuthn.")) {
      recordWebauthnEvent(tabId, method, eventParams);
      return;
    }
    if (method.startsWith("Media.")) {
      recordMediaEvent(tabId, method, eventParams);
      return;
    }
    // ---- P2 event branches: tracing / heap / background-service / storage-watch / virtual time ----
    if (method === "Tracing.dataCollected") {
      recordTraceData(tabId, eventParams);
      return;
    }
    if (method === "Tracing.tracingComplete") {
      const waiter = tracingCompleteWaiters.get(tabId);
      if (waiter) {
        tracingCompleteWaiters.delete(tabId);
        if (waiter.timer) clearTimeout(waiter.timer);
        const rec = tracingPerTab.get(tabId);
        if (rec) rec.dataLossOccurred = eventParams?.dataLossOccurred === true;
        waiter.resolve({ dataLossOccurred: eventParams?.dataLossOccurred === true });
      }
      return;
    }
    if (method === "HeapProfiler.addHeapSnapshotChunk") {
      const buf = heapSnapshotPerTab.get(tabId);
      if (buf && !buf.done && typeof eventParams?.chunk === "string") {
        buf.chunkCount++;
        buf.totalBytes += eventParams.chunk.length;
        if (buf.text.length + eventParams.chunk.length <= HEAP_SNAPSHOT_MAX_BYTES) {
          buf.text += eventParams.chunk; // incremental chunked accumulation (never one giant concat)
        } else {
          buf.truncated = true;
          if (buf.text.length < HEAP_SNAPSHOT_MAX_BYTES) {
            const room = HEAP_SNAPSHOT_MAX_BYTES - buf.text.length;
            buf.text += eventParams.chunk.slice(0, room);
          }
        }
      }
      return;
    }
    if (method === "HeapProfiler.reportHeapSnapshotProgress") {
      const buf = heapSnapshotPerTab.get(tabId);
      if (buf && typeof eventParams?.done === "number") {
        buf.progress = { done: eventParams.done, total: eventParams.total ?? null, finished: eventParams.finished === true };
        if (eventParams.finished === true) buf.done = true;
      }
      return;
    }
    if (method === "BackgroundService.backgroundServiceEventReceived") {
      recordBackgroundServiceEvent(tabId, eventParams);
      return;
    }
    if (method.startsWith("Storage.")) {
      recordStorageWatchEvent(tabId, method, eventParams);
      return;
    }
    if (method === "Emulation.virtualTimeBudgetExpired") {
      const vt = virtualTimePerTab.get(tabId);
      if (vt) vt.budgetExpired = true;
      const waiter = virtualTimeWaiters.get(tabId);
      if (waiter) {
        virtualTimeWaiters.delete(tabId);
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.resolve({
          expired: true,
          budgetExpired: true,
          virtualTimeTicksBase: eventParams?.virtualTimeTicksBase ?? null,
          virtualTimeTicks: eventParams?.virtualTimeTicks ?? null,
          elapsedVirtualTime: typeof eventParams?.elapsedVirtualTime === "number" ? eventParams.elapsedVirtualTime : null,
        });
      }
      return;
    }
    if (method.startsWith("Network.")) handleCdpNetworkEvent(tabId, method, eventParams);
  });
}

setInterval(() => {
  const now = Date.now();
  for (const [tabId, entry] of attachedTabs) {
    if (entry.detachAt && entry.detachAt < now) {
      // A pending modal dialog is dismissed by Chrome on detach; keep the attach alive so the
      // agent can still reach it with chrome_dialog after the triggering command returns.
      if (pendingDialogs.has(tabId)) { entry.detachAt = now + 2000; continue; }
      // M0 keepalive registry: any active mode (network capture, emulation, paused page, ...)
      // exempts the tab from idle-detach — the CDP domain state dies with the attach, silently
      // ending capture / overrides / the pause mid-session.
      const modes = modesPerTab.get(tabId);
      if (modes && modes.size > 0) { extendAttachKeepalive(tabId, entry); continue; }
      void detachDebugger(tabId);
    }
  }
}, 5000);

function cdpRaw(tabId, method, params) {
  const debuggee = attachedTabs.get(tabId)?.debuggee || { tabId };
  // Runtime.evaluate (page.evaluate / long awaitPromise) gets a longer, NON-destructive timeout:
  // force-detaching the debugger here would abort a slow page script and lose its result. The
  // aggressive detach stays for input-dispatch methods and transport-sensitive commands, where a
  // hung session must be torn down so the next call re-attaches cleanly.
  const isEvaluate = method === "Runtime.evaluate";
  const timeoutMs = isEvaluate ? CDP_EVALUATE_TIMEOUT_MS : CDP_COMMAND_TIMEOUT_MS;
  return withTimeout(new Promise((resolve, reject) => {
    chrome.debugger.sendCommand(debuggee, method, params || {}, (result) => {
      if (chrome.runtime.lastError) reject(new Error(`${method}: ${chrome.runtime.lastError.message}`));
      else resolve(result);
    });
  }), timeoutMs, `CDP ${method}`, async () => {
    if (!isEvaluate) {
      attachedTabs.delete(tabId);
      try { await chrome.debugger.detach(debuggee); } catch {}
    }
  });
}

function executeScriptTimed(options, label) {
  return withTimeout(chrome.scripting.executeScript(options), SCRIPTING_TIMEOUT_MS, label || "chrome.scripting.executeScript");
}

// Wraps cdpRaw with one auto-recover on detached/closed sessions:
// chrome.debugger.attach can stay cached in attachedTabs even after Chrome killed
// the session (tab nav, devtools opened/closed, etc). Recover by detaching the
// stale entry and re-attaching, then retry the command once.
// Find foreign chrome-extension targets currently anchored to the tab. Password managers,
// autofill helpers, and other input-attached extensions create type:"other" CDP targets
// whose URL is chrome-extension://<otherId>/...  When that target is in focus, CDP refuses
// our Input.dispatchMouseEvent calls with "Cannot access a chrome-extension:// URL of
// different extension" — surfacing a cryptic error to the user.
async function findForeignExtensionTargets() {
  try {
    const targets = await new Promise((resolve) => chrome.debugger.getTargets((t) => resolve(t || [])));
    return targets.filter((t) => {
      const url = String(t.url || "");
      if (!url.startsWith("chrome-extension://")) return false;
      if (t.extensionId === chrome.runtime.id) return false;
      return true;
    });
  } catch {
    return [];
  }
}

function extractForeignExtId(targets) {
  for (const t of targets) {
    if (t.extensionId && t.extensionId !== chrome.runtime.id) return t.extensionId;
    const m = String(t.url || "").match(/chrome-extension:\/\/([a-p]+)\//);
    if (m && m[1] !== chrome.runtime.id) return m[1];
  }
  return null;
}

async function dismissOverlayViaEscape(tabId) {
  // Esc routes through key dispatcher (target-by-focus), not by mouse coordinates, so it
  // works even when a foreign chrome-extension popup is intercepting pointer events.
  try {
    await cdpRaw(tabId, "Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await cdpRaw(tabId, "Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await sleep(120);
  } catch {}
}

async function cdp(tabId, method, params) {
  try {
    return await cdpRaw(tabId, method, params);
  } catch (error) {
    const msg = String(error?.message || error);
    const isStale = /Debugger is not attached|Detached while|Target closed|No tab with id/i.test(msg);
    const isForeignExtBlock = /Cannot access a chrome-extension:\/\/ URL of different extension/i.test(msg);
    if (isForeignExtBlock && /Input\./.test(method)) {
      // Foreign chrome-extension popup (autofill, password manager) is hijacking input.
      // Try once: dismiss via Esc, then retry.
      const before = await findForeignExtensionTargets();
      recordAttachEvent({ kind: "foreign-ext-detected", tabId, method, foreignExtId: extractForeignExtId(before), targetCount: before.length });
      await dismissOverlayViaEscape(tabId);
      try {
        return await cdpRaw(tabId, method, params);
      } catch (retryErr) {
        const retryMsg = String(retryErr?.message || retryErr);
        if (/Cannot access a chrome-extension:\/\/ URL of different extension/i.test(retryMsg)) {
          const after = await findForeignExtensionTargets();
          const id = extractForeignExtId(after) || extractForeignExtId(before) || "unknown";
          throw new Error(
            `Another Chrome extension (${id}) has an input overlay on this page (e.g. a password manager / autofill popup). \n` +
            `pi-chrome tried to dismiss it with Escape but it reappeared. Disable that extension on this page, close its popup, or focus the field via Tab instead of clicking.`,
          );
        }
        throw retryErr;
      }
    }
    if (!isStale) throw error;
    attachedTabs.delete(tabId);
    await attachDebugger(tabId).catch(() => undefined);
    return cdpRaw(tabId, method, params);
  }
}

// cdpEval: evaluate a JavaScript expression string in the page's MAIN world via CDP
// Runtime.evaluate. Runtime.evaluate is a DevTools protocol command and is NOT subject to
// the page's Content-Security-Policy, so it works on pages that ship `script-src 'self'`
// without `'unsafe-eval'` (which blocks `eval`/`new Function`). Ensures the debugger is
// attached first. Returns the raw CDP result ({ result, exceptionDetails }).
async function cdpEval(tabId, expression, opts) {
  await attachDebugger(tabId);
  return cdp(tabId, "Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
    // Arbitrary bridge-driven eval must NOT synthesize user activation (audit: a local attacker
    // or injected script could otherwise click/confirm on the user's behalf). Only the explicit
    // CDP input paths (click/type/fill/upload) enable userGesture.
    userGesture: false,
    ...(opts || {}),
  });
}

function cdpExceptionText(details) {
  if (!details) return "";
  return String(
    details.exception?.description ||
      details.exception?.value ||
      details.text ||
      "",
  );
}

// ---------------------------------------------------------------------------
// Restricted-scheme fallback
// ---------------------------------------------------------------------------
// chrome.scripting.executeScript cannot inject into browser-internal / opaque origins (about:,
// chrome:, edge:, devtools:, view-source:, chrome-extension:, file:) even with <all_urls>. But
// chrome.debugger/CDP Runtime.evaluate is NOT subject to that host-permission check and works on
// those origins, so for such pages we drive injection and invocation over CDP instead. This fixes
// "Cannot access contents of url about:blank" on a freshly created automation tab.
function isScriptingRestrictedUrl(url) {
  return /^(about:|chrome:|edge:|devtools:|view-source:|chrome-extension:)/i.test(url || "") || /^file:/i.test(url || "");
}

// Resolve whether a tab can be reached by scripting.executeScript. The passed tab object may carry
// an empty/absent url (e.g. an automation target), while the REAL current URL is about:blank for a
// freshly created blank tab — an empty url must not fall through to scripting.executeScript, which
// errors on the actual blank destination. Fetch the authoritative url and treat empty as blank
// (blank is scripting-restricted, so it always routes to the CDP fallback).
async function tabScriptingRestricted(tab) {
  let url = tab && tab.url;
  if (!url && tab && tab.id != null) {
    const fresh = await chrome.tabs.get(tab.id).catch(() => null);
    url = (fresh && fresh.url) || "";
  }
  // Treat empty/absent as blank: a freshly created automation tab has no scriptable URL, and an
  // unknown URL must never fall through to scripting.executeScript (it errors on the real blank
  // destination).
  return isScriptingRestrictedUrl(url ? url : "about:blank");
}

// Fetch the packaged snapshot_injected.js source once so restricted pages can inject it over CDP
// (the scripting files: path is unavailable to them).
let snapshotSourceCache = null;
async function snapshotSourceText() {
  if (snapshotSourceCache === null) {
    snapshotSourceCache = await (await fetch(chrome.runtime.getURL("snapshot_injected.js"))).text();
  }
  return snapshotSourceCache;
}

// Evaluate `expression` in the MAIN (default) world of the given frame. Frame 0 (top) uses the
// default execution context; sub-frames resolve their context via Runtime.enable/executionContexts.
// Returns the raw CDP response (caller reads .exceptionDetails / .result.value).
async function cdpEvalInFrame(tab, frameId, expression, opts) {
  await attachDebugger(tab.id);
  if (!frameId || frameId === 0) {
    return cdp(tab.id, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: false, ...(opts || {}) });
  }
  await cdp(tab.id, "Runtime.enable", {}).catch(() => {});
  const { contexts = [] } = await cdp(tab.id, "Runtime.executionContexts", {}).catch(() => ({}));
  const ctx = (contexts || []).find(
    (c) => c.auxData && String(c.auxData.frameId) === String(frameId) && (c.auxData.type === "default" || c.auxData.type === undefined),
  );
  return cdp(tab.id, "Runtime.evaluate", {
    expression, returnByValue: true, awaitPromise: true, userGesture: false,
    ...(ctx && typeof ctx.id === "number" ? { contextId: ctx.id } : {}),
    ...(opts || {}),
  });
}

// Wrap a snapshot invocation so its outcome serializes as { ok, value } | { ok, error }, matching
// the func-form wrapper used by scripting.executeScript and preserving the evicted-uid / nearUid
// surfacing that the executeScript path applies to the returned snapshot.
function cdpSnapshotInvoke() {
  return `(async()=>{try{const snapshotPage=globalThis.__piChromeSnapshotPage;if(typeof snapshotPage!=="function")throw new Error("snapshot_injected.js did not install __piChromeSnapshotPage");const invocationArgs=__piArgs;const value=await snapshotPage(...invocationArgs);if(value&&typeof value==="object"){const pageState=globalThis.__PI_CHROME_STATE__;if(pageState&&Array.isArray(pageState.evictedUids)&&pageState.evictedUids.length){if(!value.summary)value.summary={};value.summary.evictedUids=pageState.evictedUids.slice(-20);}if(Array.isArray(invocationArgs)&&typeof invocationArgs[3]==="string"){const resolved=pageState&&pageState.elements?pageState.elements[invocationArgs[3]]:null;if(!resolved||!resolved.isConnected){if(!value.filter)value.filter={};value.filter.nearUidResolved=false;}}}return {ok:true,value};}catch(error){return {ok:false,error:error&&error.stack?String(error.stack):String(error&&error.message||error)};}})()`;
}

function cdpInspectInvoke() {
  return `(async()=>{try{const inspectTarget=globalThis.__piChromeInspectTarget;if(typeof inspectTarget!=="function")throw new Error("snapshot_injected.js did not install __piChromeInspectTarget");return {ok:true,value:await inspectTarget(...__piArgs)};}catch(error){return {ok:false,error:error&&error.stack?String(error.stack):String(error&&error.message||error)};}})()`;
}

// Normalize a CDP invoke response into the same { value } | { error } | { missingGlobal } shape that
// unpackFrameInvoke produces, so the snapshot/inspect callers share one re-inject-on-missing path.
function unpackCdpInvoke(res, fallbackError) {
  if (res && res.exceptionDetails) {
    return { missingGlobal: /did not install/.test(cdpExceptionText(res.exceptionDetails)), error: `${fallbackError}: ${cdpExceptionText(res.exceptionDetails) || "unknown"}` };
  }
  const envelope = res && res.result && res.result.value;
  if (envelope && envelope.ok === false) return { missingGlobal: /did not install/.test(String(envelope.error)), error: envelope.error || fallbackError };
  if (envelope && envelope.ok === true) return { value: envelope.value };
  return { error: fallbackError };
}

function cdpIsSyntaxError(details) {
  if (!details) return false;
  const className = String(details.exception?.className || "");
  return className === "SyntaxError" || /SyntaxError/.test(cdpExceptionText(details));
}

// Resolve target -> {x, y, rect} in TOP-LEVEL viewport coords by running tiny script in tab.
// CDP Input.dispatchMouseEvent/TouchEvent/mouseWheel take coordinates relative to the TOP
// frame's viewport, while getBoundingClientRect inside a sub-frame is relative to that frame's
// own viewport — so frame-local coords must be translated before dispatching (subframe-coords).
async function resolveTargetInTab(tabId, params) {
  // Paused-page rail (M0): synthetic input dispatched to a Debugger.paused page hangs — the
  // frozen main thread never handles the injected target script or the CDP input. Auto-resume
  // first and surface the pause in the returned resolution object.
  const pauseNote = await ensurePageUsable(tabId, "input");
  // A uid from a merged sub-frame snapshot carries an "el-f<frameId>-<n>" prefix; resolve the
  // target inside the owning frame so selectors/uid lookups run against the right document.
  const frameUid = params.uid ? parseFrameUid(params.uid) : null;
  const frameId = frameUid ? frameUid.frameId : 0;
  const localUid = frameUid ? frameUid.localUid : (params.uid ?? null);
  const results = await executeScriptTimed({
    target: { tabId, frameIds: [frameId] },
    world: "MAIN",
    func: (selector, uid, x, y) => {
      const state = window.__PI_CHROME_STATE__;
      let el = null;
      if (uid) {
        el = state && state.elements ? state.elements[uid] : null;
        if (!el || !el.isConnected) return { found: false, staleUid: true, reason: `snapshot uid ${uid} is stale; refresh chrome_snapshot`, url: location.href };
      } else if (selector) {
        el = document.querySelector(selector);
      }
      if (el) {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, rect: { left: r.left, top: r.top, width: r.width, height: r.height }, tag: el.tagName, found: true };
      }
      if (typeof x === "number" && typeof y === "number") return { x, y, rect: null, tag: null, found: true };
      return { found: false };
    },
    args: [params.selector ?? null, localUid, params.x ?? null, params.y ?? null],
  }, `resolve input target in tab ${tabId} frame ${frameId}`);
  const v = results?.[0]?.result;
  if (v?.staleUid) throw new Error(v.reason || "snapshot uid is stale; refresh chrome_snapshot");
  if (!v || !v.found) throw new Error("Could not resolve target element for Chrome input");
  if (frameId > 0) {
    // Translate the sub-frame's viewport-local coordinates into top-level viewport coordinates
    // so CDP input lands on the right element (a frame-local rect is meaningless to the top
    // frame's input dispatcher).
    const offset =
      (await frameOffsetViaPageWalk(tabId, frameId)) ||
      (await frameOffsetViaCDP(tabId, frameId).catch(() => null));
    if (offset && typeof offset.dx === "number" && typeof offset.dy === "number") {
      v.x += offset.dx;
      v.y += offset.dy;
      if (v.rect) {
        v.rect.left += offset.dx;
        v.rect.top += offset.dy;
      }
      v.frameOffset = { dx: offset.dx, dy: offset.dy, method: offset.method || "page-walk" };
    }
  }
  if (pauseNote && v && typeof v === "object") v.pausedAutoResumed = pauseNote;
  return v;
}

// Same-origin sub-frame -> top viewport offset by walking the window.frameElement chain. Each
// frame's content-box origin is its iframe element's border-box origin + border widths, summed
// up to the top window. Cross-origin frames hide frameElement (returns null), so the walk
// reports crossOrigin and the caller falls back to the CDP DOM.getBoxModel path.
async function frameOffsetViaPageWalk(tabId, frameId) {
  const results = await executeScriptTimed({
    target: { tabId, frameIds: [frameId] },
    world: "MAIN",
    func: () => {
      let dx = 0, dy = 0;
      let w = window;
      while (w && w !== window.top) {
        const fe = w.frameElement;
        if (!fe || typeof fe.getBoundingClientRect !== "function") return { crossOrigin: true };
        const r = fe.getBoundingClientRect();
        const cs = getComputedStyle(fe);
        // Border-box -> content-box: the frame's own viewport starts inside the iframe border.
        dx += r.left + (parseFloat(cs.borderLeftWidth) || 0);
        dy += r.top + (parseFloat(cs.borderTopWidth) || 0);
        w = w.parent;
      }
      return { dx, dy, crossOrigin: false, nested: w !== window.top };
    },
  }, `translate subframe offset for tab ${tabId} frame ${frameId}`);
  const v = results?.[0]?.result;
  if (v && !v.crossOrigin && typeof v.dx === "number" && typeof v.dy === "number") return v;
  return null;
}

// Cross-origin (OOPIF) and nested-chain fallback: resolve the frame's owner element from the
// TOP frame via CDP DOM.getFrameOwner and read its content-box origin (the frame's viewport
// origin in top-frame CSS pixels) from DOM.getBoxModel. Works uniformly for same-origin frames
// too; the page-walk is just cheaper when it applies.
async function frameOffsetViaCDP(tabId, frameId) {
  await cdp(tabId, "DOM.enable", {}).catch(() => undefined);
  const owner = await cdp(tabId, "DOM.getFrameOwner", { frameId });
  if (!owner || typeof owner.nodeId !== "number") throw new Error(`DOM.getFrameOwner returned no owner for frame ${frameId}`);
  const box = await cdp(tabId, "DOM.getBoxModel", { nodeId: owner.nodeId });
  if (!box || !box.model || !Array.isArray(box.model.content) || box.model.content.length < 2) {
    throw new Error(`DOM.getBoxModel returned no content box for frame ${frameId}`);
  }
  // model.content = [x1,y1, x2,y1, x2,y2, x1,y2] in top-frame CSS pixels.
  return { dx: box.model.content[0], dy: box.model.content[1], method: "cdp-box-model" };
}

function pickInsideRect(rect) {
  if (!rect) return null;
  const insetX = Math.min(rect.width * 0.35, Math.max(2, rect.width / 2 - 1));
  const insetY = Math.min(rect.height * 0.35, Math.max(2, rect.height / 2 - 1));
  return {
    x: rect.left + rect.width / 2 + rng(-insetX, insetX),
    y: rect.top + rect.height / 2 + rng(-insetY, insetY),
  };
}

async function cdpMoveTo(tabId, x, y) {
  const entry = attachedTabs.get(tabId);
  const startX = entry?.pointer?.x ?? Math.max(20, Math.min(400, x - 200));
  const startY = entry?.pointer?.y ?? Math.max(20, Math.min(400, y - 200));
  const n = Math.max(18, Math.min(42, Math.round(Math.hypot(x - startX, y - startY) / 18)));
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    const ease = t * t * (3 - 2 * t);
    const wobble = Math.sin(t * Math.PI) * 8;
    const px = startX + (x - startX) * ease + rng(-wobble, wobble);
    const py = startY + (y - startY) * ease + rng(-wobble, wobble);
    await cdp(tabId, "Input.dispatchMouseEvent", {
      type: "mouseMoved", x: px, y: py, button: "none", buttons: 0, pointerType: "mouse",
    });
    await sleep(rng(5, 16));
  }
  if (entry) entry.pointer = { x, y };
}

function cdpModifiersFor(mods) {
  let m = 0;
  if (mods?.altKey) m |= 1;
  if (mods?.ctrlKey) m |= 2;
  if (mods?.metaKey) m |= 4;
  if (mods?.shiftKey) m |= 8;
  return m;
}

// Resolve a single printable character to { code, keyCode, needShift } on a US layout.
// Self-contained (maps defined inline) so it can be serialized into the page via
// HELPER_FUNCS for the DOM-event fallback as well as used by the CDP path.
// Using charCodeAt() for punctuation is wrong: e.g. "." is charCode 46 which collides
// with VK_DELETE, "-" is 45 (VK_INSERT), so app keydown handlers misfire and drop input.
function usKeyLayoutForChar(ch) {
  const PUNCT = {
    "`": { code: "Backquote", keyCode: 192 }, "~": { code: "Backquote", keyCode: 192, shift: true },
    "-": { code: "Minus", keyCode: 189 }, "_": { code: "Minus", keyCode: 189, shift: true },
    "=": { code: "Equal", keyCode: 187 }, "+": { code: "Equal", keyCode: 187, shift: true },
    "[": { code: "BracketLeft", keyCode: 219 }, "{": { code: "BracketLeft", keyCode: 219, shift: true },
    "]": { code: "BracketRight", keyCode: 221 }, "}": { code: "BracketRight", keyCode: 221, shift: true },
    "\\": { code: "Backslash", keyCode: 220 }, "|": { code: "Backslash", keyCode: 220, shift: true },
    ";": { code: "Semicolon", keyCode: 186 }, ":": { code: "Semicolon", keyCode: 186, shift: true },
    "'": { code: "Quote", keyCode: 222 }, "\"": { code: "Quote", keyCode: 222, shift: true },
    ",": { code: "Comma", keyCode: 188 }, "<": { code: "Comma", keyCode: 188, shift: true },
    ".": { code: "Period", keyCode: 190 }, ">": { code: "Period", keyCode: 190, shift: true },
    "/": { code: "Slash", keyCode: 191 }, "?": { code: "Slash", keyCode: 191, shift: true },
    " ": { code: "Space", keyCode: 32 },
  };
  // Shifted digit symbols share the digit's physical code + keyCode.
  const SHIFT_DIGIT = { ")": "0", "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9" };
  if (/^[a-z]$/.test(ch)) return { code: `Key${ch.toUpperCase()}`, keyCode: ch.toUpperCase().charCodeAt(0), needShift: false };
  if (/^[A-Z]$/.test(ch)) return { code: `Key${ch}`, keyCode: ch.charCodeAt(0), needShift: true };
  if (/^[0-9]$/.test(ch)) return { code: `Digit${ch}`, keyCode: ch.charCodeAt(0), needShift: false };
  if (SHIFT_DIGIT[ch]) { const d = SHIFT_DIGIT[ch]; return { code: `Digit${d}`, keyCode: d.charCodeAt(0), needShift: true }; }
  const p = PUNCT[ch];
  if (p) return { code: p.code, keyCode: p.keyCode, needShift: !!p.shift };
  // Unknown char (e.g. unicode): keep text-driven insertion, avoid bogus keyCode collisions.
  return { code: ch, keyCode: 0, needShift: false };
}

function cdpKeyInfo(key, shifted) {
  // Map common keys to CDP key event init fields. Returns { code, key, windowsVirtualKeyCode, text }.
  const SPECIAL = {
    Enter: { code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
    Tab: { code: "Tab", windowsVirtualKeyCode: 9, text: "\t" },
    Backspace: { code: "Backspace", windowsVirtualKeyCode: 8, text: "" },
    Delete: { code: "Delete", windowsVirtualKeyCode: 46, text: "" },
    Escape: { code: "Escape", windowsVirtualKeyCode: 27, text: "" },
    ArrowLeft: { code: "ArrowLeft", windowsVirtualKeyCode: 37, text: "" },
    ArrowUp: { code: "ArrowUp", windowsVirtualKeyCode: 38, text: "" },
    ArrowRight: { code: "ArrowRight", windowsVirtualKeyCode: 39, text: "" },
    ArrowDown: { code: "ArrowDown", windowsVirtualKeyCode: 40, text: "" },
    Shift: { code: "ShiftLeft", windowsVirtualKeyCode: 16, text: "" },
    Control: { code: "ControlLeft", windowsVirtualKeyCode: 17, text: "" },
    Alt: { code: "AltLeft", windowsVirtualKeyCode: 18, text: "" },
    Meta: { code: "MetaLeft", windowsVirtualKeyCode: 91, text: "" },
    " ": { code: "Space", windowsVirtualKeyCode: 32, text: " " },
  };
  if (SPECIAL[key]) return { key, ...SPECIAL[key] };
  if (key.length === 1) {
    const ch = key;
    const layout = usKeyLayoutForChar(ch);
    return { key: ch, code: layout.code, windowsVirtualKeyCode: layout.keyCode, text: ch };
  }
  return { key, code: key, windowsVirtualKeyCode: 0, text: "" };
}

async function cdpTypeChar(tabId, ch, delayScale) {
  const pace = typeof delayScale === "number" && Number.isFinite(delayScale) ? Math.max(0, Math.min(4, delayScale)) : 1;
  const needShift = /^[A-Z]$/.test(ch) || "~!@#$%^&*()_+{}|:\"<>?".includes(ch);
  let modifiers = 0;
  if (needShift) {
    await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyDown", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16, modifiers: 8 });
    modifiers = 8;
    await sleep(rng(8, 22) * pace);
  }
  const info = cdpKeyInfo(ch);
  await cdp(tabId, "Input.dispatchKeyEvent", {
    type: "keyDown", key: info.key, code: info.code,
    windowsVirtualKeyCode: info.windowsVirtualKeyCode, nativeVirtualKeyCode: info.windowsVirtualKeyCode,
    text: info.text, unmodifiedText: info.text, modifiers,
  });
  await sleep(rng(25, 90) * pace);
  await cdp(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp", key: info.key, code: info.code,
    windowsVirtualKeyCode: info.windowsVirtualKeyCode, modifiers,
  });
  if (needShift) {
    await sleep(rng(5, 18) * pace);
    await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16, modifiers: 0 });
  }
  await sleep(rng(35, 130) * pace);
}

// One-shot CDP text insertion (DevTools' own fast path). Fires a single beforeinput/input per
// composition — much faster than per-character key events; usable where the page accepts it.
async function cdpInsertText(tabId, text) {
  await cdp(tabId, "Input.insertText", { text });
}

// Normalize the chrome_type/chrome_fill pacing scale. 1 = current humanized pace; values below
// 1 speed typing up (0 = no sleeps); values above 1 slow it down. Clamped to [0, 4].
function typingDelayScale(params) {
  const value = params && (params.delayScale ?? params.typingSpeed);
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.min(4, value));
  return 1;
}

async function domClickFallback(tabId, params, cause) {
  // Route to the owning frame for sub-frame uids, same as resolveTargetInTab.
  const frameUid = params.uid ? parseFrameUid(params.uid) : null;
  const frameId = frameUid ? frameUid.frameId : 0;
  const localUid = frameUid ? frameUid.localUid : (params.uid ?? null);
  const results = await executeScriptTimed({
    target: { tabId, frameIds: [frameId] },
    world: "MAIN",
    func: (selector, uid, x, y) => {
      const state = window.__PI_CHROME_STATE__;
      let el = uid && state && state.elements ? state.elements[uid] : null;
      if (uid && (!el || !el.isConnected)) return { staleUid: true, reason: `snapshot uid ${uid} is stale; refresh chrome_snapshot`, url: location.href };
      if (!el && selector) el = document.querySelector(selector);
      if (!el && typeof x === "number" && typeof y === "number") el = document.elementFromPoint(x, y);
      if (!el) throw new Error(`DOM fallback target not found: ${uid || selector || `${x},${y}`}`);
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const rect = el.getBoundingClientRect();
      const eventInit = { bubbles: true, cancelable: true, view: window, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2, button: 0, buttons: 1 };
      el.dispatchEvent(new PointerEvent("pointerdown", { ...eventInit, pointerId: 1, pointerType: "mouse", isPrimary: true }));
      el.dispatchEvent(new MouseEvent("mousedown", eventInit));
      if (typeof el.focus === "function") el.focus({ preventScroll: true });
      el.dispatchEvent(new PointerEvent("pointerup", { ...eventInit, pointerId: 1, pointerType: "mouse", isPrimary: true, buttons: 0 }));
      el.dispatchEvent(new MouseEvent("mouseup", { ...eventInit, buttons: 0 }));
      el.click();
      return { tag: el.tagName, url: location.href };
    },
    args: [params.selector ?? null, localUid, params.x ?? null, params.y ?? null],
  }, `DOM click fallback in tab ${tabId} frame ${frameId}`);
  const v = results?.[0]?.result;
  if (v?.staleUid) throw new Error(v.reason || "snapshot uid is stale; refresh chrome_snapshot");
  return { input: "dom-fallback", reason: String(cause?.message || cause).slice(0, 500), tag: v?.tag };
}

async function chromeInputClick(params) {
  const tab = await getTabByParams(params);
  if (params.foreground) await bringToFront(tab, params.focusWindow);
  try {
    await attachDebugger(tab.id);
    const resolved = await resolveTargetInTab(tab.id, params);
    const point = resolved.rect ? pickInsideRect(resolved.rect) : { x: resolved.x, y: resolved.y };
    await cdpMoveTo(tab.id, point.x, point.y);
    await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", buttons: 1, clickCount: 1, pointerType: "mouse", force: 0.5 });
    await sleep(rng(45, 140));
    await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", buttons: 0, clickCount: 1, pointerType: "mouse" });
    // Reset :focus-visible if the click landed on a focusable element. CDP-driven pointer
    // focus can leave :focus-visible=true in Chromium, which trips heuristics that expect
    // Reset focus styling after pointer click when possible. Runs in the owning frame so
    // sub-frame uids (el-f<frameId>-…) reset their own document's focus.
    if (params.selector || params.uid) {
      const frameUid = params.uid ? parseFrameUid(params.uid) : null;
      const focusFrameId = frameUid ? frameUid.frameId : 0;
      const focusLocalUid = frameUid ? frameUid.localUid : (params.uid ?? null);
      await executeScriptTimed({
        target: { tabId: tab.id, frameIds: [focusFrameId] },
        world: "MAIN",
        func: (sel, uid) => {
          const state = window.__PI_CHROME_STATE__;
          let el = null;
          if (uid && state && state.elements && state.elements[uid]) el = state.elements[uid];
          else if (sel) el = document.querySelector(sel);
          if (el && typeof el.focus === "function" && el === document.activeElement) {
            try { el.blur(); el.focus({ preventScroll: true, focusVisible: false }); } catch {}
          }
        },
        args: [params.selector ?? null, focusLocalUid],
      }, `reset focus style in tab ${tab.id} frame ${focusFrameId}`).catch(() => undefined);
    }
    return { input: "chrome", x: point.x, y: point.y, tag: resolved.tag };
  } catch (error) {
    if (params.domFallback === false) throw error;
    return domClickFallback(tab.id, params, error);
  }
}

async function chromeInputHover(params) {
  const tab = await getTabByParams(params);
  if (params.foreground) await bringToFront(tab, params.focusWindow);
  await attachDebugger(tab.id);
  const resolved = await resolveTargetInTab(tab.id, params);
  const point = resolved.rect ? pickInsideRect(resolved.rect) : { x: resolved.x, y: resolved.y };
  await cdpMoveTo(tab.id, point.x, point.y);
  await sleep(rng(80, 220));
  return { input: "chrome", x: point.x, y: point.y, tag: resolved.tag };
}

async function chromeInputKey(params) {
  const tab = await getTabByParams(params);
  if (params.foreground) await bringToFront(tab, params.focusWindow);
  await attachDebugger(tab.id);
  const key = String(params.key || "");
  if (!key) throw new Error("chrome.key: missing key");
  const mods = params.modifiers || {};
  const modBits = cdpModifiersFor(mods);
  // Press modifiers in standard order, then key, then release in reverse.
  const modOrder = [];
  if (mods.metaKey) modOrder.push({ key: "Meta", code: "MetaLeft", vk: 91 });
  if (mods.ctrlKey) modOrder.push({ key: "Control", code: "ControlLeft", vk: 17 });
  if (mods.altKey) modOrder.push({ key: "Alt", code: "AltLeft", vk: 18 });
  if (mods.shiftKey) modOrder.push({ key: "Shift", code: "ShiftLeft", vk: 16 });
  for (const m of modOrder) {
    await cdp(tab.id, "Input.dispatchKeyEvent", { type: "keyDown", key: m.key, code: m.code, windowsVirtualKeyCode: m.vk, modifiers: modBits });
    await sleep(rng(6, 18));
  }
  const info = cdpKeyInfo(key);
  // When modifiers are active, browsers usually emit "rawKeyDown" (no text) so chords like Cmd+V don't insert the literal char.
  const downType = modBits ? "rawKeyDown" : "keyDown";
  await cdp(tab.id, "Input.dispatchKeyEvent", {
    type: downType, key: info.key, code: info.code,
    windowsVirtualKeyCode: info.windowsVirtualKeyCode, nativeVirtualKeyCode: info.windowsVirtualKeyCode,
    text: modBits ? "" : info.text, unmodifiedText: modBits ? "" : info.text, modifiers: modBits,
  });
  await sleep(rng(25, 90));
  await cdp(tab.id, "Input.dispatchKeyEvent", {
    type: "keyUp", key: info.key, code: info.code,
    windowsVirtualKeyCode: info.windowsVirtualKeyCode, modifiers: modBits,
  });
  for (const m of modOrder.reverse()) {
    await sleep(rng(5, 18));
    await cdp(tab.id, "Input.dispatchKeyEvent", { type: "keyUp", key: m.key, code: m.code, windowsVirtualKeyCode: m.vk, modifiers: 0 });
  }
  return { input: "chrome", key: info.key, modifiers: mods };
}

async function chromeInputType(params) {
  const tab = await getTabByParams(params);
  if (params.foreground) await bringToFront(tab, params.focusWindow);
  await attachDebugger(tab.id);
  if (params.selector || params.uid) {
    // Focus target by clicking it first.
    const resolved = await resolveTargetInTab(tab.id, params);
    const point = resolved.rect ? pickInsideRect(resolved.rect) : { x: resolved.x, y: resolved.y };
    await cdpMoveTo(tab.id, point.x, point.y);
    await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", buttons: 1, clickCount: 1, pointerType: "mouse", force: 0.5 });
    await sleep(rng(45, 110));
    await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", buttons: 0, clickCount: 1, pointerType: "mouse" });
    await sleep(rng(50, 120));
  }
  const text = String(params.text || "");
  const delayScale = typingDelayScale(params);
  if (text) {
    if (params.insertText === true) {
      // Whole-string fast path (one CDP Input.insertText) for pages that accept it.
      await cdpInsertText(tab.id, text);
    } else {
      for (const ch of Array.from(text)) await cdpTypeChar(tab.id, ch, delayScale);
    }
  }
  if (params.pressEnter) {
    // One proper Enter only — a preceding '\r' text insertion caused a double Enter/newline and
    // double form submission (double-enter).
    await chromeInputKey({ ...params, key: "Enter" });
  }
  return { input: "chrome", length: text.length, pacing: delayScale };
}

async function domFillFallback(tabId, params, cause) {
  if (!(params.selector || params.uid)) throw cause;
  // Route to the owning frame for sub-frame uids, same as domClickFallback / resolveTargetInTab.
  const frameUid = params.uid ? parseFrameUid(params.uid) : null;
  const frameId = frameUid ? frameUid.frameId : 0;
  const localUid = frameUid ? frameUid.localUid : (params.uid ?? null);
  const results = await executeScriptTimed({
    target: { tabId, frameIds: [frameId] },
    world: "MAIN",
    func: async (selector, uid, text, submit) => {
      const state = window.__PI_CHROME_STATE__;
      let el = uid && state && state.elements ? state.elements[uid] : null;
      if (uid && (!el || !el.isConnected)) return { staleUid: true, reason: `snapshot uid ${uid} is stale; refresh chrome_snapshot`, url: location.href };
      if (!el && selector) el = document.querySelector(selector);
      if (!el) throw new Error(`DOM fallback target not found: ${uid || selector}`);
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      if (typeof el.focus === "function") el.focus({ preventScroll: true });
      const value = String(text ?? "");
      if ("value" in el) {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(el, value);
        else el.value = value;
      } else if (el.isContentEditable) {
        el.textContent = value;
      } else {
        throw new Error(`DOM fallback target is not fillable: <${el.tagName.toLowerCase()}>`);
      }
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      if (submit) {
        const form = el.closest("form");
        if (form) form.requestSubmit ? form.requestSubmit() : form.submit();
        else document.querySelector("button,[type=submit]")?.click();
      }
      return { valueMatches: "value" in el ? el.value === value : el.textContent === value, tag: el.tagName, url: location.href };
    },
    args: [params.selector ?? null, localUid, params.text ?? "", params.submit === true],
  }, `DOM fill fallback in tab ${tabId} frame ${frameId}`);
  const v = results?.[0]?.result;
  if (v?.staleUid) throw new Error(v.reason || "snapshot uid is stale; refresh chrome_snapshot");
  return { input: "dom-fallback", length: String(params.text || "").length, valueMatches: v?.valueMatches, reason: String(cause?.message || cause).slice(0, 500), tag: v?.tag };
}

// Core fill sequence for one already-resolved field: focus via triple-click, clear, type text.
// Shared by chromeInputFill (single field) and chromeFillForm (batched fields) so batch fills
// behave exactly like single fills. Returns the outcome shape of chrome_fill.
async function fillAtPoint(tabId, fieldParams, resolved) {
  const point = resolved.rect ? pickInsideRect(resolved.rect) : { x: resolved.x, y: resolved.y };
  await cdpMoveTo(tabId, point.x, point.y);
  // Triple-click selects all in input fields.
  for (let i = 1; i <= 3; i++) {
    await cdp(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", buttons: 1, clickCount: i, pointerType: "mouse", force: 0.5 });
    await sleep(rng(20, 60));
    await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", buttons: 0, clickCount: i, pointerType: "mouse" });
    await sleep(rng(20, 60));
  }
  // Delete selection.
  await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyDown", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 });
  await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 });
  await sleep(rng(20, 60));
  const text = String(fieldParams.text || "");
  const delayScale = typingDelayScale(fieldParams);
  if (text) {
    if (fieldParams.insertText === true) {
      await cdpInsertText(tabId, text);
    } else {
      for (const ch of Array.from(text)) await cdpTypeChar(tabId, ch, delayScale);
    }
  }
  return { input: "chrome", length: text.length, pacing: delayScale };
}

async function chromeInputFill(params) {
  const tab = await getTabByParams(params);
  if (params.foreground) await bringToFront(tab, params.focusWindow);
  try {
    await attachDebugger(tab.id);
    if (!(params.selector || params.uid)) throw new Error("chrome.fill: selector or uid required");
    const resolved = await resolveTargetInTab(tab.id, params);
    const outcome = await fillAtPoint(tab.id, params, resolved);
    if (params.submit) await chromeInputKey({ ...params, key: "Enter" });
    return outcome;
  } catch (error) {
    if (params.domFallback === false) throw error;
    return domFillFallback(tab.id, params, error);
  }
}

// Read back the filled value of one field (MAIN world, CSP-safe via scripting.executeScript).
// Best-effort verification for the batched chrome_fill_form path: returns null when the element
// is stale (it may have been re-rendered by a framework between fill and verify).
async function verifyFieldValue(tabId, field) {
  const frameUid = field.uid ? parseFrameUid(field.uid) : null;
  const frameId = frameUid ? frameUid.frameId : 0;
  const localUid = frameUid ? frameUid.localUid : (field.uid ?? null);
  const results = await executeScriptTimed({
    target: { tabId, frameIds: [frameId] },
    world: "MAIN",
    func: (selector, uid, expected) => {
      const state = window.__PI_CHROME_STATE__;
      let el = uid && state && state.elements ? state.elements[uid] : null;
      if (uid && (!el || !el.isConnected)) return { stale: true };
      if (!el && selector) el = document.querySelector(selector);
      if (!el) return { stale: true };
      const actual = "value" in el ? el.value : (el.isContentEditable ? el.textContent : "");
      return { actual: String(actual ?? ""), expected: String(expected ?? "") };
    },
    args: [field.selector ?? null, localUid, field.text],
  }, `verify filled value in tab ${tabId} frame ${frameId}`);
  const v = results?.[0]?.result;
  if (!v || v.stale) return null;
  return { verified: v.actual === v.expected, actual: v.actual };
}

// Batch form fill: fills many fields in ONE bridge call. Target resolution runs in parallel
// (read-only), then each field is filled SEQUENTIALLY through the same CDP input path as
// chrome_fill (concurrent CDP input on one tab would race focus and interleave keystrokes).
// Per-field outcomes include the chrome_fill result plus a best-effort value verification.
async function chromeFillForm(params) {
  const tab = await getTabByParams(params);
  if (params.foreground) await bringToFront(tab, params.focusWindow);
  if (!Array.isArray(params.fields) || !params.fields.length) throw new Error("chrome_fill_form: fields[] is required");
  const fields = params.fields.map((field, index) => ({
    index,
    uid: field?.uid ?? null,
    selector: field?.selector ?? null,
    text: String(field?.text ?? ""),
    insertText: field?.insertText === true,
    delayScale: field?.delayScale,
    domFallback: field?.domFallback !== false,
  }));
  for (const field of fields) {
    if (!field.uid && !field.selector) throw new Error(`chrome_fill_form: field #${field.index} needs uid or selector`);
  }
  await attachDebugger(tab.id);
  // Resolve every target in parallel (read-only script executions never race input).
  const resolved = await Promise.all(fields.map((field) =>
    resolveTargetInTab(tab.id, { uid: field.uid, selector: field.selector })
      .catch((error) => ({ resolveError: String(error?.message || error) })),
  ));
  const results = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    const target = resolved[i];
    if (target.resolveError) {
      results.push({ index: field.index, ok: false, error: target.resolveError });
      continue;
    }
    try {
      results.push({ index: field.index, ok: true, ...(await fillAtPoint(tab.id, field, target)) });
    } catch (error) {
      if (!field.domFallback) {
        results.push({ index: field.index, ok: false, error: String(error?.message || error) });
        continue;
      }
      try {
        results.push({ index: field.index, ok: true, ...(await domFillFallback(tab.id, field, error)) });
      } catch (fallbackError) {
        results.push({ index: field.index, ok: false, error: String(fallbackError?.message || fallbackError) });
      }
    }
  }
  // Per-field verification in parallel after all fills (chrome_fill semantics kept per field).
  const verified = await Promise.all(fields.map((field, i) =>
    results[i]?.ok ? verifyFieldValue(tab.id, field).catch(() => null) : null,
  ));
  for (let i = 0; i < results.length; i++) {
    if (results[i]?.ok && verified[i]) {
      results[i].verified = verified[i].verified;
      results[i].actualValue = verified[i].actual;
    }
  }
  if (params.submit) {
    const last = fields[fields.length - 1];
    try {
      await chromeInputKey({ ...params, uid: last.uid ?? undefined, selector: last.selector ?? undefined, key: "Enter" });
    } catch {
      // Enter-in-field is best-effort; a form that needs a real submit button is the agent's call.
    }
  }
  const failed = results.filter((r) => !r.ok);
  if (failed.length) {
    throw new Error(`chrome_fill_form: ${failed.length}/${fields.length} field(s) failed: ${JSON.stringify(results)}`);
  }
  return { fields: results, count: results.length, submitted: params.submit === true };
}

async function chromeInputScroll(params) {
  const tab = await getTabByParams(params);
  if (params.foreground) await bringToFront(tab, params.focusWindow);
  await attachDebugger(tab.id);
  const resolved = (params.selector || params.uid) ? await resolveTargetInTab(tab.id, params) : { x: 100, y: 100, rect: null };
  const x = resolved.rect ? resolved.rect.left + Math.min(resolved.rect.width, 800) / 2 : resolved.x;
  const y = resolved.rect ? resolved.rect.top + Math.min(resolved.rect.height, 600) / 2 : resolved.y;
  const totalY = params.deltaY || 0, totalX = params.deltaX || 0;
  // Profile mimics a trackpad flick: short ramp-up (~15% of events), then geometric decay
  // with a ~12% drop per event. Gives momentum tail tests something to find, and the small
  // tail deltas (a handful of <20px events) put IntersectionObserver thresholds in range.
  const peak = Math.max(Math.abs(totalY), Math.abs(totalX));
  // Aim peak event ~22px so cumulative wheel approach to target seeds low-ratio IO samples.
  const PEAK_TARGET = 22;
  const w = [];
  // Build weights for an arbitrary n, then iterate to find an n where peak * (w_peak/sum) <= PEAK_TARGET.
  function build(n) {
    const arr = [];
    const peakIdx = Math.max(1, Math.floor(n * 0.15));
    for (let i = 0; i < n; i++) {
      if (i <= peakIdx) arr.push(0.5 + 0.5 * (i / peakIdx)); // 0.5 → 1.0
      else arr.push(Math.pow(0.88, i - peakIdx));            // ~12% drop per step
    }
    return arr;
  }
  let n = Math.max(12, params.steps || 24);
  for (let attempt = 0; attempt < 8; attempt++) {
    const arr = build(n);
    const s = arr.reduce((a, b) => a + b, 0);
    const peakStep = peak * (Math.max(...arr) / s);
    if (peakStep <= PEAK_TARGET || n >= 240) {
      w.length = 0;
      w.push(...arr);
      break;
    }
    n = Math.ceil(n * 1.4);
  }
  if (w.length === 0) w.push(...build(n));
  const sumW = w.reduce((a, b) => a + b, 0);
  for (let i = 0; i < n; i++) {
    const dy = totalY * (w[i] / sumW), dx = totalX * (w[i] / sumW);
    await cdp(tab.id, "Input.dispatchMouseEvent", {
      type: "mouseWheel", x, y, deltaX: dx, deltaY: dy, pointerType: "mouse",
    });
    // Sleep one+ frame so IntersectionObserver / rAF samples can run between events.
    await sleep(rng(22, 48));
  }
  return { input: "chrome", deltaX: totalX, deltaY: totalY, steps: n };
}

async function chromeInputTap(params) {
  const tab = await getTabByParams(params);
  if (params.foreground) await bringToFront(tab, params.focusWindow);
  await attachDebugger(tab.id);
  const resolved = (params.selector || params.uid || (typeof params.x === "number" && typeof params.y === "number"))
    ? await resolveTargetInTab(tab.id, params)
    : null;
  if (!resolved || !resolved.found) throw new Error("chrome.tap: target not found");
  const point = resolved.rect ? pickInsideRect(resolved.rect) : { x: resolved.x, y: resolved.y };
  const tp = { x: point.x, y: point.y, radiusX: 8, radiusY: 8, rotationAngle: 0, force: 0.5, id: 1 };
  await cdp(tab.id, "Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [tp] });
  await sleep(rng(40, 110));
  await cdp(tab.id, "Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  return { input: "chrome", x: point.x, y: point.y, tag: resolved.tag };
}

async function chromeInputDrag(params) {
  const tab = await getTabByParams(params);
  if (params.foreground) await bringToFront(tab, params.focusWindow);
  await attachDebugger(tab.id);
  const from = await resolveTargetInTab(tab.id, { selector: params.fromSelector ?? null, uid: params.fromUid ?? null, x: params.fromX ?? null, y: params.fromY ?? null });
  const to = await resolveTargetInTab(tab.id, { selector: params.toSelector ?? null, uid: params.toUid ?? null, x: params.toX ?? null, y: params.toY ?? null });
  const fp = from.rect ? pickInsideRect(from.rect) : { x: from.x, y: from.y };
  const tp = to.rect ? pickInsideRect(to.rect) : { x: to.x, y: to.y };
  await cdpMoveTo(tab.id, fp.x, fp.y);
  await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mousePressed", x: fp.x, y: fp.y, button: "left", buttons: 1, clickCount: 1, pointerType: "mouse", force: 0.5 });
  await sleep(rng(60, 140));
  const steps = params.steps || 20;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const ease = t * t * (3 - 2 * t);
    const wobble = Math.sin(t * Math.PI) * 6;
    const x = fp.x + (tp.x - fp.x) * ease + rng(-wobble, wobble);
    const y = fp.y + (tp.y - fp.y) * ease + rng(-wobble, wobble);
    await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1, pointerType: "mouse" });
    await sleep(rng(10, 26));
  }
  await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseReleased", x: tp.x, y: tp.y, button: "left", buttons: 0, clickCount: 1, pointerType: "mouse" });
  return { input: "chrome", from: fp, to: tp, steps };
}

async function chromeInputUpload(params) {
  const tab = await getTabByParams(params);
  if (params.foreground) await bringToFront(tab, params.focusWindow);
  await attachDebugger(tab.id);
  if (!(params.selector || params.uid)) throw new Error("chrome.upload: selector or uid required");
  const paths = Array.isArray(params.paths) ? params.paths.map(String) : [];
  if (!paths.length) throw new Error("chrome.upload: no file paths provided");
  // Sub-frame uids (el-f<frameId>-<n>) must resolve the <input type=file> inside the owning
  // frame; the top-frame Runtime.evaluate path can only see the top document (fill-frame audit).
  const frameUid = params.uid ? parseFrameUid(params.uid) : null;
  const frameId = frameUid ? frameUid.frameId : 0;
  const localUid = frameUid ? frameUid.localUid : (params.uid ?? null);
  const { objectId, nodeId } = frameId > 0
    ? await resolveFileInputInFrame(tab.id, frameId, params.selector ?? null, localUid)
    : await resolveFileInputTopFrame(tab.id, params.selector ?? null, params.uid ?? null);
  await cdp(tab.id, "DOM.setFileInputFiles", { nodeId, files: paths });
  await cdp(tab.id, "Runtime.callFunctionOn", {
    objectId,
    functionDeclaration: `function() { this.dispatchEvent(new Event("input", { bubbles: true })); this.dispatchEvent(new Event("change", { bubbles: true })); return this.files ? this.files.length : 0; }`,
    returnByValue: true,
  }).catch(() => undefined);
  await cdp(tab.id, "Runtime.releaseObject", { objectId }).catch(() => undefined);
  return { input: "chrome", uploaded: paths.map((path) => ({ path })) };
}

// Resolve a file input in the TOP frame (existing CDP path). Returns {objectId, nodeId}.
async function resolveFileInputTopFrame(tabId, selector, uid) {
  const expression = `(() => {
    const selector = ${JSON.stringify(selector ?? null)};
    const uid = ${JSON.stringify(uid ?? null)};
    const state = window.__PI_CHROME_STATE__;
    const el = uid && state && state.elements ? state.elements[uid] : (selector ? document.querySelector(selector) : null);
    if (!el || el.tagName !== "INPUT" || el.type !== "file") throw new Error("Target must be <input type=file>");
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    return el;
  })()`;
  const evaluated = await cdp(tabId, "Runtime.evaluate", { expression, objectGroup: "pi-chrome-upload", includeCommandLineAPI: false, returnByValue: false, userGesture: true });
  if (evaluated.exceptionDetails) throw new Error(evaluated.exceptionDetails.text || "Could not resolve file input");
  const objectId = evaluated.result?.objectId;
  if (!objectId) throw new Error("Could not resolve file input object");
  await cdp(tabId, "DOM.enable", {}).catch(() => undefined);
  const requested = await cdp(tabId, "DOM.requestNode", { objectId });
  if (!requested.nodeId) throw new Error("Could not resolve file input node");
  return { objectId, nodeId: requested.nodeId };
}

// Resolve a file input inside a same-origin SUB-frame: DOM.getFrameOwner gives the iframe's
// owner node, resolveNode hands us the element, and callFunctionOn on its contentDocument finds
// the input in the frame's own main world (where the frame's __PI_CHROME_STATE__ lives).
// Cross-origin (OOPIF) frames cannot expose contentDocument to the top frame — surface a clear
// error instead of silently resolving against the wrong document.
async function resolveFileInputInFrame(tabId, frameId, selector, localUid) {
  await cdp(tabId, "DOM.enable", {}).catch(() => undefined);
  const owner = await cdp(tabId, "DOM.getFrameOwner", { frameId });
  if (!owner || typeof owner.nodeId !== "number") throw new Error("Could not resolve the sub-frame's owner element");
  const ownerObj = await cdp(tabId, "DOM.resolveNode", { nodeId: owner.nodeId });
  if (!ownerObj?.object?.objectId) throw new Error("Could not resolve the sub-frame's document");
  const found = await cdp(tabId, "Runtime.callFunctionOn", {
    objectId: ownerObj.object.objectId,
    functionDeclaration: `function(selector, uid) {
      const doc = this.contentDocument;
      if (!doc) return null;
      const state = doc.defaultView && doc.defaultView.__PI_CHROME_STATE__;
      let el = uid && state && state.elements ? state.elements[uid] : null;
      if (!el && selector) el = doc.querySelector(selector);
      if (el && el.tagName === "INPUT" && el.type === "file") {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        return el;
      }
      return null;
    }`,
    arguments: [{ value: selector }, { value: localUid }],
    returnByValue: false,
  });
  await cdp(tabId, "Runtime.releaseObject", { objectId: ownerObj.object.objectId }).catch(() => undefined);
  if (found.exceptionDetails) throw new Error(`Could not resolve file input in sub-frame: ${found.exceptionDetails.text || "evaluation failed"}`);
  const objectId = found.result?.objectId;
  if (!objectId) throw new Error("File input not found in sub-frame (cross-origin frames cannot be reached for file upload)");
  const requested = await cdp(tabId, "DOM.requestNode", { objectId });
  if (!requested.nodeId) throw new Error("Could not resolve file input node in sub-frame");
  return { objectId, nodeId: requested.nodeId };
}

// =================== M0: generic uid/selector -> CDP nodeId resolver ===================
// nodeIds are document-scoped and invalidated by navigation, so they are NEVER cached across
// messages: every command re-resolves through Runtime.evaluate (top frame) or DOM.getFrameOwner
// (sub-frame uid) + DOM.requestNode. A stale uid (element removed from the DOM since the
// snapshot) surfaces a clear "take a fresh snapshot" error instead of a confusing CDP failure.
//
// Returns { objectId, nodeId, frameId }. Callers MUST Runtime.releaseObject the objectId when
// they no longer need the remote reference (risk #6 remote-object leaks).
async function resolveCdpNode(tabId, params, opts = {}) {
  const selector = params && params.selector !== undefined ? params.selector : null;
  const uid = params && params.uid !== undefined ? params.uid : null;
  const frameUid = uid ? parseFrameUid(uid) : null;
  const frameId = frameUid ? frameUid.frameId : (opts.frameId || 0);
  const localUid = frameUid ? frameUid.localUid : uid;
  const { objectId } = frameId > 0
    ? await resolveNodeInFrame(tabId, frameId, selector, localUid)
    : await resolveNodeTopFrame(tabId, selector, localUid);
  if (!objectId) throw new Error("Element not found in the live document");
  await cdp(tabId, "DOM.enable", {}).catch(() => undefined);
  const requested = await cdp(tabId, "DOM.requestNode", { objectId });
  if (!requested.nodeId) throw new Error("Could not resolve element node (DOM.requestNode returned no nodeId)");
  return { objectId, nodeId: requested.nodeId, frameId };
}

// Top-frame resolution. Returns { objectId } or throws a fresh-snapshot error for stale uids.
async function resolveNodeTopFrame(tabId, selector, uid) {
  const expression = `(() => {
    const selector = ${JSON.stringify(selector ?? null)};
    const uid = ${JSON.stringify(uid ?? null)};
    const state = window.__PI_CHROME_STATE__;
    const el = uid && state && state.elements ? state.elements[uid] : (selector ? document.querySelector(selector) : null);
    if (!el) return "__piNotFound";
    if (!el.isConnected) return "__piStale";
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    return el;
  })()`;
  const evaluated = await cdp(tabId, "Runtime.evaluate", {
    expression,
    objectGroup: NODE_RESOLVE_OBJECT_GROUP,
    includeCommandLineAPI: false,
    returnByValue: false,
    userGesture: false,
  });
  if (evaluated.exceptionDetails) throw new Error(`Could not resolve element: ${evaluated.exceptionDetails.text || "evaluation failed"}`);
  const result = evaluated.result;
  if (result && result.value === "__piStale") {
    throw new Error(`Snapshot uid ${uid} refers to an element that is no longer connected to the document — take a fresh chrome_snapshot and retry.`);
  }
  if (result && result.value === "__piNotFound" || !result || !result.objectId) {
    const reason = uid ? `snapshot uid ${uid}` : `selector ${selector}`;
    throw new Error(`No element found in the live document for ${reason} — take a fresh chrome_snapshot or check the selector.`);
  }
  return { objectId: result.objectId };
}

// Sub-frame (same-origin) resolution via DOM.getFrameOwner -> contentDocument. Cross-origin
// (OOPIF) frames cannot expose contentDocument to the top frame — surface a clear error instead
// of silently resolving against the wrong document (risk #7 OOPIF routing).
async function resolveNodeInFrame(tabId, frameId, selector, localUid) {
  await cdp(tabId, "DOM.enable", {}).catch(() => undefined);
  const owner = await cdp(tabId, "DOM.getFrameOwner", { frameId });
  if (!owner || typeof owner.nodeId !== "number") {
    throw new Error("Could not resolve the sub-frame's owner element (the frame may have navigated away)");
  }
  const ownerObj = await cdp(tabId, "DOM.resolveNode", { nodeId: owner.nodeId });
  if (!ownerObj?.object?.objectId) throw new Error("Could not resolve the sub-frame's document");
  const found = await cdp(tabId, "Runtime.callFunctionOn", {
    objectId: ownerObj.object.objectId,
    functionDeclaration: `function(selector, uid) {
      const doc = this.contentDocument;
      if (!doc) return "__piNotFound";
      const state = doc.defaultView && doc.defaultView.__PI_CHROME_STATE__;
      let el = uid && state && state.elements ? state.elements[uid] : null;
      if (!el && selector) el = doc.querySelector(selector);
      if (!el) return "__piNotFound";
      if (!el.isConnected) return "__piStale";
      try { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); } catch {}
      return el;
    }`,
    arguments: [{ value: selector }, { value: localUid }],
    returnByValue: false,
  });
  await cdp(tabId, "Runtime.releaseObject", { objectId: ownerObj.object.objectId }).catch(() => undefined);
  if (found.exceptionDetails) throw new Error(`Could not resolve element in sub-frame: ${found.exceptionDetails.text || "evaluation failed"}`);
  const result = found.result;
  if (result && result.value === "__piStale") {
    throw new Error(`Snapshot uid ${localUid} refers to an element that is no longer connected in frame ${frameId} — take a fresh chrome_snapshot and retry.`);
  }
  if ((result && result.value === "__piNotFound") || !result || !result.objectId) {
    const reason = localUid ? `snapshot uid ${localUid}` : `selector ${selector}`;
    throw new Error(`No element found in frame ${frameId} for ${reason} — cross-origin (OOPIF) frames cannot be reached for DOM resolution.`);
  }
  return { objectId: result.objectId };
}
// ===============================================================

// --- bridge polling state ---
// reloadIntent: version-skew detected; the reload is DEFERRED until the /next payload already
//   served in this response has been fully consumed (version-reload-drop).
let reloadIntent = false;
// lastBridgeActivity: last time a real session contact happened (command handled, orphan
//   served, heartbeat posted). NOT bumped by empty /next polls, so an idle extension stops
//   polling and heartbeating and the MV3 worker can suspend.
let lastBridgeActivity = Date.now();
// consecutivePollFailures: bridge-down probe counter for exponential backoff + stop (poll-backoff).
let consecutivePollFailures = 0;

function armKeepaliveAlarm() {
  chrome.alarms.create("pi-bridge-keepalive", { periodInMinutes: 0.5 });
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.action.setBadgeText({ text: "pi" });
  chrome.action.setBadgeBackgroundColor({ color: "#4f46e5" });
  armKeepaliveAlarm();
  void pollLoop();
  void sendHeartbeat();
});

chrome.runtime.onStartup.addListener(() => {
  armKeepaliveAlarm();
  void pollLoop();
  void sendHeartbeat();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "pi-bridge-keepalive") {
    // The alarm is the cold-wake mechanism for the pull model: it re-arms pollLoop after an
    // idle suspend or a bridge-down backoff exit. pollLoop/sendHeartbeat self-gate on session
    // activity so an idle worker does no redundant work between alarm fires.
    void pollLoop();
    void sendHeartbeat();
  }
});

chrome.action.onClicked.addListener(() => {
  armKeepaliveAlarm();
  consecutivePollFailures = 0;
  lastBridgeActivity = Date.now();
  void pollLoop();
});

armKeepaliveAlarm();
// NOTE: no 1s setInterval here — the /next while-loop + alarm already re-arm polling (sw-keepalive).

// Post liveness heartbeats for the session keys we actually know (the automationTargets this
// extension owns); fall back to the default key when nothing is owned. Skipped entirely while the
// extension is idle so a suspended worker doesn't keep dead grants alive.
async function sendHeartbeat() {
  if (automationTargets.size === 0 && Date.now() - lastBridgeActivity > HEARTBEAT_IDLE_SKIP_MS) return;
  const keys = automationTargets.size ? Array.from(automationTargets.keys()) : [DEFAULT_SESSION_KEY];
  for (const sessionKey of keys) {
    try {
      await fetch(`${BRIDGE_URL}/heartbeat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionKey }),
      });
      lastBridgeActivity = Date.now();
    } catch {
      // Best-effort liveness signaling; a down bridge is handled by pollLoop's backoff.
    }
  }
}

async function pollLoop() {
  if (polling) return;
  polling = true;
  try {
    while (true) {
      // Idle = no owned automation targets AND no session traffic for a long while. While idle we
      // still probe /next ONCE per alarm cycle with a short timeout (so a fresh command/session
      // is noticed within ~30s), then exit and let the MV3 worker suspend. An active session
      // keeps the continuous long-poll (sw-keepalive / poll-backoff).
      const idle = automationTargets.size === 0 && Date.now() - lastBridgeActivity > POLL_IDLE_EXIT_MS;
      let response;
      let idleTimer;
      try {
        if (idle) {
          const controller = new AbortController();
          idleTimer = setTimeout(() => controller.abort(), POLL_IDLE_PROBE_MS);
          response = await fetch(`${BRIDGE_URL}/next?name=${encodeURIComponent(CLIENT_NAME)}`, { cache: "no-store", signal: controller.signal });
        } else {
          response = await fetch(`${BRIDGE_URL}/next?name=${encodeURIComponent(CLIENT_NAME)}`, { cache: "no-store" });
        }
      } catch {
        if (idleTimer) clearTimeout(idleTimer);
        consecutivePollFailures++;
        if (idle) break; // idle probe aborted (nothing queued) -> suspend until the alarm re-arms.
        if (consecutivePollFailures >= POLL_MAX_CONSECUTIVE_FAILURES) break;
        await sleep(pollBackoffDelay());
        continue;
      } finally {
        if (idleTimer) clearTimeout(idleTimer);
      }
      if (!response.ok) {
        // HTTP errors (5xx etc.) count as bridge-down; retrying on a short backoff keeps the
        // loop from hot-spinning either way.
        consecutivePollFailures++;
        if (consecutivePollFailures >= POLL_MAX_CONSECUTIVE_FAILURES) break;
        await sleep(pollBackoffDelay());
        continue;
      }
      consecutivePollFailures = 0;
      const expected = response.headers.get("x-pi-chrome-version");
      const ours = chrome.runtime.getManifest().version;
      const payload = await response.json();
      const versionSkewed = !!expected && expected !== ours && isVersionOlder(ours, expected);
      if (versionSkewed) reloadIntent = true;
      if (payload.type === "command") {
        lastBridgeActivity = Date.now();
        await handleCommand(payload.command);
      } else if (payload.type === "orphan") {
        // The bridge served a delivered-but-unacked-result command that it gave up on. Never
        // re-execute; surface the warning and keep polling (the client decides whether to verify
        // page state and retry with a NEW id).
        lastBridgeActivity = Date.now();
        console.warn(`[pi-chrome] orphan: ${payload.orphan.id} may have executed`);
      } else if (idle) {
        // No command and still idle: exit so the worker can suspend; the alarm re-arms polling.
        break;
      }
      // Reload only AFTER the payload was consumed (a command served in this /next response is
      // handled to completion first), so version-skew reloads never drop a command (version-reload-drop).
      if (reloadIntent) {
        reloadIntent = false;
        console.warn(`[pi-chrome] extension v${ours} behind pi-chrome v${expected}; reloading extension`);
        try { chrome.runtime.reload(); } catch {}
        return;
      }
    }
  } catch (error) {
    await sleep(POLL_ERROR_BACKOFF_MS);
  } finally {
    polling = false;
  }
}

// Exponential backoff capped at POLL_BACKOFF_CAP_MS (2s -> 4s -> 8s -> 16s -> 30s -> 30s ...).
function pollBackoffDelay() {
  const exponent = Math.min(Math.max(consecutivePollFailures - 1, 0), 6);
  return Math.min(POLL_BACKOFF_CAP_MS, POLL_ERROR_BACKOFF_MS * Math.pow(2, exponent));
}

// =================== exactly-once executed-command journal ===================
// A delivered command that the SW acknowledged but whose result never reached the bridge (owner
// death between /next and /result) looks identical to a never-executed command. The journal
// remembers executed ids so a client retry with the SAME id is answered from the journal instead
// of re-running the side effect. Persisted in chrome.storage.session: survives SW restarts (MV3
// suspends workers at any time) and is cleared on browser restart.
//
// journal-quota: only a compact digest is persisted per entry ({id, action, ok, resultHash,
// completedAt, aborted?}) under a total byte budget with oldest-first eviction — storing FULL
// results made storage.session quota failures silently drop dedupe protection. Full results for
// replay live in a small in-memory LRU (recentResults); a retried id whose result is no longer
// retained is answered with "already executed; retry with a new id" instead of replaying stale data.
async function loadJournal() {
  try {
    const stored = await chrome.storage?.session?.get?.(JOURNAL_STORAGE_KEY);
    const saved = stored && stored[JOURNAL_STORAGE_KEY];
    return saved && typeof saved === "object" ? saved : {};
  } catch {
    return {};
  }
}

async function persistJournal(journal) {
  try {
    await chrome.storage?.session?.set?.({ [JOURNAL_STORAGE_KEY]: journal });
  } catch {
    // Ignore: losing the journal only risks a rare duplicate re-run, never a missed action.
  }
}

// Compact, bounded fingerprint of a command result (never the result itself).
function resultDigest(result) {
  let raw;
  if (typeof result === "string") raw = result;
  else { try { raw = JSON.stringify(result ?? null); } catch { raw = String(result); } }
  if (raw.length > 2000) raw = raw.slice(0, 2000);
  let h = 0x811c9dc5;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

function journalEntryBytes(entry) {
  try { return JSON.stringify(entry).length; } catch { return 128; }
}

// Drop entries older than the TTL, cap the map by entry count AND by total serialized bytes
// (oldest first). Called on every handleCommand so the journal never grows unbounded.
function sweepJournal(journal, now) {
  const ttlBoundary = now - JOURNAL_TTL_MS;
  for (const id of Object.keys(journal)) {
    const entry = journal[id];
    if (!entry || typeof entry.completedAt !== "number" || entry.completedAt < ttlBoundary) delete journal[id];
  }
  let ids = Object.keys(journal);
  if (ids.length > JOURNAL_MAX_ENTRIES) {
    ids = ids.sort((a, b) => (journal[a].completedAt || 0) - (journal[b].completedAt || 0));
    const excess = ids.length - JOURNAL_MAX_ENTRIES;
    for (let i = 0; i < excess; i++) delete journal[ids[i]];
  }
  ids = Object.keys(journal).sort((a, b) => (journal[a].completedAt || 0) - (journal[b].completedAt || 0));
  // Budget the FULL serialized map — entry values AND their id keys — so the persisted journal
  // cannot exceed JOURNAL_MAX_BYTES regardless of how long ids are. Each id serializes as
  // `"id":` (id.length + 3 chars) plus a comma separator (1 char); braces add 2 (conservative
  // by exactly 1 byte vs the true serialization).
  let bytes = 2;
  for (const id of ids) bytes += journalEntryBytes(journal[id]) + id.length + 4;
  while (bytes > JOURNAL_MAX_BYTES && ids.length) {
    const oldest = ids.shift();
    bytes -= journalEntryBytes(journal[oldest]) + oldest.length + 4;
    delete journal[oldest];
  }
}

// In-memory LRU of recent FULL results for dedupe replay (id -> { result, bytes, at }). Bounded by
// both entry count and total bytes; oversized results are never cached.
const recentResults = new Map();
function rememberRecentResult(id, result) {
  let bytes = 0;
  try { bytes = JSON.stringify(result ?? null).length; } catch { bytes = 4096; }
  if (bytes > RECENT_RESULT_MAX_ENTRY_BYTES) return;
  recentResults.delete(id);
  recentResults.set(id, { result, bytes, at: Date.now() });
  let total = 0;
  for (const [k, v] of recentResults) {
    total += v.bytes;
    if (total > RECENT_RESULTS_MAX_BYTES || recentResults.size > RECENT_RESULTS_MAX) recentResults.delete(k);
  }
}

// Per-command timeout: the host already sends timeoutMs on the /command wire; thread it through
// with a safety ceiling and scale it by operation cost so long commands (typing, waitFor,
// full-page screenshots) are not killed by the fixed 25s budget (command-timeout).
function computeCommandTimeout(command) {
  const wire = command?.timeoutMs;
  const base = typeof wire === "number" && Number.isFinite(wire) ? wire : COMMAND_TIMEOUT_MS;
  const clamped = Math.max(1000, Math.min(COMMAND_TIMEOUT_CEILING_MS, base));
  const params = command?.params || {};
  if ((command?.action === "page.type" || command?.action === "page.fill") && typeof params.text === "string") {
    // ~55ms/char over the humanized per-character pace plus headroom.
    return Math.min(COMMAND_TIMEOUT_CEILING_MS, clamped + params.text.length * 55 + 5000);
  }
  if (command?.action === "page.fillForm" && Array.isArray(params.fields)) {
    // Batch fills are sequential CDP input; scale by total text length and field count.
    const totalChars = params.fields.reduce((sum, field) => sum + String(field?.text || "").length, 0);
    return Math.min(COMMAND_TIMEOUT_CEILING_MS, clamped + totalChars * 55 + params.fields.length * 5000 + 8000);
  }
  if (command?.action === "page.dialog") {
    const requested = typeof params.timeoutMs === "number" ? params.timeoutMs : 10000;
    return Math.min(COMMAND_TIMEOUT_CEILING_MS, Math.max(clamped, requested + 8000));
  }
  if (command?.action === "downloads.wait") {
    const requested = typeof params.timeoutMs === "number" ? params.timeoutMs : DOWNLOAD_WAIT_DEFAULT_MS;
    return Math.min(COMMAND_TIMEOUT_CEILING_MS, Math.max(clamped, requested + 5000));
  }
  if (command?.action === "page.waitFor") {
    const requested = typeof params.timeoutMs === "number" ? params.timeoutMs : 10000;
    return Math.min(COMMAND_TIMEOUT_CEILING_MS, Math.max(clamped, requested + 10000));
  }
  return clamped;
}

// Mark a command that was interrupted (timeout or pre-reload teardown) so a same-id retry is
// warned instead of silently re-executing the side effect.
function markInterrupted(id, journal, action) {
  if (!journal[id]) journal[id] = { id, action: action || "", ok: false, aborted: true, completedAt: Date.now() };
  else journal[id].aborted = true;
  void persistJournal(journal);
}

async function handleCommand(command) {
  const id = command?.id;
  if (typeof id !== "string" || !id) {
    await postResult({ id: id ?? "", ok: false, error: "command missing id" });
    return;
  }
  const journal = await loadJournal();
  sweepJournal(journal, Date.now());
  const prior = journal[id];
  if (prior) {
    // Already executed (client retried with the same stable id after an owner-death timeout). Do
    // NOT re-run. Full results replay from the in-memory LRU; otherwise answer with a "new id"
    // hint — the persisted digest is a dedupe marker, not a replay oracle.
    await persistJournal(journal);
    if (prior.aborted) {
      await postResult({ id, ok: false, error: `Command ${id} was interrupted before it completed; it may have executed. Retry with a NEW id to re-run.`, deduplicated: true });
      return;
    }
    const recent = recentResults.get(id);
    if (recent) {
      await postResult({ id, ok: true, result: recent.result, deduplicated: true });
    } else {
      await postResult({ id, ok: false, error: `Command ${id} was already executed; its result is no longer retained. Retry with a NEW id to re-run.`, deduplicated: true });
    }
    return;
  }
  // Mark the command received BEFORE executing so the bridge's orphan sweep can tell "executed
  // but result lost" from "never picked up". Best-effort: execution proceeds even if the ack
  // fails (the /ack endpoint is idempotent).
  await postAck(id);
  lastBridgeActivity = Date.now();
  const timeoutMs = computeCommandTimeout(command);
  try {
    const result = await withTimeout(
      dispatch(command.action, command.params ?? {}),
      timeoutMs,
      command.action || "Chrome command",
      // The timeout must ACTUALLY cancel: tear down the debugger sessions (stopping in-flight
      // CDP input) and journal the id as executed-but-aborted so a same-id retry is warned
      // instead of starting a second concurrent input stream (command-timeout).
      () => { markInterrupted(id, journal, command.action || ""); detachAll(); },
    );
    journal[id] = { id, action: command.action || "", ok: true, resultHash: resultDigest(result), completedAt: Date.now() };
    // Enforce the TTL/count/byte budget against the NEW entry too — the top-of-function sweep
    // ran before it existed, and persisting past the budget would violate the journal-quota bound.
    sweepJournal(journal, Date.now());
    await persistJournal(journal);
    rememberRecentResult(id, result);
    await postResult({ id, ok: true, result });
    // extension.op reload=self: re-read the unpacked folder from disk AFTER the result is posted
    // so the bridge sees the reply and the caller's next call re-attaches automatically.
    if (command.action === "extension.op" && result && typeof result === "object" && result.reloadAfterResult === true) {
      setTimeout(() => { try { chrome.runtime.reload(); } catch {} }, 50);
    }
  } catch (error) {
    // Never journal plain failures (a retried failed command must execute again), but KEEP an
    // interrupted marker written by the timeout handler so a same-id retry is warned instead of
    // re-executing the side effect.
    if (!journal[id] || !journal[id].aborted) delete journal[id];
    await persistJournal(journal);
    await postResult({ id, ok: false, error: error?.message ?? String(error) });
  }
}

// Best-effort delivery-ack with one retry. The server treats duplicate/unknown acks as no-ops, so
// retrying cannot corrupt state — at worst the command is never marked "received" and a timeout
// reports it as "may have executed" (the safe, conservative outcome).
async function postAck(id) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(`${BRIDGE_URL}/ack`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id }),
      });
      if (response.ok) return;
    } catch {
      // Fall through to the retry (network error).
    }
    if (attempt === 0) await sleep(250);
  }
  console.warn(`[pi-chrome] ack for command ${id} failed after retry; server may treat it as never-received`);
}

// Result delivery with backoff retry. A lost /result is what turns a landed action into a phantom
// timeout (and a double side effect on client retry), so this must be more reliable than a single
// fire-and-forget POST. Retries are limited to transient failures: network errors, HTTP >= 500,
// or any non-ok fetch. A 4xx means the bridge rejected the payload — retrying cannot fix it.
async function postResult(result) {
  const RETRY_DELAYS_MS = [500, 1500, 3000];
  let lastError = null;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      const response = await fetch(`${BRIDGE_URL}/result`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(result),
      });
      if (response.ok) return;
      lastError = new Error(`HTTP ${response.status}`);
      if (response.status >= 400 && response.status < 500) break;
    } catch (error) {
      lastError = error;
    }
    if (attempt < RETRY_DELAYS_MS.length) await sleep(RETRY_DELAYS_MS[attempt]);
  }
  console.warn(`[pi-chrome] postResult failed for command ${result.id} after ${RETRY_DELAYS_MS.length} retries: ${lastError?.message ?? "unknown error"}`);
}

function isVersionOlder(a, b) {
  const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = pa[i] ?? 0, y = pb[i] ?? 0;
    if (x < y) return true;
    if (x > y) return false;
  }
  return false;
}

function cleanGroupTitle(value) {
  const text = String(value || "Pi").replace(/\s+/g, " ").trim().slice(0, 80);
  return text || "Pi";
}

function cleanGroupColor(value) {
  const color = String(value || DEFAULT_GROUP_COLOR).toLowerCase();
  return VALID_GROUP_COLORS.has(color) ? color : DEFAULT_GROUP_COLOR;
}

async function groupRecord(groupId) {
  if (typeof groupId !== "number" || groupId < 0 || !chrome.tabGroups) return null;
  const group = await chrome.tabGroups.get(groupId).catch(() => null);
  if (!group) return null;
  return {
    id: group.id,
    title: group.title || "",
    color: group.color || "",
    collapsed: Boolean(group.collapsed),
    windowId: group.windowId,
    piGroup: Boolean(group.title && PI_GROUP_RE.test(group.title)),
  };
}

// Find existing tab groups whose title matches `title` (case-insensitive).
// Same-window lookup is used when grouping an already-created tab. Any-window lookup is used before
// creating a new Pi tab so one Pi session keeps one tab group and new tabs are created in that
// group's window (Chrome tab groups cannot span windows).
async function findGroupByTitle(windowId, title) {
  if (!chrome.tabGroups) return null;
  const wanted = cleanGroupTitle(title).toLowerCase();
  const groups = await chrome.tabGroups.query({ windowId }).catch(() => []);
  const match = groups.find((g) => (g.title || "").trim().toLowerCase() === wanted);
  return match ? match.id : null;
}

async function findGroupRecordByTitle(title) {
  if (!chrome.tabGroups) return null;
  const wanted = cleanGroupTitle(title).toLowerCase();
  const groups = await chrome.tabGroups.query({}).catch(() => []);
  return groups.find((g) => (g.title || "").trim().toLowerCase() === wanted) || null;
}

// Add `tab` to a tab group, then set title/color. If the tab is ungrouped, reuse an
// existing same-title group in its window when present, otherwise create a new group.
async function groupTab(tab, title, color) {
  if (!chrome.tabGroups) throw new Error("chrome.tabGroups API unavailable; reload the extension after granting the tabGroups permission");
  if (!tab || typeof tab.id !== "number") throw new Error("No tab to group");
  const groupTitle = cleanGroupTitle(title);
  let groupId = tab.groupId;
  if (typeof groupId !== "number" || groupId < 0) {
    const existing = await findGroupByTitle(tab.windowId, groupTitle);
    groupId = existing !== null
      ? await chrome.tabs.group({ groupId: existing, tabIds: [tab.id] })
      : await chrome.tabs.group({ tabIds: [tab.id] });
  }
  await chrome.tabGroups.update(groupId, { title: groupTitle, color: cleanGroupColor(color), collapsed: false });
  const grouped = await chrome.tabs.get(tab.id);
  return { tab: await formatTab(grouped), group: await groupRecord(groupId) };
}

// =================== CDP Network-domain commands (feat-cdp-network / feat-har) ===================
// Non-destructive CDP domain enable (M0): mirrors the enableNetworkDomain policy so a slow or
// failing <domain>.enable NEVER force-detaches the attach (the cdpRaw timeout path tears down the
// session). Domain enables are idempotent, so this is safe to call after every (re)attach — every
// new CDP domain (CSS, Runtime, Debugger, Log, Fetch, ...) MUST be enabled through this helper.
async function enableCdpDomain(tabId, domain) {
  await withTimeout(new Promise((resolve, reject) => {
    chrome.debugger.sendCommand(attachedTabs.get(tabId)?.debuggee || { tabId }, `${domain}.enable`, {}, (result) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(result);
    });
  }), CDP_COMMAND_TIMEOUT_MS, `CDP ${domain}.enable`);
}

async function enableNetworkDomain(tabId) {
  return enableCdpDomain(tabId, "Network");
}

// Opt a tab into persistent CDP Network capture: attach (if needed), mark the attach as
// network-mode (the idle-detach sweep skips it), enable the Network domain, and re-apply any
// blocked-URL patterns previously set (Network.setBlockedURLs dies with the attach). M0: the
// mode registers in the keepalive registry (keepalive + persist + re-apply-on-re-attach).
async function ensureNetworkCapture(tabId) {
  const entry = await attachDebugger(tabId);
  entry.networkMode = true;
  networkModeTabs.add(tabId);
  registerMode(tabId, MODE_NETWORK);
  if (!cdpNetworkEntries.has(tabId)) cdpNetworkEntries.set(tabId, new Map());
  await enableNetworkDomain(tabId);
  const blocked = blockedUrlsPerTab.get(tabId);
  if (blocked && blocked.length) {
    await cdp(tabId, "Network.setBlockedURLs", { urls: blocked }).catch(() => undefined);
  }
  // Network.setCacheDisabled also dies with the attach — re-apply chrome_network_cache's setting.
  if (cacheDisabledPerTab.has(tabId)) {
    await cdp(tabId, "Network.setCacheDisabled", { cacheDisabled: cacheDisabledPerTab.get(tabId) === true }).catch(() => undefined);
  }
}

async function disableNetworkCapture(tabId) {
  networkModeTabs.delete(tabId);
  unregisterMode(tabId, MODE_NETWORK);
  const entry = attachedTabs.get(tabId);
  if (entry) {
    entry.networkMode = false;
    // Back to the default idle-detach model; the sweep detaches after the idle window.
    entry.detachAt = Date.now() + INPUT_IDLE_DETACH_MS;
  }
}

// Fetch one response body via the Network domain on demand (HAR export / CDP entry lookup). Uses
// the non-destructive sendCommand wrapper so a slow body must NOT force-detach the persistent
// attach; a failure just means that body is skipped. Returns { text, base64Encoded }.
async function fetchCdpResponseBody(tabId, requestId) {
  try {
    const result = await withTimeout(new Promise((resolve, reject) => {
      chrome.debugger.sendCommand(attachedTabs.get(tabId)?.debuggee || { tabId }, "Network.getResponseBody", { requestId }, (res) => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(res);
      });
    }), CDP_COMMAND_TIMEOUT_MS, `CDP Network.getResponseBody`);
    return { text: String(result && result.body !== undefined ? result.body : ""), base64Encoded: !!(result && result.base64Encoded) };
  } catch (error) {
    return { error: String(error?.message || error) };
  }
}

function isHarBodyEligible(mimeType) {
  // Skip known-binary types (images/media/fonts/streams); empty mime is attempted and capped.
  const mime = String(mimeType || "").toLowerCase();
  if (!mime || NETWORK_TEXT_MIME_RE.test(mime)) return true;
  return !/^(image\/|audio\/|video\/|font\/|application\/(octet-stream|zip|gzip|pdf))/.test(mime);
}

function capHarBody(text) {
  if (typeof text !== "string" || text.length <= CDP_NETWORK_MAX_BODY_CHARS) return text;
  return text.slice(0, CDP_NETWORK_MAX_BODY_CHARS) + `\n[truncated ${text.length - CDP_NETWORK_MAX_BODY_CHARS} chars]`;
}

function isoTime(ms) {
  return new Date(ms).toISOString();
}

// CDP Network.timing -> HAR timings (seconds in CDP, ms in HAR; -1 = unknown, as HAR allows).
function cdpTimingsToHar(cdpTiming) {
  if (!cdpTiming || typeof cdpTiming !== "object") return { blocked: -1, dns: -1, connect: -1, send: 0, wait: -1, receive: 0, ssl: -1 };
  // CDP Network.timing uses -1 (seconds) for phases that were not measured; treat those as
  // unknown instead of converting them into a bogus negative-millisecond value.
  const toMs = (v) => (typeof v === "number" && v >= 0 ? Math.round(v * 1000) : -1);
  const diffMs = (a, b) => (toMs(a) !== -1 && toMs(b) !== -1 ? Math.max(0, toMs(a) - toMs(b)) : -1);
  return {
    blocked: diffMs(cdpTiming.sendStart, cdpTiming.requestTime),
    dns: diffMs(cdpTiming.dnsEnd, cdpTiming.dnsStart),
    connect: diffMs(cdpTiming.connectEnd, cdpTiming.connectStart),
    send: diffMs(cdpTiming.sendEnd, cdpTiming.sendStart),
    wait: diffMs(cdpTiming.receiveHeadersEnd, cdpTiming.sendEnd),
    receive: diffMs(cdpTiming.receiveEnd, cdpTiming.receiveHeadersEnd),
    ssl: -1,
  };
}

function harTimingsTotal(timings) {
  const keys = ["blocked", "dns", "connect", "send", "wait", "receive", "ssl"];
  let total = 0, unknown = 0;
  for (const key of keys) {
    const v = timings[key];
    if (typeof v === "number" && v >= 0) total += v;
    else unknown++;
  }
  return unknown === keys.length ? -1 : total;
}

function headersFromPairs(pairs) {
  if (!Array.isArray(pairs)) return [];
  return pairs.map(([name, value]) => ({ name: String(name), value: String(value) }));
}

// In-page fetch/XHR capture entry -> HAR entry (has response bodies; no request headers captured).
function pageEntryToHar(pe, now, includeBodies) {
  const body =
    includeBodies && pe._bodySkipped !== "budget" && typeof pe.responseBody === "string" ? pe.responseBody : undefined;
  return {
    pageref: "page_1",
    startedDateTime: isoTime(pe.startedAt || now),
    time: typeof pe.durationMs === "number" ? Math.max(0, pe.durationMs) : 0,
    request: {
      method: pe.method || "GET",
      url: pe.url || "",
      httpVersion: "",
      cookies: [],
      headers: [],
      queryString: [],
      headersSize: -1,
      bodySize: -1,
    },
    response: {
      status: typeof pe.status === "number" ? pe.status : 0,
      statusText: pe.statusText || "",
      httpVersion: "",
      cookies: [],
      headers: headersFromPairs(pe.responseHeaders),
      content: { size: body !== undefined ? body.length : -1, mimeType: pe.mimeType || "", ...(body !== undefined ? { text: body } : {}) },
      redirectURL: pe.responseUrl && pe.responseUrl !== pe.url ? pe.responseUrl : "",
      headersSize: -1,
      bodySize: body !== undefined ? body.length : -1,
      ...(pe.error !== undefined ? { _error: pe.error } : {}),
      ...(pe._bodySkipped ? { _bodySkipped: pe._bodySkipped } : {}),
    },
    cache: {},
    timings: { blocked: -1, dns: -1, connect: -1, send: 0, wait: typeof pe.durationMs === "number" ? Math.max(0, pe.durationMs) : -1, receive: 0, ssl: -1 },
    _source: "page",
    _requestId: pe.id,
    _pageUrl: pe.pageUrl,
  };
}

// CDP Network-domain entry -> HAR entry. Response bodies are attached by the caller (page-captured
// body on merge, or budgeted CDP Network.getResponseBody fetch); this builder never fetches itself
// so the export budget applies exactly once (feat-har).
async function cdpEntryToHar(tabId, ce, now, includeBodies) {
  const pageBody = includeBodies && typeof ce._pageBody === "string" ? ce._pageBody : undefined;
  const fetchedBody = includeBodies && typeof ce._fetchedBody === "string" ? ce._fetchedBody : undefined;
  const bodyText = pageBody !== undefined ? pageBody : fetchedBody;
  const content = {
    size: bodyText !== undefined ? bodyText.length : (typeof ce.encodedDataLength === "number" ? ce.encodedDataLength : -1),
    mimeType: ce.mimeType || "",
    ...(bodyText !== undefined ? { text: bodyText } : {}),
    ...(ce.bodyError ? { _bodyError: ce.bodyError } : {}),
    ...(ce._bodySkipped ? { _bodySkipped: ce._bodySkipped } : {}),
  };
  const timings = cdpTimingsToHar(ce.timings || {});
  return {
    pageref: "page_1",
    startedDateTime: isoTime(ce.startedAt || now),
    time: typeof ce.durationMs === "number" ? Math.max(0, ce.durationMs) : harTimingsTotal(timings),
    request: {
      method: ce.method || "GET",
      url: ce.url || "",
      httpVersion: ce.protocol || "",
      cookies: [],
      headers: ce.requestHeaders || [],
      queryString: [],
      ...(includeBodies && ce.postData !== undefined ? { postData: { mimeType: "", text: capHarBody(ce.postData) } } : {}),
      headersSize: -1,
      bodySize: typeof ce.postData === "string" ? ce.postData.length : -1,
    },
    response: {
      status: typeof ce.status === "number" ? ce.status : 0,
      statusText: ce.statusText || "",
      httpVersion: ce.protocol || "",
      cookies: [],
      headers: ce.responseHeaders || [],
      content,
      redirectURL: "",
      headersSize: -1,
      bodySize: bodyText !== undefined ? bodyText.length : -1,
      ...(typeof ce.encodedDataLength === "number" ? { _transferSize: ce.encodedDataLength } : {}),
      ...(ce.errorText !== undefined ? { _error: ce.errorText, _canceled: ce.canceled === true } : {}),
    },
    cache: {},
    timings,
    ...(ce.serverIPAddress !== undefined ? { serverIPAddress: ce.serverIPAddress } : {}),
    ...(ce.redirects && ce.redirects.length ? { _redirects: ce.redirects } : {}),
    _source: "cdp",
    _requestId: ce.requestId,
    _resourceType: ce.resourceType || "",
    _fromCache: ce.fromCache === true,
    _fromServiceWorker: ce.fromServiceWorker === true,
    _pageUrl: ce.documentURL || "",
  };
}

// Compose the HAR payload for the session automation tab: CDP Network-domain entries (document/
// static/fetch/XHR) merged with the in-page fetch/XHR capture (which carries response bodies).
// Returns the full HAR object; the host writes it to disk under .pi/chrome-network/.
async function exportNetworkHar(tab, params) {
  const includeBodies = params.includeBodies !== false;
  const now = Date.now();
  const cdpEntries = Array.from((cdpNetworkEntries.get(tab.id) || new Map()).values());
  // Page-level capture is best-effort: it runs in the page world and yields nothing when the
  // page cannot be reached (about:blank, crashed tab, etc.).
  let pageEntries = [];
  try {
    const res = await executeInTab({ targetId: tab.id, foreground: false }, listNetworkRequests, [true, false]);
    pageEntries = Array.isArray(res && res.requests) ? res.requests : [];
  } catch {}
  // Index CDP entries by method+URL so page entries can merge into the richer CDP metadata.
  const cdpByKey = new Map();
  for (const ce of cdpEntries) {
    const key = `${ce.method} ${ce.url}`;
    if (!cdpByKey.has(key)) cdpByKey.set(key, []);
    cdpByKey.get(key).push(ce);
  }
  const usedCdp = new Set();
  const pageHarEntries = [];
  // ONE shared body text budget across page-captured and CDP-fetched bodies keeps the /result
  // payload under the bridge's 8MB result cap no matter how chatty the page was.
  let bodyBudget = NETWORK_HAR_BODY_BUDGET_CHARS;
  for (const pe of pageEntries) {
    const candidates = cdpByKey.get(`${pe.method} ${pe.url}`) || [];
    const match = candidates.find((ce) => !usedCdp.has(ce.requestId) && Math.abs(ce.startedAt - pe.startedAt) < 8000);
    if (match) {
      // Keep the page-captured body (already fetched) and drop the page-only duplicate.
      if (includeBodies && typeof pe.responseBody === "string") {
        if (bodyBudget <= 0) match._bodySkipped = "budget";
        else {
          const entryBudget = bodyBudget;
          bodyBudget -= CDP_NETWORK_MAX_BODY_CHARS;
          match._pageBody = capHarBody(pe.responseBody).slice(0, entryBudget);
        }
      }
      match._pageBodyTruncated = pe.responseBodyTruncated === true;
      match._pageId = pe.id;
      usedCdp.add(match.requestId);
    } else {
      if (includeBodies && typeof pe.responseBody === "string") {
        if (bodyBudget <= 0) pe._bodySkipped = "budget";
        else {
          const entryBudget = bodyBudget;
          bodyBudget -= CDP_NETWORK_MAX_BODY_CHARS;
          pe.responseBody = capHarBody(pe.responseBody).slice(0, entryBudget);
        }
      }
      pageHarEntries.push(pageEntryToHar(pe, now, includeBodies));
    }
  }
  // Only CDP entries that survive the HAR entry cap get a body fetch (text-like types, size-
  // capped, and sharing the same budget as page-captured bodies). Merged entries (page body
  // attached) always make the cut; standalone entries fill the rest.
  const mergedCdp = cdpEntries.filter((ce) => usedCdp.has(ce.requestId));
  const standaloneCdp = cdpEntries.filter((ce) => !usedCdp.has(ce.requestId));
  const cdpBudget = Math.max(0, NETWORK_HAR_MAX_ENTRIES - pageHarEntries.length);
  const includedCdp = standaloneCdp.slice(0, Math.max(0, cdpBudget - mergedCdp.length));
  const harCdp = [...mergedCdp, ...includedCdp];
  if (includeBodies) {
    const bodyPromises = [];
    for (const ce of harCdp) {
      if (bodyBudget <= 0) { ce._bodySkipped = "budget"; continue; }
      if (ce._fetchedBody !== undefined || ce._pageBody !== undefined) continue;
      if (!ce.status || !isHarBodyEligible(ce.mimeType) || ce.bodyError !== undefined) continue;
      const entryBudget = bodyBudget;
      bodyBudget -= CDP_NETWORK_MAX_BODY_CHARS;
      bodyPromises.push(
        fetchCdpResponseBody(tab.id, ce.requestId).then((res) => {
          if (res && typeof res.text === "string") ce._fetchedBody = capHarBody(res.text).slice(0, entryBudget);
          else if (res && res.error) ce.bodyError = res.error;
        }, () => { ce.bodyError = "body fetch rejected"; }),
      );
    }
    await Promise.all(bodyPromises);
  }
  const cdpHarEntries = [];
  for (const ce of harCdp) cdpHarEntries.push(await cdpEntryToHar(tab.id, ce, now, includeBodies));
  const entries = [...pageHarEntries, ...cdpHarEntries].slice(0, NETWORK_HAR_MAX_ENTRIES);
  const har = {
    log: {
      version: "1.2",
      creator: { name: "pi-chrome", version: chrome.runtime.getManifest().version, comment: "pi-chrome CDP Network-domain + in-page fetch/XHR capture" },
      pages: [{ startedDateTime: isoTime(now), id: "page_1", title: tab.title || tab.url || "Chrome tab", pageTimings: {}, _url: tab.url || "" }],
      entries,
    },
  };
  return {
    har,
    count: entries.length,
    pageEntries: pageEntries.length,
    cdpEntries: cdpEntries.length,
    truncated: pageHarEntries.length + cdpHarEntries.length > NETWORK_HAR_MAX_ENTRIES,
    mode: networkModeTabs.has(tab.id),
    note: "HAR payload — the host writes it under .pi/chrome-network/ and returns the path.",
  };
}

// =================== network.initiatorChain (chrome_network_initiator_chain, P0) ===================
// Rebuild the DevTools-style Request-initiator chain for one captured request: the request that
// fetched the script/document that triggered it, walking up to the frame's document request
// (ancestors), with an optional reverse scan for dependents (requests this one triggered). Works
// on the CDP capture store (cdpNetworkEntries), which keeps the full initiator record (M0).
// Pure top-level function so the unit harness can vm-drive it directly (foundation-smoke).

// The URL that links this request to its parent in the initiator chain: initiator.url for
// parser/script/preload, falling back to the first stack frame's script URL (a "script"
// initiator without a url still carries the call stack), then to the most recent redirect hop.
function initiatorLinkUrl(entry, byUrl) {
  const init = entry && entry.initiator ? entry.initiator : null;
  if (init && typeof init.url === "string" && init.url && byUrl.has(init.url)) return init.url;
  if (init && Array.isArray(init.stack)) {
    for (const frame of init.stack) {
      if (frame && typeof frame.url === "string" && frame.url && byUrl.has(frame.url)) return frame.url;
    }
  }
  if (entry && Array.isArray(entry.redirects) && entry.redirects.length) {
    const last = entry.redirects[entry.redirects.length - 1];
    if (last && typeof last.url === "string" && byUrl.has(last.url)) return last.url;
  }
  return null;
}

function chainNodeFor(entry) {
  return {
    requestId: entry.requestId,
    url: entry.url || "",
    method: entry.method || "GET",
    resourceType: entry.resourceType || "",
    status: typeof entry.status === "number" ? entry.status : null,
    initiator: entry.initiator || null,
  };
}

// Walk `entry`'s ancestor chain and report whether it reaches `targetRequestId` (reverse scan).
function reachesInitiatorTarget(stored, byUrl, entry, targetRequestId) {
  let current = entry;
  const visited = new Set([current.requestId]);
  let hops = 0;
  while (current && hops < INITIATOR_CHAIN_MAX_DEPTH) {
    const linkUrl = initiatorLinkUrl(current, byUrl);
    const parent = linkUrl ? byUrl.get(linkUrl) : null;
    if (!parent || visited.has(parent.requestId)) break;
    if (parent.requestId === targetRequestId) return true;
    visited.add(parent.requestId);
    current = parent;
    hops++;
  }
  return false;
}

function collectInitiatorDependents(stored, byUrl, targetRequestId) {
  const dependents = [];
  for (const [rid, entry] of stored) {
    if (rid === targetRequestId) continue;
    if (reachesInitiatorTarget(stored, byUrl, entry, targetRequestId)) dependents.push(rid);
    if (dependents.length >= INITIATOR_CHAIN_MAX_DEPENDENTS) break;
  }
  return { list: dependents, count: dependents.length, truncated: dependents.length >= INITIATOR_CHAIN_MAX_DEPENDENTS };
}

// Pick the target entry by requestId (exact) or requestUrlIncludes (substring; latest match wins
// and ambiguity is reported). Throws with a helpful message when nothing matches.
function pickInitiatorTarget(stored, params) {
  if (typeof params.requestId === "string" && params.requestId) {
    const entry = stored.get(params.requestId);
    if (!entry) {
      throw new Error(`No CDP network entry with requestId ${params.requestId} (entries older than the ${CDP_NETWORK_MAX_ENTRIES_PER_TAB}-entry cap may have been evicted)`);
    }
    return { requestId: params.requestId, entry };
  }
  const needle = typeof params.requestUrlIncludes === "string" && params.requestUrlIncludes ? params.requestUrlIncludes : "";
  if (!needle) {
    throw new Error("chrome_network_initiator_chain requires requestId or requestUrlIncludes");
  }
  const matches = Array.from(stored.values()).filter((e) => String(e.url || "").includes(needle));
  if (!matches.length) throw new Error(`No captured CDP network request whose URL includes "${needle}"`);
  const sorted = matches.slice().sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  const latest = sorted[0];
  return {
    requestId: latest.requestId,
    entry: latest,
    ambiguous: sorted.length > 1 ? { matched: sorted.length, candidates: sorted.slice(0, 5).map((e) => e.requestId) } : undefined,
  };
}

// Build the initiator chain response for a capture store (Map<requestId, entry>) + params.
function buildInitiatorChain(stored, params) {
  const byUrl = new Map();
  for (const entry of stored.values()) {
    if (entry && !byUrl.has(entry.url)) byUrl.set(entry.url, entry);
  }
  const target = pickInitiatorTarget(stored, params);
  const ancestors = [];
  const visited = new Set([target.requestId]);
  let current = target.entry;
  let hops = 0;
  while (current && hops < INITIATOR_CHAIN_MAX_DEPTH) {
    const linkUrl = initiatorLinkUrl(current, byUrl);
    const parent = linkUrl ? byUrl.get(linkUrl) : null;
    if (!parent || visited.has(parent.requestId)) break;
    visited.add(parent.requestId);
    ancestors.push(parent);
    current = parent;
    hops++;
  }
  ancestors.reverse(); // root-first: document/loader before the request that triggered ours
  const dependents = params.includeDependents
    ? collectInitiatorDependents(stored, byUrl, target.requestId)
    : null;
  return {
    requestId: target.requestId,
    url: target.entry.url || "",
    method: target.entry.method || "GET",
    resourceType: target.entry.resourceType || "",
    status: typeof target.entry.status === "number" ? target.entry.status : null,
    initiator: target.entry.initiator || null,
    chain: ancestors.map(chainNodeFor),
    ...(target.ambiguous ? { ambiguous: target.ambiguous } : {}),
    ...(dependents ? { dependents: dependents.list.map((rid) => chainNodeFor(stored.get(rid))), dependentCount: dependents.count, dependentsTruncated: dependents.truncated } : {}),
    chainDepthCapped: hops >= INITIATOR_CHAIN_MAX_DEPTH,
  };
}

// ==========================================================================
// P0 tool handlers (TOOL_CONTRACTS §5). One top-level handler per P0 wire kind;
// the dispatch switch routes to them. Handlers that touch the DOM/renderer wrap
// themselves in the paused-page rail (ensurePageUsable) and release remote
// objectId references in finally (risk #6 remote-object leaks).
// ==========================================================================

// css.computedStyle — chrome_computed_style: computed-style map for a uid/selector.
async function chromeComputedStyle(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  // resolveCdpNode scrolls the element into view via Runtime.evaluate, which a paused page
  // freezes — rail first (constraint #3).
  const pauseNote = await ensurePageUsable(tab.id, "computed style");
  const resolved = await resolveCdpNode(tab.id, params);
  try {
    await enableCdpDomain(tab.id, "CSS");
    const res = await cdp(tab.id, "CSS.getComputedStyleForNode", { nodeId: resolved.nodeId });
    const styles = Array.isArray(res?.computedStyle) ? res.computedStyle : [];
    const requested = Array.isArray(params.properties) ? new Set(params.properties.map((p) => String(p))) : null;
    const MAX_COMPUTED_PROPS = 4000;
    const computedStyle = {};
    let truncated = false;
    for (const s of styles) {
      if (!s || typeof s.name !== "string") continue;
      if (requested && !requested.has(s.name)) continue;
      computedStyle[s.name] = typeof s.value === "string" ? s.value : "";
      if (Object.keys(computedStyle).length >= MAX_COMPUTED_PROPS) { truncated = true; break; }
    }
    let tag = null;
    try {
      const described = await cdp(tab.id, "DOM.describeNode", { nodeId: resolved.nodeId, depth: 0 });
      tag = described?.node?.nodeName ?? null;
    } catch {}
    const result = { node: { uid: params.uid ?? null, selector: params.selector ?? null, tag }, computedStyle, truncated };
    if (pauseNote) result.pausedAutoResumed = pauseNote;
    return result;
  } finally {
    await cdp(tab.id, "Runtime.releaseObject", { objectId: resolved.objectId }).catch(() => undefined);
  }
}

// css.boxModel — chrome_box_model: content/padding/border/margin quads via DOM.getBoxModel.
async function chromeBoxModel(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  const pauseNote = await ensurePageUsable(tab.id, "box model");
  const resolved = await resolveCdpNode(tab.id, params);
  try {
    const res = await cdp(tab.id, "DOM.getBoxModel", { nodeId: resolved.nodeId });
    if (!res?.model) throw new Error("DOM.getBoxModel returned no model — the element may not be rendered (display:none / detached)");
    const m = res.model;
    const result = {
      node: { uid: params.uid ?? null, selector: params.selector ?? null },
      boxModel: {
        content: m.content, padding: m.padding, border: m.border, margin: m.margin,
        width: m.width, height: m.height,
      },
    };
    if (pauseNote) result.pausedAutoResumed = pauseNote;
    return result;
  } finally {
    await cdp(tab.id, "Runtime.releaseObject", { objectId: resolved.objectId }).catch(() => undefined);
  }
}

// dom.point — chrome_dom_at_point: renderer hit-test at pure coordinates (no snapshot uid).
async function chromeDomAtPoint(params) {
  const x = Number(params.x);
  const y = Number(params.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("chrome_dom_at_point requires numeric x and y");
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  const pauseNote = await ensurePageUsable(tab.id, "dom at point");
  await enableCdpDomain(tab.id, "DOM");
  const located = await cdp(tab.id, "DOM.getNodeForLocation", { x, y, includeUserAgentShadowDOM: true });
  if (!located || typeof located.nodeId !== "number") {
    throw new Error(`No node found at (${x}, ${y}) — the point may be outside the viewport or over a browser-chrome region`);
  }
  const described = await cdp(tab.id, "DOM.describeNode", { nodeId: located.nodeId, depth: params.includeDepth === true ? 1 : 0 });
  const node = described?.node || {};
  const result = {
    x, y,
    node: {
      nodeId: node.nodeId, backendNodeId: node.backendNodeId, nodeName: node.nodeName,
      localName: node.localName, attributes: Array.isArray(node.attributes) ? node.attributes : undefined,
      frameId: node.frameId,
    },
  };
  if (params.outerHTML === true) {
    try {
      const obj = await cdp(tab.id, "DOM.resolveNode", { nodeId: located.nodeId, objectGroup: NODE_RESOLVE_OBJECT_GROUP });
      if (obj?.object?.objectId) {
        const html = await cdp(tab.id, "Runtime.callFunctionOn", {
          objectId: obj.object.objectId,
          functionDeclaration: "function() { return this.outerHTML || ''; }",
          returnByValue: true,
        });
        if (typeof html?.result?.value === "string") result.outerHTML = html.result.value.slice(0, 200_000);
        await cdp(tab.id, "Runtime.releaseObject", { objectId: obj.object.objectId }).catch(() => undefined);
      }
    } catch {
      // outerHTML enrichment is best-effort; the hit-test result stands alone.
    }
  }
  if (pauseNote) result.pausedAutoResumed = pauseNote;
  return result;
}

// page.outerHTML — chrome_node_html: outerHTML + attribute list via in-page cdpEval (zero new
// CDP domain; CSP-safe). Sub-frame uids route through cdpEvalInFrame (OOPIF-aware).
async function chromeNodeHtml(params) {
  const tab = await getTabByParams(params);
  const pauseNote = await ensurePageUsable(tab.id, "node outerHTML");
  const frameUid = params.uid ? parseFrameUid(params.uid) : null;
  const frameId = frameUid ? frameUid.frameId : 0;
  const localUid = frameUid ? frameUid.localUid : (params.uid ?? null);
  const expression = `(() => {
    const selector = ${JSON.stringify(params.selector ?? null)};
    const uid = ${JSON.stringify(localUid ?? null)};
    const state = window.__PI_CHROME_STATE__;
    const el = uid && state && state.elements ? state.elements[uid] : (selector ? document.querySelector(selector) : null);
    if (!el) return { missing: true };
    if (!el.isConnected) return { stale: true };
    const attrs = [];
    const attrsList = el.attributes ? Array.from(el.attributes) : [];
    for (const a of attrsList) attrs.push([a.name, a.value]);
    let outer = typeof el.outerHTML === "string" ? el.outerHTML : String(el);
    const truncated = outer.length > 200000;
    if (truncated) outer = outer.slice(0, 200000);
    return { outerHTML: outer, attrs, tag: el.tagName || "", truncated };
  })()`;
  const res = frameId > 0 ? await cdpEvalInFrame(tab, frameId, expression, {}) : await cdpEval(tab.id, expression);
  if (res.exceptionDetails) {
    throw new Error(`chrome_node_html failed: ${cdpExceptionText(res.exceptionDetails) || "evaluation failed"}`);
  }
  const v = res?.result?.value;
  if (v?.stale) {
    throw new Error(`Snapshot uid ${params.uid} refers to an element that is no longer connected to the document — take a fresh chrome_snapshot and retry.`);
  }
  if (v?.missing || !v) {
    const reason = params.uid ? `snapshot uid ${params.uid}` : `selector ${params.selector}`;
    throw new Error(`No element found in the live document for ${reason} — take a fresh chrome_snapshot or check the selector.`);
  }
  const result = { node: { tag: v.tag, attrs: v.attrs || [] }, outerHTML: v.outerHTML, truncated: v.truncated === true };
  if (pauseNote) result.pausedAutoResumed = pauseNote;
  return result;
}

// page.properties — chrome_get_properties: DevTools-style Runtime.getProperties expansion.
// getters are NOT invoked (descriptors only); objectId is released in finally.
async function chromeGetProperties(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  const pauseNote = await ensurePageUsable(tab.id, "get properties");
  const depth = Math.max(1, Math.min(3, Number(params.depth) || 1));
  let objectId = null;
  let target = null;
  if (params.expression) {
    const evaluated = await cdp(tab.id, "Runtime.evaluate", {
      expression: String(params.expression),
      objectGroup: NODE_RESOLVE_OBJECT_GROUP,
      returnByValue: false,
      awaitPromise: true,
      userGesture: false,
    });
    if (evaluated.exceptionDetails) {
      throw new Error(`chrome_get_properties: ${cdpExceptionText(evaluated.exceptionDetails) || "evaluation failed"}`);
    }
    if (!evaluated.result?.objectId) throw new Error("chrome_get_properties: the expression did not evaluate to an object");
    objectId = evaluated.result.objectId;
    target = String(params.expression);
  } else {
    if (!params.uid && !params.selector) {
      throw new Error("chrome_get_properties requires uid/selector or an expression");
    }
    const resolved = await resolveCdpNode(tab.id, params);
    objectId = resolved.objectId;
    target = params.uid ?? params.selector ?? null;
  }
  try {
    const res = await cdp(tab.id, "Runtime.getProperties", {
      objectId,
      ownProperties: params.ownProperties === true,
      accessorPropertiesOnly: params.accessorPropertiesOnly === true,
      generatePreview: true,
    });
    const rawProps = Array.isArray(res?.result) ? res.result : [];
    const CAP_PROPERTIES = 200;
    const properties = rawProps.slice(0, CAP_PROPERTIES).map((p) => {
      const out = {
        name: p.name,
        value: cdpRemoteValue(p.value),
        enumerable: p.enumerable === true,
        configurable: p.configurable === true,
        writable: p.writable === true,
        isOwn: p.isOwn === true,
      };
      if (p.get) out.get = cdpRemoteValue(p.get);
      if (p.set) out.set = cdpRemoteValue(p.set);
      return out;
    });
    const internalProperties = Array.isArray(res?.internalProperties) ? res.internalProperties.slice(0, 40).map((p) => ({
      name: p.name, value: cdpRemoteValue(p.value),
    })) : [];
    const result = {
      target,
      properties,
      internalProperties,
      truncated: rawProps.length > CAP_PROPERTIES,
    };
    if (pauseNote) result.pausedAutoResumed = pauseNote;
    return result;
  } finally {
    await cdp(tab.id, "Runtime.releaseObject", { objectId }).catch(() => undefined);
  }
}

// page.watch — chrome_watch_expression: poll an expression at an interval, bounded by duration
// and maxSamples. The loop is fully awaited (no dangling interval survives a cancel).
async function chromeWatchExpression(params) {
  const tab = await getTabByParams(params);
  if (params.foreground) await bringToFront(tab, params.focusWindow);
  const expression = String(params.expression ?? "");
  if (!expression) throw new Error("chrome_watch_expression requires an expression");
  const durationMs = Math.max(200, Math.min(120_000, Number(params.durationMs) || 5000));
  const intervalMs = Math.max(50, Math.min(durationMs, Number(params.intervalMs) || 500));
  const maxSamples = Math.max(1, Math.min(1000, Number(params.maxSamples) || 100));
  const started = Date.now();
  const samples = [];
  let stopped = "duration";
  while (samples.length < maxSamples && Date.now() - started < durationMs) {
    try {
      // evaluateInResolvedTab carries the paused-page rail internally.
      const value = await evaluateInResolvedTab(tab, { ...params, expression, foreground: false });
      samples.push({ t: Date.now() - started, value: value === undefined ? { kind: "undefined" } : value });
    } catch (error) {
      const message = String(error?.message || error);
      if (samples.length === 0) {
        throw new Error(`chrome_watch_expression: ${message}`);
      }
      samples.push({ t: Date.now() - started, error: message });
    }
    if (samples.length >= maxSamples) { stopped = "maxSamples"; break; }
    await sleep(intervalMs);
  }
  return { expression, samples, elapsedMs: Date.now() - started, stopped };
}

// network.summary — chrome_network_summary: aggregate the CDP capture store (pure; vm-testable).
function buildNetworkSummary(stored) {
  const entries = stored ? Array.from(stored.values()) : [];
  const failed = entries.filter((e) => e.errorText || e.failedAt);
  const cacheHit = entries.filter((e) => e.fromCache);
  const byDuration = entries.filter((e) => typeof e.durationMs === "number").sort((a, b) => b.durationMs - a.durationMs);
  const slowest = byDuration.slice(0, 5).map((e) => ({
    requestId: e.requestId, method: e.method, url: e.url,
    status: typeof e.status === "number" ? e.status : null,
    durationMs: e.durationMs, resourceType: e.resourceType || "",
  }));
  const statusDistribution = {};
  const bytesByType = {};
  const byResourceType = {};
  for (const e of entries) {
    const status = typeof e.status === "number" ? e.status : (e.errorText ? "failed" : "unknown");
    statusDistribution[status] = (statusDistribution[status] || 0) + 1;
    const mime = e.mimeType || "unknown";
    bytesByType[mime] = (bytesByType[mime] || 0) + (e.encodedDataLength || 0);
    const rt = e.resourceType || "other";
    byResourceType[rt] = (byResourceType[rt] || 0) + 1;
  }
  return {
    counts: { total: entries.length, failed: failed.length, cacheHit: cacheHit.length },
    slowest,
    statusDistribution,
    bytesByType,
    byResourceType,
  };
}

// network.cache — chrome_network_cache: toggle Network.setCacheDisabled on the capture attach.
async function chromeNetworkCache(params) {
  const tab = await getTabByParams(params);
  await ensureNetworkCapture(tab.id);
  const enabled = params.enabled !== false;
  const cacheDisabled = !enabled;
  cacheDisabledPerTab.set(tab.id, cacheDisabled);
  await cdp(tab.id, "Network.setCacheDisabled", { cacheDisabled });
  return { enabled, cacheDisabled };
}

// Map a throttle profile to the Network.emulateNetworkConditions payload. -1 throughput = unlimited.
function networkConditionsFor(record) {
  return {
    offline: record.offline === true,
    latency: Number(record.latencyMs) || 0,
    downloadThroughput: (Number(record.downloadThroughput) || 0) > 0 ? Number(record.downloadThroughput) : -1,
    uploadThroughput: (Number(record.uploadThroughput) || 0) > 0 ? Number(record.uploadThroughput) : -1,
    connectionType: record.offline === true ? "none" : "wifi",
  };
}

// network.throttle — chrome_network_throttle: offline/latency/throughput emulation. While a
// non-default profile is active the MODE_THROTTLE keepalive holds the attach (and re-applies on
// re-attach); an all-default profile resets the tab to unlimited and clears the mode.
async function chromeNetworkThrottle(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  await enableNetworkDomain(tab.id);
  const record = {
    offline: params.offline === true,
    latencyMs: Math.max(0, Number(params.latencyMs) || 0),
    downloadThroughput: Math.max(0, Number(params.downloadThroughput) || 0),
    uploadThroughput: Math.max(0, Number(params.uploadThroughput) || 0),
  };
  const active = record.offline || record.latencyMs > 0 || record.downloadThroughput > 0 || record.uploadThroughput > 0;
  if (active) {
    throttlePerTab.set(tab.id, record);
    registerMode(tab.id, MODE_THROTTLE);
  } else {
    throttlePerTab.delete(tab.id);
    unregisterMode(tab.id, MODE_THROTTLE);
  }
  await cdp(tab.id, "Network.emulateNetworkConditions", networkConditionsFor(record));
  return { ...record, enabled: active };
}

// page.collectGarbage — chrome_collect_garbage: HeapProfiler.collectGarbage baseline.
async function chromeCollectGarbage(params) {
  const tab = await getTabByParams(params);
  const pauseNote = await ensurePageUsable(tab.id, "collect garbage");
  await attachDebugger(tab.id);
  await enableCdpDomain(tab.id, "HeapProfiler");
  await cdp(tab.id, "HeapProfiler.collectGarbage", {});
  const result = { collected: true };
  if (pauseNote) result.pausedAutoResumed = pauseNote;
  return result;
}

// page.memoryCounters — chrome_memory_counters: DOM counters + heap usage + leak-prep hook.
// Memory.getDOMCounters is absent on very old Chromes — degrade to Performance-only heap data.
async function chromeMemoryCounters(params) {
  const tab = await getTabByParams(params);
  const pauseNote = await ensurePageUsable(tab.id, "memory counters");
  await attachDebugger(tab.id);
  let domCounters = null;
  try {
    const res = await cdp(tab.id, "Memory.getDOMCounters", {});
    domCounters = { nodes: res?.nodes ?? null, jsEventListeners: res?.jsEventListeners ?? null, documents: res?.documents ?? null };
  } catch {
    domCounters = null; // very old Chrome: Memory domain may not expose counters
  }
  let heap = null;
  try {
    const res = await cdp(tab.id, "Runtime.getHeapUsage", {});
    heap = { usedSize: res?.usedSize ?? null, totalSize: res?.totalSize ?? null };
  } catch {}
  let prepared = false;
  if (params.prepareForLeakDetection === true) {
    try { await cdp(tab.id, "Memory.prepareForLeakDetection", {}); prepared = true; } catch {}
  }
  const result = { domCounters, heap, prepared };
  if (pauseNote) result.pausedAutoResumed = pauseNote;
  return result;
}

// page.eventListeners — chrome_event_listeners: DOMDebugger.getEventListeners inventory.
async function chromeEventListeners(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  const pauseNote = await ensurePageUsable(tab.id, "event listeners");
  const resolved = await resolveCdpNode(tab.id, params);
  try {
    // getEventListeners requires the Debugger domain; DOMDebugger.enable is a no-op + idempotent.
    await enableCdpDomain(tab.id, "Debugger");
    await enableCdpDomain(tab.id, "DOMDebugger");
    const depth = Math.max(0, Math.min(3, Number(params.depth) || 1));
    const res = await cdp(tab.id, "DOMDebugger.getEventListeners", { objectId: resolved.objectId, depth, pierce: true });
    const rawListeners = Array.isArray(res?.listeners) ? res.listeners : [];
    const CAP_LISTENERS = 200;
    const listeners = rawListeners.slice(0, CAP_LISTENERS).map((l) => ({
      type: String(l?.type ?? ""),
      useCapture: l?.useCapture === true,
      passive: l?.passive === true,
      once: l?.once === true,
      handler: {
        functionName: String(l?.handler?.functionName ?? ""),
        location: l?.handler?.location ?? null,
        scriptId: l?.handler?.scriptId ?? null,
      },
    }));
    const result = {
      node: { uid: params.uid ?? null, selector: params.selector ?? null },
      listeners,
      truncated: rawListeners.length > CAP_LISTENERS,
    };
    if (pauseNote) result.pausedAutoResumed = pauseNote;
    return result;
  } finally {
    await cdp(tab.id, "Runtime.releaseObject", { objectId: resolved.objectId }).catch(() => undefined);
  }
}

// page.drop — chrome_drop: real HTML5 drag-and-drop via Input.dispatchDragEvent with a
// DataTransfer payload (files resolve to absolute paths). The press/move prelude makes the drop
// believable to sites that gate on mousedown/mousemove before accepting the dragover/drop.
async function chromeDrop(params) {
  const tab = await getTabByParams(params);
  // resolveTargetInTab carries the paused-page rail internally for both endpoints.
  const from = await resolveTargetInTab(tab.id, {
    selector: params.fromSelector ?? null, uid: params.fromUid ?? null,
    x: params.fromX ?? null, y: params.fromY ?? null,
  });
  const to = await resolveTargetInTab(tab.id, {
    selector: params.toSelector ?? null, uid: params.toUid ?? null,
    x: params.toX ?? null, y: params.toY ?? null,
  });
  await attachDebugger(tab.id);
  const rawItems = Array.isArray(params.dataTransfer?.items) ? params.dataTransfer.items : [];
  const items = rawItems.map((it) => ({
    mimeType: it?.type || "text/plain",
    data: String(it?.data ?? ""),
  }));
  const data = { items, dragOperationsMask: 1 };
  const files = rawItems
    .filter((it) => it?.kind === "file" && (it?.files?.[0] || it?.data))
    .map((it) => String(it?.files?.[0] ?? it?.data));
  if (files.length) data.files = files;
  await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button: "left", buttons: 1, clickCount: 1 });
  const steps = Math.max(0, Math.min(20, Number(params.steps) || 0));
  if (steps > 0) {
    await cdp(tab.id, "Input.dispatchDragEvent", { type: "dragEnter", x: to.x, y: to.y, data, dragOperationsMask: 1 });
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      await cdp(tab.id, "Input.dispatchDragEvent", {
        type: "dragOver",
        x: Math.round(from.x + (to.x - from.x) * t),
        y: Math.round(from.y + (to.y - from.y) * t),
        data, dragOperationsMask: 1,
      });
    }
  } else {
    await cdp(tab.id, "Input.dispatchDragEvent", { type: "dragEnter", x: to.x, y: to.y, data, dragOperationsMask: 1 });
    await cdp(tab.id, "Input.dispatchDragEvent", { type: "dragOver", x: to.x, y: to.y, data, dragOperationsMask: 1 });
  }
  await cdp(tab.id, "Input.dispatchDragEvent", { type: "drop", x: to.x, y: to.y, data, dragOperationsMask: 1 });
  await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseReleased", x: to.x, y: to.y, button: "left", buttons: 0, clickCount: 1 });
  return {
    input: "chrome",
    from: { x: from.x, y: from.y },
    to: { x: to.x, y: to.y },
    drop: true,
    dataTransferItems: rawItems.length,
    ...(from.pausedAutoResumed ? { pausedAutoResumed: from.pausedAutoResumed } : {}),
  };
}

// page.scrollTo — chrome_scroll_to: deterministic scrollIntoView + post-scroll rect/visibility.
async function chromeScrollTo(params) {
  const tab = await getTabByParams(params);
  const pauseNote = await ensurePageUsable(tab.id, "scroll to");
  const frameUid = params.uid ? parseFrameUid(params.uid) : null;
  const frameId = frameUid ? frameUid.frameId : 0;
  const localUid = frameUid ? frameUid.localUid : (params.uid ?? null);
  const block = ["start", "center", "end", "nearest"].includes(params.block) ? params.block : "center";
  const inline = ["start", "center", "end", "nearest"].includes(params.inline) ? params.inline : "nearest";
  const expression = `(() => {
    const selector = ${JSON.stringify(params.selector ?? null)};
    const uid = ${JSON.stringify(localUid ?? null)};
    const state = window.__PI_CHROME_STATE__;
    const el = uid && state && state.elements ? state.elements[uid] : (selector ? document.querySelector(selector) : null);
    if (!el) return { missing: true };
    if (!el.isConnected) return { stale: true };
    try { el.scrollIntoView({ block: ${JSON.stringify(block)}, inline: ${JSON.stringify(inline)}, behavior: "instant" }); } catch (e) { return { error: String(e && e.message || e) }; }
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const visible = !(style.visibility === "hidden" || style.display === "none") && r.width > 0 && r.height > 0 &&
      !(r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth);
    return { rect: { left: r.left, top: r.top, width: r.width, height: r.height }, visible, viewport: { scrollX: window.scrollX, scrollY: window.scrollY } };
  })()`;
  const res = frameId > 0 ? await cdpEvalInFrame(tab, frameId, expression, {}) : await cdpEval(tab.id, expression);
  if (res.exceptionDetails) {
    throw new Error(`chrome_scroll_to failed: ${cdpExceptionText(res.exceptionDetails) || "evaluation failed"}`);
  }
  const v = res?.result?.value;
  if (v?.error) throw new Error(`chrome_scroll_to: ${v.error}`);
  if (v?.stale) {
    throw new Error(`Snapshot uid ${params.uid} refers to an element that is no longer connected to the document — take a fresh chrome_snapshot and retry.`);
  }
  if (v?.missing || !v) {
    const reason = params.uid ? `snapshot uid ${params.uid}` : `selector ${params.selector}`;
    throw new Error(`No element found in the live document for ${reason} — take a fresh chrome_snapshot or check the selector.`);
  }
  const result = { scrolled: true, rect: v.rect, visible: v.visible === true, viewport: v.viewport };
  if (pauseNote) result.pausedAutoResumed = pauseNote;
  return result;
}

// browser.info — chrome_browser_info: Browser.getVersion (+ best-effort getBrowserCommandLine
// which only works from a browser-level target — page-target attaches degrade to UA-only).
async function chromeBrowserInfo(params) {
  let version = null;
  let commandLine = null;
  let degraded = false;
  let tabId = null;
  try {
    const tab = await getTabByParams(params);
    tabId = tab.id;
    await attachDebugger(tab.id);
    version = await cdp(tab.id, "Browser.getVersion", {});
  } catch {
    degraded = true;
  }
  if (version && tabId !== null) {
    try {
      const cl = await cdp(tabId, "Browser.getBrowserCommandLine", {});
      commandLine = Array.isArray(cl?.arguments) ? cl.arguments : [];
    } catch {
      degraded = true;
      commandLine = null;
    }
  }
  return {
    browser: version
      ? {
          protocolVersion: version.protocolVersion ?? null,
          product: version.product ?? null,
          revision: version.revision ?? null,
          userAgent: version.userAgent ?? null,
          jsVersion: version.jsVersion ?? null,
        }
      : null,
    commandLine,
    degraded,
  };
}

// target.list — chrome_targets: full CDP target inventory. Never attaches (wrapper over the
// existing getTargets promise); worker targets surface here for chrome_target_evaluate (P1).
async function chromeTargets(params) {
  const filter = String(params.filter || "all");
  const targets = await new Promise((resolve) => chrome.debugger.getTargets((t) => resolve(t || []))).catch(() => []);
  const filtered = targets
    .filter((t) => filter === "all" || t.type === filter)
    .slice(0, 500)
    .map((t) => ({
      id: t.id, type: t.type, title: t.title ?? "", url: t.url ?? "",
      attached: t.attached === true, tabId: t.tabId ?? null, extensionId: t.extensionId ?? null,
    }));
  return { targets: filtered, count: filtered.length };
}

// ==========================================================================
// P1A batch: Debugger family + console/exceptions + network deep-dive
// (TOOL_CONTRACTS §6 rows 29-42 / gap report §5.2 + §5.3)
// ==========================================================================

// ---- shared preview helpers (bounded, risk #10/#11) -----------------------
function capObjectPreview(preview) {
  if (!preview || typeof preview !== "object") return null;
  const props = Array.isArray(preview.properties)
    ? preview.properties.slice(0, 10).map((p) => ({
        name: String(p?.name || ""),
        type: String(p?.type || ""),
        value: typeof p?.value === "string" ? p.value.slice(0, 200) : (p?.value !== undefined ? p.value : undefined),
      }))
    : [];
  return {
    type: String(preview.type || ""),
    description: String(preview.description || "").slice(0, 300),
    properties: props,
    overflow: preview.overflow === true,
  };
}

function capRemotePreview(remote) {
  if (!remote || typeof remote !== "object") return { type: "undefined" };
  const out = { type: String(remote.type || "") };
  if (typeof remote.value === "string") out.value = remote.value.slice(0, 500);
  else if (remote.value !== undefined) out.value = remote.value;
  if (typeof remote.description === "string") out.description = remote.description.slice(0, 500);
  if (remote.preview && typeof remote.preview === "object") out.preview = capObjectPreview(remote.preview);
  return out;
}

function summarizeException(details, timestamp) {
  const stackTrace = Array.isArray(details?.stackTrace?.callFrames)
    ? details.stackTrace.callFrames.slice(0, 20).map((cf) => ({
        functionName: String(cf?.functionName || ""),
        url: String(cf?.url || ""),
        lineNumber: typeof cf?.lineNumber === "number" ? cf.lineNumber : null,
        columnNumber: typeof cf?.columnNumber === "number" ? cf.columnNumber : null,
      }))
    : [];
  let preview = null;
  const ex = details?.exception;
  if (ex) {
    if (typeof ex.description === "string") preview = { type: "description", value: ex.description.slice(0, 1000) };
    else if (ex.preview) preview = { type: "preview", ...capObjectPreview(ex.preview) };
    else if (ex.value !== undefined) preview = { type: "value", value: typeof ex.value === "string" ? ex.value.slice(0, 500) : String(ex.value).slice(0, 500) };
  }
  return {
    timestamp: normalizeCdpTimestamp(timestamp),
    text: String(details?.text || ""),
    url: String(details?.url || ""),
    lineNumber: typeof details?.lineNumber === "number" ? details.lineNumber : null,
    columnNumber: typeof details?.columnNumber === "number" ? details.columnNumber : null,
    exceptionId: typeof details?.exceptionId === "number" ? details.exceptionId : null,
    stackTrace,
    preview,
  };
}

function summarizeConsoleApiCall(params) {
  const args = Array.isArray(params?.args) ? params.args.slice(0, 10).map(capRemotePreview) : [];
  const stackTrace = Array.isArray(params?.stackTrace?.callFrames)
    ? params.stackTrace.callFrames.slice(0, 10).map((cf) => ({
        functionName: String(cf?.functionName || ""),
        url: String(cf?.url || ""),
        lineNumber: typeof cf?.lineNumber === "number" ? cf.lineNumber : null,
        columnNumber: typeof cf?.columnNumber === "number" ? cf.columnNumber : null,
      }))
    : [];
  return {
    timestamp: normalizeCdpTimestamp(params?.timestamp),
    type: String(params?.type || "log"),
    args,
    stackTrace,
    context: String(params?.context || ""),
    executionContextId: typeof params?.executionContextId === "number" ? params.executionContextId : null,
  };
}

function recordWebSocketEvent(tabId, method, params) {
  const requestId = params?.requestId !== undefined ? String(params.requestId) : "";
  if (!requestId) return;
  let ring = wsFramesPerTab.get(tabId);
  if (!ring) { ring = []; wsFramesPerTab.set(tabId, ring); }
  const frame = { requestId, timestamp: normalizeCdpTimestamp(params?.timestamp) };
  const wsFrame = params?.response || {};
  const payloadPreview = () => {
    if (typeof wsFrame.payloadData === "string") {
      frame.payloadPreview = wsFrame.payloadData.slice(0, WS_PAYLOAD_PREVIEW_MAX);
      frame.payloadTruncated = wsFrame.payloadData.length > WS_PAYLOAD_PREVIEW_MAX;
    }
  };
  if (method === "Network.webSocketCreated") {
    frame.direction = "created";
    frame.url = String(params?.url || "");
  } else if (method === "Network.webSocketWillSendHandshakeRequest") {
    frame.direction = "handshake";
    frame.headers = objectToHeaderList(params?.request?.headers).slice(0, 50);
  } else if (method === "Network.webSocketHandshakeResponseReceived") {
    frame.direction = "response";
    frame.statusText = String(wsFrame.statusText || "");
    frame.headers = objectToHeaderList(wsFrame.headers).slice(0, 50);
  } else if (method === "Network.webSocketFrameSent" || method === "Network.webSocketFrameReceived") {
    frame.direction = method === "Network.webSocketFrameSent" ? "sent" : "received";
    frame.opcode = typeof wsFrame.opcode === "number" ? wsFrame.opcode : null;
    frame.mask = wsFrame.mask === true;
    payloadPreview();
  } else if (method === "Network.webSocketWillSendPing" || method === "Network.webSocketReceivedPong") {
    frame.direction = method === "Network.webSocketWillSendPing" ? "ping" : "pong";
    payloadPreview();
  } else if (method === "Network.webSocketClosed") {
    frame.direction = "closed";
  } else {
    frame.direction = String(method).replace("Network.webSocket", "").toLowerCase();
  }
  ringPush(ring, frame, WS_FRAMES_MAX);
}

// Fetch.requestPaused: record the pause (bounded ring) and arm the mandatory 30s auto-timeout so
// an unresolved interception can never wedge the page's network stack (risk #5). When interception
// is not active for the tab, a stray paused request is auto-continued instead of lingering.
function handleFetchRequestPaused(tabId, params) {
  const requestId = params?.requestId !== undefined ? String(params.requestId) : "";
  if (!requestId) return;
  const st = interceptPerTab.get(tabId);
  if (!st) {
    void cdp(tabId, "Fetch.continueRequest", { requestId }).catch(() => undefined);
    return;
  }
  const record = {
    requestId,
    url: String(params?.request?.url || ""),
    method: String(params?.request?.method || "GET").toUpperCase(),
    resourceType: String(params?.resourceType || ""),
    pausedAt: Date.now(),
    timer: null,
  };
  record.timer = setTimeout(() => {
    if (!st.paused.has(requestId)) return;
    st.paused.delete(requestId);
    void cdp(tabId, "Fetch.continueRequest", { requestId }).catch(() =>
      void cdp(tabId, "Fetch.failRequest", { requestId, errorReason: "Aborted" }).catch(() => undefined),
    );
    st.resolved.push({ requestId, action: "auto-continue-timeout", at: Date.now() });
    if (st.resolved.length > INTERCEPT_RESOLVED_MAX) st.resolved.shift();
  }, INTERCEPT_PAUSED_TIMEOUT_MS);
  st.paused.set(requestId, record);
  if (st.paused.size > INTERCEPT_PAUSED_MAX) {
    // Bounded paused-request ring: force-continue the OLDEST pause to make room.
    const oldest = Array.from(st.paused.values())[0];
    if (oldest) {
      if (oldest.timer) clearTimeout(oldest.timer);
      st.paused.delete(oldest.requestId);
      void cdp(tabId, "Fetch.continueRequest", { requestId: oldest.requestId }).catch(() => undefined);
    }
  }
}

// ---- P1B event recorders (Animation.* / ServiceWorker.*) -------------------------------
// chrome_animations list: Animation.enable events feed a bounded ring; the paused-all lock
// tracks which animation ids the tool paused (survives across list/seek/rate calls).
function recordAnimationEvent(tabId, method, params) {
  let st = animationPerTab.get(tabId);
  if (!st) { st = { events: [], pausedIds: new Set() }; animationPerTab.set(tabId, st); }
  const anim = params?.animation || {};
  const kind = method.replace("Animation.", "");
  const entry = {
    direction: kind,
    timestamp: Date.now(),
    id: String(params?.id ?? anim?.id ?? ""),
  };
  if (kind === "animationCreated") {
    entry.nodeId = typeof params?.nodeId === "number" ? params.nodeId : null;
  } else if (kind === "animationStarted") {
    entry.name = String(anim?.name ?? "");
    entry.playState = String(anim?.playState ?? "");
    entry.playbackRate = typeof anim?.playbackRate === "number" ? anim.playbackRate : null;
    entry.type = String(anim?.type ?? "");
    entry.currentTime = typeof anim?.currentTime === "number" ? anim.currentTime : null;
  }
  ringPush(st.events, entry, ANIMATION_RING_MAX);
  if (kind === "animationCanceled" || kind === "animationEnded") st.pausedIds.delete(entry.id);
}

// chrome_service_worker list: ServiceWorker.enable events feed bounded per-tab rings.
function recordServiceWorkerEvent(tabId, method, params) {
  if (!params || typeof params !== "object") return;
  let st = serviceWorkerPerTab.get(tabId);
  if (!st) { st = { registrations: [], versions: [], errors: [] }; serviceWorkerPerTab.set(tabId, st); }
  if (method === "ServiceWorker.workerRegistrationUpdated") {
    const regs = Array.isArray(params.registrations) ? params.registrations : [];
    for (const r of regs.slice(0, 50)) {
      ringPush(st.registrations, {
        registrationId: String(r?.registrationId ?? ""),
        scopeURL: String(r?.scopeURL ?? ""),
        isDeleted: r?.isDeleted === true,
      }, SERVICE_WORKER_RING_MAX);
    }
  } else if (method === "ServiceWorker.workerVersionUpdated") {
    const versions = Array.isArray(params.versions) ? params.versions : [];
    for (const v of versions.slice(0, 50)) {
      ringPush(st.versions, {
        versionId: String(v?.versionId ?? ""),
        registrationId: String(v?.registrationId ?? ""),
        scriptURL: String(v?.scriptURL ?? ""),
        runningStatus: String(v?.runningStatus ?? ""),
        status: String(v?.status ?? ""),
        scriptLastModified: String(v?.scriptLastModified ?? ""),
        scriptResponseTime: typeof v?.scriptResponseTime === "number" ? v.scriptResponseTime : null,
        controlledClients: Array.isArray(v?.controlledClients) ? v.controlledClients.map(String) : [],
        targetId: String(v?.targetId ?? ""),
      }, SERVICE_WORKER_RING_MAX);
    }
  } else if (method === "ServiceWorker.workerErrorReported") {
    const e = params.errorMessage || {};
    ringPush(st.errors, {
      timestamp: Date.now(),
      errorMessage: String(e?.errorMessage ?? "").slice(0, 2000),
      registrationId: String(e?.registrationId ?? ""),
      versionId: String(e?.versionId ?? ""),
      sourceURL: String(e?.sourceURL ?? ""),
      lineNumber: typeof e?.lineNumber === "number" ? e.lineNumber : null,
      columnNumber: typeof e?.columnNumber === "number" ? e.columnNumber : null,
    }, SERVICE_WORKER_RING_MAX);
  }
}

// ---- debugger family (M5, rail-exempt by design: Debugger.* commands need the pause) -------
async function chromeBreakpoint(params) {
  const tab = await getTabByParams(params);
  const action = String(params.action || "set");
  if (action === "list") {
    const records = breakpointsPerTab.get(tab.id) || [];
    return {
      breakpoints: records.map((b) => ({ ...b })),
      count: records.length,
      pauseOnExceptions: pauseOnExceptionsPerTab.get(tab.id) || null,
    };
  }
  await attachDebugger(tab.id);
  await enableCdpDomain(tab.id, "Debugger");
  if (action === "set") {
    if (typeof params.lineNumber !== "number") throw new Error("chrome_breakpoint set requires lineNumber (0-based)");
    if (!params.url && !params.scriptId) throw new Error("chrome_breakpoint set requires url or scriptId");
    const res = await cdp(tab.id, "Debugger.setBreakpointByUrl", {
      ...(params.url ? { url: params.url } : {}),
      ...(params.scriptId ? { scriptId: params.scriptId } : {}),
      lineNumber: params.lineNumber,
      ...(params.condition ? { condition: params.condition } : {}),
    });
    const record = {
      breakpointId: String(res?.breakpointId || ""),
      url: params.url || null,
      scriptId: params.scriptId || null,
      lineNumber: params.lineNumber,
      condition: params.condition || null,
      locations: Array.isArray(res?.locations)
        ? res.locations.map((l) => ({ scriptId: l?.scriptId, lineNumber: l?.lineNumber, columnNumber: l?.columnNumber }))
        : [],
    };
    const records = breakpointsPerTab.get(tab.id) || [];
    records.push(record);
    breakpointsPerTab.set(tab.id, records);
    registerMode(tab.id, MODE_BREAKPOINTS);
    return { action, breakpoint: record, count: records.length };
  }
  if (action === "remove") {
    if (!params.breakpointId) throw new Error("chrome_breakpoint remove requires breakpointId");
    const records = breakpointsPerTab.get(tab.id) || [];
    const target = records.find((b) => b.breakpointId === String(params.breakpointId));
    if (!target) throw new Error(`No breakpoint with id ${params.breakpointId} on this tab`);
    await cdp(tab.id, "Debugger.removeBreakpoint", { breakpointId: target.breakpointId }).catch(() => undefined);
    const remaining = records.filter((b) => b.breakpointId !== target.breakpointId);
    breakpointsPerTab.set(tab.id, remaining);
    if (!remaining.length) unregisterMode(tab.id, MODE_BREAKPOINTS);
    return { action, removed: target.breakpointId, count: remaining.length };
  }
  throw new Error(`Unknown breakpoint action: ${action}`);
}

async function chromePause(params) {
  const tab = await getTabByParams(params);
  const cached = pausedTabs.get(tab.id);
  if (cached) {
    return { paused: true, alreadyPaused: true, reason: cached.reason, callFrames: cached.callFrames, timestamp: cached.timestamp };
  }
  await attachDebugger(tab.id);
  await enableCdpDomain(tab.id, "Debugger");
  await cdp(tab.id, "Debugger.pause");
  // Best-effort wait for the Debugger.paused event to populate the cached stack (MODE_PAUSED is
  // registered by the event branch; an already-resumed page simply returns the requested state).
  const deadline = Date.now() + 800;
  while (Date.now() < deadline) {
    if (pausedTabs.has(tab.id)) break;
    await sleep(30);
  }
  const paused = pausedTabs.get(tab.id);
  if (!paused) return { paused: true, reason: "requested", callFrames: [], eventPending: true };
  return { paused: true, reason: paused.reason, callFrames: paused.callFrames, timestamp: paused.timestamp };
}

async function chromeResume(params) {
  const tab = await getTabByParams(params);
  if (!pausedTabs.has(tab.id)) {
    return { resumed: false, paused: false, note: "page is not paused" };
  }
  await cdp(tab.id, "Debugger.resume");
  pausedTabs.delete(tab.id);
  unregisterMode(tab.id, MODE_PAUSED);
  return { resumed: true, paused: false };
}

async function chromeStep(params) {
  const tab = await getTabByParams(params);
  if (!pausedTabs.has(tab.id)) {
    throw new Error("chrome_step requires a paused page — call chrome_pause or hit a breakpoint first");
  }
  const action = String(params.action || "into");
  const method = action === "out" ? "Debugger.stepOut" : action === "over" ? "Debugger.stepOver" : "Debugger.stepInto";
  await cdp(tab.id, method);
  // A step fires resumed + paused; wait briefly for the new paused stack (best-effort).
  const deadline = Date.now() + 800;
  while (Date.now() < deadline) {
    if (pausedTabs.has(tab.id)) break;
    await sleep(30);
  }
  const updated = pausedTabs.get(tab.id);
  return {
    action,
    stepped: true,
    callFrames: updated ? updated.callFrames : [],
    reason: updated ? updated.reason : null,
  };
}

async function chromeGetCallStack(params) {
  const tab = await getTabByParams(params);
  const paused = pausedTabs.get(tab.id);
  if (!paused) throw new Error("chrome_get_call_stack requires a paused page — call chrome_pause or hit a breakpoint first");
  await attachDebugger(tab.id);
  await enableCdpDomain(tab.id, "Debugger");
  // Enrich each cached frame with scope value previews via Runtime.getProperties on the debugger-
  // held scope objects (valid while paused; DevTools does the same). Bounded: frames <= 50,
  // scopes <= 3, properties <= 20 per scope, previews capped.
  const frames = [];
  for (const cf of paused.callFrames.slice(0, PAUSED_FRAMES_MAX)) {
    const frame = {
      callFrameId: cf.callFrameId || null,
      functionName: cf.functionName || "",
      url: cf.url || "",
      scriptId: cf.scriptId || null,
      lineNumber: cf.lineNumber ?? null,
      columnNumber: cf.columnNumber ?? null,
      scopes: [],
    };
    const scopeChain = Array.isArray(cf.scopeChain) ? cf.scopeChain.slice(0, PAUSED_SCOPES_PER_FRAME) : [];
    for (const scope of scopeChain) {
      const scopeEntry = { type: String(scope.type || ""), properties: [], overflow: false };
      if (scope.object && scope.object.objectId) {
        try {
          const props = await cdp(tab.id, "Runtime.getProperties", {
            objectId: scope.object.objectId,
            ownProperties: true,
            generatePreview: true,
            nonIndexedPropertiesOnly: true,
          });
          const list = Array.isArray(props?.result) ? props.result : [];
          for (const p of list.slice(0, CALLSTACK_SCOPE_PROPERTIES_MAX)) {
            scopeEntry.properties.push({
              name: String(p?.name || ""),
              value: capRemotePreview(p?.value),
              enumerable: p?.enumerable !== false,
              writable: p?.writable === true,
            });
          }
          scopeEntry.overflow = list.length > CALLSTACK_SCOPE_PROPERTIES_MAX;
        } catch {
          scopeEntry.error = "scope inspection failed";
        }
      }
      frame.scopes.push(scopeEntry);
    }
    frames.push(frame);
  }
  return { paused: true, reason: paused.reason, timestamp: paused.timestamp, frames, frameCount: frames.length };
}

async function chromeEvaluateInFrame(params) {
  const tab = await getTabByParams(params);
  if (!pausedTabs.has(tab.id)) {
    throw new Error("chrome_evaluate_in_frame requires a paused page — call chrome_pause or hit a breakpoint first");
  }
  if (!params.callFrameId) throw new Error("chrome_evaluate_in_frame requires callFrameId from chrome_get_call_stack");
  if (!params.expression) throw new Error("chrome_evaluate_in_frame requires expression");
  await attachDebugger(tab.id);
  await enableCdpDomain(tab.id, "Debugger");
  const res = await cdp(tab.id, "Debugger.evaluateOnCallFrame", {
    callFrameId: String(params.callFrameId),
    expression: params.expression,
    returnByValue: params.returnByValue !== false,
    generatePreview: true,
    silent: true,
  });
  if (res.exceptionDetails) {
    return {
      ok: false,
      exception: {
        text: String(res.exceptionDetails.text || "Error"),
        description: String(res.exceptionDetails.exception?.description || res.exceptionDetails.exception?.value || "").slice(0, 2000),
        lineNumber: typeof res.exceptionDetails.lineNumber === "number" ? res.exceptionDetails.lineNumber : null,
      },
    };
  }
  return { ok: true, result: capRemotePreview(res.result) };
}

async function chromeGetScriptSource(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  await enableCdpDomain(tab.id, "Debugger");
  const inventory = scriptInventoryPerTab.get(tab.id);
  if (params.list === true || !params.scriptId) {
    const scripts = inventory ? Array.from(inventory.values()) : [];
    // Metadata only — never the source text in list mode (payload discipline, risk #4).
    return { listed: true, count: scripts.length, scripts: scripts.map((s) => ({ ...s })) };
  }
  const res = await cdp(tab.id, "Debugger.getScriptSource", { scriptId: String(params.scriptId) });
  if (!res || typeof res.scriptSource !== "string") {
    throw new Error(`Debugger.getScriptSource returned no source for scriptId ${params.scriptId} (script may have been collected)`);
  }
  const truncated = res.scriptSource.length > SCRIPT_SOURCE_MAX_CHARS;
  const source = truncated
    ? res.scriptSource.slice(0, SCRIPT_SOURCE_MAX_CHARS) + `\n[truncated ${res.scriptSource.length - SCRIPT_SOURCE_MAX_CHARS} chars]`
    : res.scriptSource;
  const meta = inventory ? inventory.get(String(params.scriptId)) || null : null;
  return { scriptId: String(params.scriptId), url: meta?.url || "", source, truncated, meta };
}

async function chromeSetPauseOnExceptions(params) {
  const tab = await getTabByParams(params);
  const state = String(params.state || "uncaught"); // contract: default "uncaught" (risk #5)
  if (!["none", "uncaught", "all"].includes(state)) {
    throw new Error(`Invalid pause-on-exceptions state: ${state} (use none | uncaught | all)`);
  }
  await attachDebugger(tab.id);
  await enableCdpDomain(tab.id, "Debugger");
  await cdp(tab.id, "Debugger.setPauseOnExceptions", { state });
  if (state === "none") {
    pauseOnExceptionsPerTab.delete(tab.id);
    unregisterMode(tab.id, MODE_PAUSE_EXCEPTIONS);
  } else {
    pauseOnExceptionsPerTab.set(tab.id, state);
    registerMode(tab.id, MODE_PAUSE_EXCEPTIONS);
  }
  return { state, tabId: tab.id };
}

// ---- console / exceptions (M6 pull + mode surfaces) -----------------------------------------
async function chromeListJsExceptions(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  // Lazy Runtime.enable so the exceptionThrown feed flows; the ring fills while the domain stays
  // enabled (until the idle detach) and survives until cleared.
  await enableCdpDomain(tab.id, "Runtime").catch(() => undefined);
  const ring = runtimeExceptionsPerTab.get(tab.id) || [];
  const cleared = params.clear === true ? ring.length : 0;
  if (params.clear === true) runtimeExceptionsPerTab.delete(tab.id);
  const limit = Math.min(Math.max(Number(params.limit) || 0, 0), EXCEPTION_RING_MAX);
  const exceptions = limit > 0 ? ring.slice(-limit) : ring;
  return { exceptions, count: exceptions.length, cleared };
}

function readConsoleCapture(tabId, limit) {
  const consoleRing = consoleEntriesPerTab.get(tabId) || [];
  const exceptionRing = runtimeExceptionsPerTab.get(tabId) || [];
  const logRing = logEntriesPerTab.get(tabId) || [];
  const max = Math.min(Math.max(Number(limit) || 0, 0), CONSOLE_RING_MAX * 3);
  const all = [
    ...consoleRing.map((e) => ({ ...e, family: "console" })),
    ...exceptionRing.map((e) => ({ ...e, family: "exception" })),
    ...logRing.map((e) => ({ ...e, family: "log" })),
  ].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
  const entries = max > 0 ? all.slice(-max) : all;
  return { entries, count: entries.length, totals: { console: consoleRing.length, exceptions: exceptionRing.length, log: logRing.length } };
}

async function chromeConsoleCapture(params) {
  const enabled = params.enabled !== false;
  // Disabling must not spawn an automation window just to turn the mode off.
  const tab = enabled
    ? await getTabByParams(params)
    : await getTabByParams(params, { createOwnedTarget: false }).catch(() => null);
  if (!tab) return { enabled: false, entries: [], count: 0, note: "no tab resolved" };
  if (enabled) {
    await attachDebugger(tab.id);
    consoleCaptureTabs.add(tab.id);
    registerMode(tab.id, MODE_CONSOLE_CAPTURE);
    await enableCdpDomain(tab.id, "Runtime").catch(() => undefined);
    await enableCdpDomain(tab.id, "Log").catch(() => undefined);
  } else {
    consoleCaptureTabs.delete(tab.id);
    unregisterMode(tab.id, MODE_CONSOLE_CAPTURE);
  }
  if (params.clear === true) {
    consoleEntriesPerTab.delete(tab.id);
    logEntriesPerTab.delete(tab.id);
    runtimeExceptionsPerTab.delete(tab.id);
  }
  return { enabled, tabId: tab.id, ...readConsoleCapture(tab.id, params.limit) };
}

async function chromeBrowserLog(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  await enableCdpDomain(tab.id, "Log").catch(() => undefined);
  const ring = logEntriesPerTab.get(tab.id) || [];
  const cleared = params.clear === true ? ring.length : 0;
  if (params.clear === true) logEntriesPerTab.delete(tab.id);
  const limit = Math.min(Math.max(Number(params.limit) || 0, 0), LOG_RING_MAX);
  const entries = limit > 0 ? ring.slice(-limit) : ring;
  return { entries, count: entries.length, cleared };
}

// ---- network deep-dive (M6) -------------------------------------------------------------------
function pickCapturedRequest(stored, params) {
  if (params.requestId) {
    const entry = stored.get(String(params.requestId));
    if (entry) return { requestId: String(params.requestId), entry, ambiguous: [] };
  }
  const needle = params.requestUrlIncludes ? String(params.requestUrlIncludes) : null;
  if (needle) {
    const matches = [];
    for (const entry of stored.values()) {
      if (entry.url && entry.url.includes(needle)) matches.push(entry);
    }
    if (matches.length) {
      const latest = matches[matches.length - 1];
      return { requestId: latest.requestId, entry: latest, ambiguous: matches.length > 1 ? matches.slice(0, 5).map((m) => m.requestId) : [] };
    }
  }
  throw new Error("Specify requestId or requestUrlIncludes for the request to analyze");
}

function originOfUrl(url) {
  try { return new URL(url).origin; } catch { return null; }
}

async function chromeNetworkCause(params) {
  const tab = await getTabByParams(params);
  const stored = cdpNetworkEntries.get(tab.id);
  if (!stored || stored.size === 0) {
    throw new Error("No CDP network entries captured for this tab — enable chrome_network_capture and reload the page first");
  }
  const { requestId, entry, ambiguous } = pickCapturedRequest(stored, params);
  const result = {
    requestId,
    url: entry.url,
    method: entry.method,
    resourceType: entry.resourceType,
    status: entry.status ?? null,
    statusText: entry.statusText ?? "",
    mimeType: entry.mimeType ?? "",
    fromCache: entry.fromCache === true,
    initiator: entry.initiator ?? null,
    redirects: Array.isArray(entry.redirects) ? entry.redirects : [],
    requestHeaders: entry.requestExtraInfo?.headers ?? entry.requestHeaders ?? [],
    associatedCookies: entry.requestExtraInfo?.associatedCookies ?? [],
    blockedRequestCookies: entry.requestExtraInfo?.blockedRequestCookies ?? [],
    responseHeaders: entry.responseExtraInfo?.headers ?? entry.responseHeaders ?? [],
    blockedCookies: entry.responseExtraInfo?.blockedCookies ?? [],
    securityDetails: entry.securityDetails ?? null,
    failure: {
      errorText: entry.errorText ?? null,
      blockedReason: entry.blockedReason ?? null,
      canceled: entry.canceled === true,
      corsErrorStatus: entry.corsErrorStatus ?? null,
    },
    timings: entry.timings ?? {},
    durationMs: entry.durationMs ?? null,
    ambiguous,
  };
  // Best-effort certificate chain for the request origin (Network.getCertificate is a
  // browser-level read — safe while paused).
  try {
    const origin = originOfUrl(entry.url);
    if (origin) {
      const cert = await cdp(tab.id, "Network.getCertificate", { origin }).catch(() => null);
      if (cert && Array.isArray(cert.tableNames)) result.certificateChain = cert.tableNames.slice(0, 10);
    }
  } catch {}
  return result;
}

async function chromeNetworkHeaders(params) {
  const tab = await getTabByParams(params);
  const hasHeaders = params.headers && typeof params.headers === "object" && Object.keys(params.headers).length > 0;
  if (params.clear === true || !hasHeaders) {
    headersPerTab.delete(tab.id);
    unregisterMode(tab.id, MODE_HEADERS);
    if (attachedTabs.has(tab.id)) {
      try { await cdp(tab.id, "Network.setExtraHTTPHeaders", { headers: {} }); } catch {}
    }
    return { injected: [], clear: true, summary: { count: 0, names: [] } };
  }
  const headers = {};
  for (const [name, value] of Object.entries(params.headers)) {
    const n = String(name).trim();
    if (n) headers[n] = String(value);
  }
  if (!Object.keys(headers).length) return { injected: [], clear: false, summary: { count: 0, names: [] } };
  await attachDebugger(tab.id);
  await enableNetworkDomain(tab.id).catch(() => undefined);
  await cdp(tab.id, "Network.setExtraHTTPHeaders", { headers });
  headersPerTab.set(tab.id, headers);
  registerMode(tab.id, MODE_HEADERS);
  // Redaction (risk #10): header VALUES never leave the SW; only names + count are reported.
  return { injected: Object.keys(headers), clear: false, summary: { count: Object.keys(headers).length, names: Object.keys(headers) } };
}

async function disableIntercept(tabId) {
  const st = interceptPerTab.get(tabId);
  if (st) {
    for (const p of st.paused.values()) clearTimeout(p.timer);
    st.paused.clear();
  }
  interceptPerTab.delete(tabId);
  unregisterMode(tabId, MODE_INTERCEPT);
  if (attachedTabs.has(tabId)) {
    try { await cdp(tabId, "Fetch.disable"); } catch {}
  }
}

async function resolveInterceptedRequest(tabId, params) {
  const st = interceptPerTab.get(tabId);
  if (!st) throw new Error("No interception active on this tab — start it with chrome_network_intercept action=on first");
  const requestId = params.requestId !== undefined ? String(params.requestId) : "";
  if (!requestId) throw new Error("chrome_network_intercept resolve requires requestId");
  const paused = st.paused.get(requestId);
  if (!paused) throw new Error(`Request ${requestId} is not currently paused by Fetch interception`);
  clearTimeout(paused.timer);
  st.paused.delete(requestId);
  const resolveAction = String(params.resolveAction || "continue");
  try {
    if (resolveAction === "fail") {
      const errorReason = String(params.errorReason || "BlockedByClient");
      await cdp(tabId, "Fetch.failRequest", { requestId, errorReason });
    } else if (resolveAction === "fulfill") {
      await cdp(tabId, "Fetch.fulfillRequest", {
        requestId,
        responseCode: Number(params.responseCode) || 200,
        ...(Array.isArray(params.responseHeaders) && params.responseHeaders.length
          ? { responseHeaders: params.responseHeaders.map((h) => ({ name: String(h?.name || ""), value: String(h?.value || "") })) }
          : {}),
        ...(params.body ? { body: String(params.body) } : {}),
      });
    } else {
      await cdp(tabId, "Fetch.continueRequest", { requestId });
    }
    st.resolved.push({ requestId, action: resolveAction, at: Date.now() });
    if (st.resolved.length > INTERCEPT_RESOLVED_MAX) st.resolved.shift();
    return { resolved: true, requestId, action: resolveAction };
  } catch (error) {
    st.paused.set(requestId, paused); // keep the pause alive so the caller can retry
    throw new Error(`Failed to ${resolveAction} request ${requestId}: ${String(error?.message || error)}`);
  }
}

async function chromeNetworkIntercept(params) {
  const action = String(params.action || "on");
  const tab = await getTabByParams(params);
  if (action === "off") {
    await disableIntercept(tab.id);
    return { enabled: false, patterns: [], pausedCount: 0 };
  }
  if (action === "list") {
    const st = interceptPerTab.get(tab.id);
    return {
      enabled: !!st,
      patterns: st ? st.patterns.slice() : [],
      paused: st ? Array.from(st.paused.values()).map((p) => ({ requestId: p.requestId, url: p.url, method: p.method, resourceType: p.resourceType, pausedAt: p.pausedAt })) : [],
      pausedCount: st ? st.paused.size : 0,
      resolvedCount: st ? st.resolved.length : 0,
    };
  }
  if (action === "resolve") {
    return resolveInterceptedRequest(tab.id, params);
  }
  if (action !== "on") throw new Error(`Unknown intercept action: ${action} (use on | off | list | resolve)`);
  const patterns = Array.isArray(params.patterns) && params.patterns.length ? params.patterns.map((p) => String(p)) : ["*"];
  await attachDebugger(tab.id);
  // Fetch.enable carries the patterns AND enables the domain — never send a bare Fetch.enable
  // (an empty pattern set pauses every request).
  await cdp(tab.id, "Fetch.enable", { patterns: patterns.map((urlPattern) => ({ urlPattern })) });
  interceptPerTab.set(tab.id, { patterns, paused: new Map(), resolved: [] });
  registerMode(tab.id, MODE_INTERCEPT);
  return { enabled: true, patterns, pausedCount: 0, note: "paused requests auto-continue after 30s" };
}

async function chromeWebsocketMessages(params) {
  const tab = await getTabByParams(params);
  const ring = wsFramesPerTab.get(tab.id) || [];
  const totalCaptured = ring.length;
  const cleared = params.clear === true ? totalCaptured : 0;
  if (params.clear === true) wsFramesPerTab.delete(tab.id);
  const limit = Math.min(Math.max(Number(params.limit) || 0, 0), WS_FRAMES_MAX);
  const frames = limit > 0 ? ring.slice(-limit) : ring;
  return { frames, count: frames.length, totalCaptured, cleared, captureMode: networkModeTabs.has(tab.id) };
}

// ==========================================================================
// P1B batch: CSS/A11y + input/events + storage/system/visual/perf
// (TOOL_CONTRACTS §6 rows 22-27, 43, 45-59 / gap report §5.1 + §5.5-5.8)
// ==========================================================================

// ---- pure helpers (vm-testable) -------------------------------------------
function cssStyleProperties(style) {
  if (!style || typeof style !== "object") return [];
  return (Array.isArray(style.cssProperties) ? style.cssProperties : []).slice(0, 100).map((p) => ({
    name: String(p?.name ?? ""),
    value: String(p?.value ?? ""),
    important: p?.important === true,
    implicit: p?.implicit === true,
  }));
}

function cssSelectorTextOf(rule) {
  if (!rule || typeof rule !== "object") return "";
  const list = rule.selectorList;
  if (list && typeof list.text === "string") return list.text;
  if (list && Array.isArray(list.selectors)) return list.selectors.map((s) => String(s?.text ?? "")).join(", ");
  return "";
}

function cssSpecificityOf(rule) {
  const list = rule?.selectorList;
  const sel = Array.isArray(list?.selectors) ? list.selectors[0] : null;
  const spec = sel?.specificity;
  if (!spec) return null;
  return { a: spec.a ?? 0, b: spec.b ?? 0, c: spec.c ?? 0 };
}

function axValueText(v) {
  if (!v || typeof v !== "object") return "";
  if (v.value === undefined) return "";
  return typeof v.value === "string" ? v.value.slice(0, 200) : String(v.value).slice(0, 200);
}

function normalizeAxNode(node, depthLeft) {
  if (!node || typeof node !== "object") return null;
  return {
    nodeId: String(node.nodeId ?? ""),
    ignored: node.ignored === true,
    ignoredReasons: Array.isArray(node.ignoredReasons) ? node.ignoredReasons.slice(0, 5).map((r) => String(r?.reason ?? "")) : [],
    role: axValueText(node.role),
    name: axValueText(node.name),
    description: axValueText(node.description),
    value: axValueText(node.value),
    properties: Array.isArray(node.properties) ? node.properties.slice(0, 20).map((p) => ({ name: String(p?.name ?? ""), value: axValueText(p?.value) })) : [],
    childIds: depthLeft > 0 && Array.isArray(node.childIds) ? node.childIds.slice(0, 50) : [],
    backendDOMNodeId: typeof node.backendDOMNodeId === "number" ? node.backendDOMNodeId : null,
    frameId: node.frameId ? String(node.frameId) : null,
  };
}

function buildAxTreeSummary(nodes, maxRoles) {
  const roles = {};
  let ignored = 0;
  for (const n of nodes) {
    if (!n) continue;
    if (n.ignored) ignored++;
    const role = String(n.role || "none");
    roles[role] = (roles[role] || 0) + 1;
  }
  const roleList = Object.entries(roles)
    .map(([role, count]) => ({ role, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, maxRoles || AX_SUMMARY_ROLES_MAX);
  return { total: nodes.length, ignored, roleCounts: roleList };
}

// Top-self-time table for a Profiler.stop CPU profile (risk #4: summary first).
function summarizeCpuProfile(profile, maxFrames) {
  if (!profile || typeof profile !== "object") return { selfTimeByFunction: [], totalTimeUs: 0, sampleCount: 0, rowCount: 0 };
  const nodes = Array.isArray(profile.nodes) ? profile.nodes : [];
  const byId = new Map();
  for (const n of nodes) if (n && typeof n.id === "number") byId.set(n.id, n);
  const samples = Array.isArray(profile.samples) ? profile.samples : [];
  const deltas = Array.isArray(profile.timeDeltas) ? profile.timeDeltas : [];
  const selfTimeUs = new Map();
  for (let i = 0; i < samples.length && i < deltas.length; i++) {
    const id = samples[i];
    const delta = deltas[i];
    if (typeof id !== "number" || typeof delta !== "number") continue;
    selfTimeUs.set(id, (selfTimeUs.get(id) || 0) + delta);
  }
  let totalTimeUs = 0;
  for (const d of deltas) if (typeof d === "number") totalTimeUs += d;
  if (totalTimeUs === 0 && typeof profile.endTime === "number") totalTimeUs = profile.endTime - (profile.startTime || 0);
  const rows = [];
  for (const [nodeId, us] of selfTimeUs) {
    const node = byId.get(nodeId);
    const cf = node?.callFrame || {};
    rows.push({
      nodeId,
      functionName: String(cf.functionName || "(anonymous)"),
      url: String(cf.url || ""),
      lineNumber: typeof cf.lineNumber === "number" ? cf.lineNumber : null,
      columnNumber: typeof cf.columnNumber === "number" ? cf.columnNumber : null,
      selfTimeUs: us,
      selfTimeMs: us / 1000,
      pct: totalTimeUs > 0 ? Math.round((us / totalTimeUs) * 1000) / 10 : 0,
    });
  }
  rows.sort((a, b) => b.selfTimeUs - a.selfTimeUs);
  return {
    selfTimeByFunction: maxFrames ? rows.slice(0, maxFrames) : rows,
    totalTimeUs,
    sampleCount: samples.length,
    rowCount: rows.length,
  };
}

// Per-file unused-byte tables for Profiler.getBestEffortCoverage + CSS.takeCoverageDelta.
function buildCoverageTables(jsCoverage, cssCoverage, maxFiles) {
  const files = new Map();
  const get = (url, kind) => {
    let e = files.get(url);
    if (!e) { e = { url, usedBytes: 0, unusedBytes: 0, totalBytes: 0, kind, functions: [] }; files.set(url, e); }
    return e;
  };
  const scripts = Array.isArray(jsCoverage?.result) ? jsCoverage.result : [];
  for (const s of scripts) {
    const url = String(s?.url || "");
    if (!url) continue;
    // First-seen data source wins for kind; a CSS rule over the same URL must not
    // re-label a JS entry (and vice versa) once bytes from the other source exist.
    const entry = get(url, "js");
    let total = 0;
    let used = 0;
    for (const fn of Array.isArray(s.functions) ? s.functions : []) {
      let fnUsed = 0;
      let fnTotal = 0;
      for (const r of Array.isArray(fn.ranges) ? fn.ranges : []) {
        const len = Math.max(0, Number(r?.endOffset) - Number(r?.startOffset));
        fnTotal += len;
        if (r?.count > 0) fnUsed += len;
      }
      used += fnUsed;
      total += fnTotal;
      if (fnTotal > 0) entry.functions.push({ functionName: String(fn?.functionName || "(anonymous)"), totalBytes: fnTotal, unusedBytes: Math.max(0, fnTotal - fnUsed) });
    }
    entry.usedBytes += used;
    entry.unusedBytes += Math.max(0, total - used);
    entry.totalBytes += total;
  }
  const rules = Array.isArray(cssCoverage?.coverage) ? cssCoverage.coverage : [];
  for (const r of rules) {
    const url = String(r?.url || "");
    if (!url) continue;
    const entry = get(url, "css");
    const len = Math.max(0, Number(r?.endOffset) - Number(r?.startOffset));
    if (r?.used === true) entry.usedBytes += len;
    else entry.unusedBytes += len;
    entry.totalBytes += len;
  }
  const list = Array.from(files.values());
  list.sort((a, b) => b.unusedBytes - a.unusedBytes);
  const capped = maxFiles ? list.slice(0, maxFiles) : list;
  return capped.map((f) => ({ ...f, unusedPct: f.totalBytes > 0 ? Math.round((f.unusedBytes / f.totalBytes) * 1000) / 10 : 0 }));
}

// Send a CDP command with a caller-chosen timeout (printToPDF / target.evaluate need longer
// than the default cdpRaw 5s window; worker-target attaches use { targetId } debuggees).
async function cdpSend(debuggeeOrTab, method, params, timeoutMs) {
  const debuggee = typeof debuggeeOrTab === "number" ? (attachedTabs.get(debuggeeOrTab)?.debuggee || { tabId: debuggeeOrTab }) : debuggeeOrTab;
  return withTimeout(new Promise((resolve, reject) => {
    chrome.debugger.sendCommand(debuggee, method, params || {}, (result) => {
      if (chrome.runtime.lastError) reject(new Error(`${method}: ${chrome.runtime.lastError.message}`));
      else resolve(result);
    });
  }), timeoutMs || CDP_COMMAND_TIMEOUT_MS, `CDP ${method}`);
}

// ---- CSS cluster ----------------------------------------------------------
// css.matchedRules — chrome_matched_css_rules: cascade (matched rules + inline + inheritance).
async function chromeMatchedCssRules(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  const pauseNote = await ensurePageUsable(tab.id, "matched css rules");
  await enableCdpDomain(tab.id, "CSS");
  const resolved = await resolveCdpNode(tab.id, params);
  try {
    const matchedRes = await cdp(tab.id, "CSS.getMatchedStylesForNode", { nodeId: resolved.nodeId });
    const inlineRes = await cdp(tab.id, "CSS.getInlineStylesForNode", { nodeId: resolved.nodeId });
    const rules = [];
    let truncated = false;
    const pushRules = (group, list, origin, status) => {
      if (truncated || !Array.isArray(list)) return;
      for (const item of list) {
        const rule = item?.rule || item;
        if (!rule || typeof rule !== "object") continue;
        rules.push({
          group,
          origin: String(origin || rule?.origin || "author"),
          status: String(status || ""),
          selectorText: cssSelectorTextOf(rule) || null,
          specificity: cssSpecificityOf(rule),
          properties: cssStyleProperties(rule.style),
          importantCount: (Array.isArray(rule.style?.cssProperties) ? rule.style.cssProperties : []).filter((p) => p?.important === true).length,
        });
        if (rules.length >= CSS_MATCHED_RULES_MAX) { truncated = true; break; }
      }
    };
    pushRules("matched", matchedRes?.matchedCSSRules);
    // Inherited styles, outer-first (closest ancestor last = strongest).
    const inherited = Array.isArray(matchedRes?.inherited) ? matchedRes.inherited : [];
    for (const entry of inherited) {
      pushRules("inherited", entry?.matchedCSSRules);
      if (truncated) break;
    }
    // Pseudo-element matches (:before/:after/::marker) when the caller opts in.
    if (params.pseudoElements === true && Array.isArray(matchedRes?.pseudoElements)) {
      for (const pe of matchedRes.pseudoElements) {
        const pseudoType = String(pe?.pseudoType ?? "");
        pushRules(`pseudo-element:${pseudoType}`, pe?.matches);
        if (truncated) break;
      }
    }
    let inlineStyle = null;
    let attributesStyle = null;
    if (inlineRes?.inlineStyle) inlineStyle = { properties: cssStyleProperties(inlineRes.inlineStyle), cssText: String(inlineRes.inlineStyle.cssText ?? "").slice(0, 4000) };
    if (inlineRes?.attributesStyle) attributesStyle = cssStyleProperties(inlineRes.attributesStyle);
    let tag = null;
    try {
      const described = await cdp(tab.id, "DOM.describeNode", { nodeId: resolved.nodeId, depth: 0 });
      tag = described?.node?.nodeName ?? null;
    } catch {}
    const result = { node: { uid: params.uid ?? null, selector: params.selector ?? null, tag }, matchedRules: rules, inlineStyle, attributesStyle, truncated };
    if (pauseNote) result.pausedAutoResumed = pauseNote;
    return result;
  } finally {
    await cdp(tab.id, "Runtime.releaseObject", { objectId: resolved.objectId }).catch(() => undefined);
  }
}

// css.pseudoState — chrome_force_pseudo_state: force :hover/:focus/... on a node (MODE_PSEUDO).
const PSEUDO_CLASS_VALUES = ["active", "focus", "hover", "visited", "focus-visible", "focus-within", "target"];

async function chromeForcePseudoState(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  const pauseNote = await ensurePageUsable(tab.id, "force pseudo state");
  await enableCdpDomain(tab.id, "CSS");
  const classes = Array.isArray(params.forcedPseudoClasses)
    ? params.forcedPseudoClasses.map((c) => String(c)).filter((c) => PSEUDO_CLASS_VALUES.includes(c)).slice(0, 10)
    : [];
  const resolving = (params.uid || params.selector) ? params : (forcedPseudoPerTab.get(tab.id) || null);
  if (params.clear === true && !resolving) {
    forcedPseudoPerTab.delete(tab.id);
    unregisterMode(tab.id, MODE_PSEUDO);
    return { node: null, forcedPseudoClasses: [], active: false, cleared: true, pausedAutoResumed: pauseNote };
  }
  if (!resolving) throw new Error("chrome_force_pseudo_state requires uid/selector (or an active force to clear)");
  const resolved = await resolveCdpNode(tab.id, resolving);
  try {
    const applied = params.clear === true ? [] : classes;
    await cdp(tab.id, "CSS.forcePseudoState", { nodeId: resolved.nodeId, forcedPseudoClasses: applied });
    if (params.clear === true) {
      forcedPseudoPerTab.delete(tab.id);
      unregisterMode(tab.id, MODE_PSEUDO);
    } else if (applied.length) {
      forcedPseudoPerTab.set(tab.id, { uid: params.uid ?? null, selector: params.selector ?? null, forcedPseudoClasses: applied });
      registerMode(tab.id, MODE_PSEUDO);
    } else {
      forcedPseudoPerTab.delete(tab.id);
      unregisterMode(tab.id, MODE_PSEUDO);
    }
    const result = { node: { uid: params.uid ?? null, selector: params.selector ?? null }, forcedPseudoClasses: applied, active: applied.length > 0, cleared: params.clear === true };
    if (pauseNote) result.pausedAutoResumed = pauseNote;
    return result;
  } finally {
    await cdp(tab.id, "Runtime.releaseObject", { objectId: resolved.objectId }).catch(() => undefined);
  }
}

// css.mediaQueries — chrome_media_queries: evaluate all document media queries.
async function chromeMediaQueries(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  const pauseNote = await ensurePageUsable(tab.id, "media queries");
  await enableCdpDomain(tab.id, "CSS");
  const res = await cdp(tab.id, "CSS.getMediaQueries", {});
  const medias = Array.isArray(res?.medias) ? res.medias : [];
  const queries = [];
  for (const m of medias) {
    queries.push({
      text: String(m?.text ?? ""),
      source: String(m?.source ?? ""),
      sourceURL: m?.sourceURL ? String(m.sourceURL) : null,
      range: m?.range ?? null,
      mediaList: Array.isArray(m?.mediaList) ? m.mediaList.slice(0, 20).map((q) => ({ text: String(q?.text ?? ""), source: String(q?.source ?? "") })) : [],
    });
    if (queries.length >= CSS_MEDIA_QUERIES_MAX) break;
  }
  const result = { queries, count: queries.length, truncated: medias.length > CSS_MEDIA_QUERIES_MAX };
  if (pauseNote) result.pausedAutoResumed = pauseNote;
  return result;
}

// css.backgroundColors — chrome_background_colors: effective bg-color stack + contrast.
async function chromeBackgroundColors(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  const pauseNote = await ensurePageUsable(tab.id, "background colors");
  await enableCdpDomain(tab.id, "CSS");
  const resolved = await resolveCdpNode(tab.id, params);
  try {
    const res = await cdp(tab.id, "CSS.getBackgroundColors", { nodeId: resolved.nodeId });
    const result = {
      node: { uid: params.uid ?? null, selector: params.selector ?? null },
      backgroundColors: Array.isArray(res?.backgroundColors) ? res.backgroundColors : [],
      computedFontSize: typeof res?.computedFontSize === "string" ? res.computedFontSize : null,
      computedFontWeight: typeof res?.computedFontWeight === "string" ? res.computedFontWeight : null,
      contrastTextColor: typeof res?.contrastTextColor === "string" ? res.contrastTextColor : null,
    };
    if (pauseNote) result.pausedAutoResumed = pauseNote;
    return result;
  } finally {
    await cdp(tab.id, "Runtime.releaseObject", { objectId: resolved.objectId }).catch(() => undefined);
  }
}

// css.platformFonts — chrome_platform_fonts: rendered platform fonts for a node.
async function chromePlatformFonts(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  const pauseNote = await ensurePageUsable(tab.id, "platform fonts");
  await enableCdpDomain(tab.id, "CSS");
  const resolved = await resolveCdpNode(tab.id, params);
  try {
    const res = await cdp(tab.id, "CSS.getPlatformFontsForNode", { nodeId: resolved.nodeId });
    const fonts = Array.isArray(res?.fonts) ? res.fonts : [];
    const result = {
      node: { uid: params.uid ?? null, selector: params.selector ?? null },
      fonts: fonts.slice(0, 100).map((f) => ({
        familyName: String(f?.familyName ?? ""),
        isCustomFont: f?.isCustomFont === true,
        glyphCount: typeof f?.glyphCount === "number" ? f.glyphCount : null,
      })),
      count: fonts.length,
    };
    if (pauseNote) result.pausedAutoResumed = pauseNote;
    return result;
  } finally {
    await cdp(tab.id, "Runtime.releaseObject", { objectId: resolved.objectId }).catch(() => undefined);
  }
}

// ---- Accessibility cluster -------------------------------------------------
// a11y.tree — chrome_a11y_tree: engine AX tree with depth pruning + summary-only cap.
async function chromeA11yTree(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  const pauseNote = await ensurePageUsable(tab.id, "a11y tree");
  await enableCdpDomain(tab.id, "Accessibility");
  const depth = Math.max(0, Math.min(AX_TREE_DEPTH_MAX, Number(params.depth) || AX_TREE_DEPTH_MAX));
  const res = await cdp(tab.id, "Accessibility.getFullAXTree", { depth });
  const rawNodes = Array.isArray(res?.nodes) ? res.nodes : [];
  let nodes = rawNodes.map((n) => normalizeAxNode(n, depth)).filter(Boolean);
  let summaryOnly = false;
  if (nodes.length > AX_TREE_MAX_NODES) {
    nodes = nodes.slice(0, AX_TREE_MAX_NODES);
    summaryOnly = true;
  }
  const summary = buildAxTreeSummary(nodes);
  const result = { nodes, summary, depth, summaryOnly, pausedAutoResumed: pauseNote || undefined };
  return result;
}

// a11y.node — chrome_a11y_node: per-element AX details (ignored reasons, role, name).
async function chromeA11yNode(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  const pauseNote = await ensurePageUsable(tab.id, "a11y node");
  await enableCdpDomain(tab.id, "Accessibility");
  await enableCdpDomain(tab.id, "DOM");
  const resolved = await resolveCdpNode(tab.id, params);
  try {
    const res = await cdp(tab.id, "Accessibility.getPartialAXTree", { nodeId: resolved.nodeId, fetchRelatives: true });
    const raw = Array.isArray(res?.nodes) ? res.nodes[0] : null;
    if (!raw) throw new Error("No accessibility node found for the element (it may be hidden or display:none)");
    const node = normalizeAxNode(raw, 1);
    node.ignoredReasons = Array.isArray(raw.ignoredReasons) ? raw.ignoredReasons.slice(0, 5).map((r) => ({
      reason: String(r?.reason ?? ""),
      relatedNodeIds: Array.isArray(r?.relatedNodes) ? r.relatedNodes.map((rn) => String(rn?.backendDOMNodeId ?? "")).filter(Boolean) : [],
    })) : [];
    const result = { node: { uid: params.uid ?? null, selector: params.selector ?? null }, ax: node };
    if (pauseNote) result.pausedAutoResumed = pauseNote;
    return result;
  } finally {
    await cdp(tab.id, "Runtime.releaseObject", { objectId: resolved.objectId }).catch(() => undefined);
  }
}

// ---- input/events cluster --------------------------------------------------
// page.mutationWait — chrome_mutation_wait: MutationObserver-based wait via snapshot_injected.
async function chromeMutationWait(params) {
  const tab = await getTabByParams(params);
  const pauseNote = await ensurePageUsable(tab.id, "mutation wait");
  const timeoutMs = Math.min(Math.max(Number(params.timeoutMs) || 10_000, 100), MUTATION_WAIT_MAX_MS);
  const maxRecords = Math.min(Math.max(Number(params.maxRecords) || MUTATION_WAIT_MAX_RECORDS, 1), MUTATION_WAIT_MAX_RECORDS);
  const attributeFilter = Array.isArray(params.attributeFilter) ? params.attributeFilter.map((a) => String(a)).slice(0, 20) : [];
  const frameUid = params.uid ? parseFrameUid(params.uid) : null;
  const frameId = frameUid ? frameUid.frameId : 0;
  const localUid = frameUid ? frameUid.localUid : (params.uid ?? null);
  const expression = `(async () => {
    const selector = ${JSON.stringify(params.selector ?? null)};
    const uid = ${JSON.stringify(localUid ?? null)};
    const state = window.__PI_CHROME_STATE__;
    const el = uid && state && state.elements ? state.elements[uid] : (selector ? document.querySelector(selector) : null);
    if (!el) return { missing: true };
    if (!el.isConnected) return { stale: true };
    if (typeof window.__piChromeWaitForMutation !== "function") return { unavailable: true };
    return await window.__piChromeWaitForMutation(el, {
      attributeFilter: ${JSON.stringify(attributeFilter)},
      childList: ${params.childList === true},
      subtree: ${params.subtree !== false},
      timeoutMs: ${timeoutMs},
      maxRecords: ${maxRecords},
    });
  })()`;
  const res = frameId > 0 ? await cdpEvalInFrame(tab, frameId, expression, {}) : await cdpEval(tab.id, expression);
  if (res.exceptionDetails) {
    throw new Error(`chrome_mutation_wait failed: ${cdpExceptionText(res.exceptionDetails) || "evaluation failed"}`);
  }
  const v = res?.result?.value;
  if (v?.stale) {
    throw new Error(`Snapshot uid ${params.uid} refers to an element that is no longer connected to the document — take a fresh chrome_snapshot and retry.`);
  }
  if (v?.missing || v?.unavailable || !v) {
    const reason = params.uid ? `snapshot uid ${params.uid}` : `selector ${params.selector}`;
    throw new Error(`No element found in the live document for ${reason} — take a fresh chrome_snapshot or check the selector.`);
  }
  const result = {
    observed: Array.isArray(v.records) && v.records.length > 0,
    timedOut: v.timedOut === true,
    records: Array.isArray(v.records) ? v.records : [],
    count: Array.isArray(v.records) ? v.records.length : 0,
    observedAttributes: v.observedAttributes || null,
    childList: params.childList === true,
    subtree: params.subtree !== false,
    elapsedMs: v.elapsedMs ?? null,
  };
  if (pauseNote) result.pausedAutoResumed = pauseNote;
  return result;
}

// debug.xhrBreak — chrome_capture_fetch_stack: temp XHR breakpoint + stack + auto-resume.
async function chromeCaptureFetchStack(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  await enableCdpDomain(tab.id, "Debugger");
  await enableCdpDomain(tab.id, "DOMDebugger");
  const url = params.url ? String(params.url) : "*";
  const waitMs = Math.min(Math.max(Number(params.timeoutMs) || 10_000, 100), XHR_BREAK_MAX_WAIT_MS);
  // Register the waiter BEFORE setting the breakpoint so a fast pause cannot race the waiter.
  let waiterEntry = null;
  const waiter = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (xhrBreakWaiters.get(tab.id) === waiterEntry) xhrBreakWaiters.delete(tab.id);
      reject(new Error(`No XHR/fetch to "${url}" within ${waitMs}ms — the temporary breakpoint was removed.`));
    }, waitMs);
    waiterEntry = { resolve, reject, timer, url };
    xhrBreakWaiters.set(tab.id, waiterEntry);
  });
  let breakpointId = null;
  try {
    const res = await cdp(tab.id, "DOMDebugger.setXHRBreakpoint", { url });
    breakpointId = typeof res?.breakpointId === "string" ? res.breakpointId : null;
    await waiter;
    const paused = pausedTabs.get(tab.id);
    const frames = paused ? paused.callFrames : [];
    const stack = frames.map((f) => ({
      functionName: f.functionName,
      url: f.url,
      lineNumber: f.lineNumber,
      columnNumber: f.columnNumber,
    }));
    // Auto-resume (rail): the pause served its purpose; never leave the page paused.
    if (pausedTabs.delete(tab.id)) unregisterMode(tab.id, MODE_PAUSED);
    await cdp(tab.id, "Debugger.resume", {}).catch(() => undefined);
    return { breakpointed: true, url, stack, frameCount: stack.length, breakpointId };
  } finally {
    xhrBreakWaiters.delete(tab.id);
    if (breakpointId) await cdp(tab.id, "DOMDebugger.removeXHRBreakpoint", { breakpointId }).catch(() => undefined);
  }
}

// input.setIgnore — chrome_input_lock: suppress user input while automating (auto-clear on detach).
async function chromeInputLock(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  const ignore = params.ignore === true;
  await cdp(tab.id, "Input.setIgnoreInputEvents", { ignore });
  if (ignore) {
    inputLockTabs.add(tab.id);
    registerMode(tab.id, MODE_INPUT_LOCK);
  } else {
    inputLockTabs.delete(tab.id);
    unregisterMode(tab.id, MODE_INPUT_LOCK);
  }
  return { ignoring: ignore, autoClearOnDetach: true };
}

// page.gesture — chrome_touch_gesture: multi-touch + pinch/scroll gestures.
async function chromeTouchGesture(params) {
  const tab = await getTabByParams(params);
  const pauseNote = await ensurePageUsable(tab.id, "touch gesture");
  await attachDebugger(tab.id);
  const type = String(params.type || "tap");
  // Renderer only synthesizes real TouchEvents while touch emulation is on.
  await cdp(tab.id, "Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }).catch(() => undefined);
  const result = { type, input: "chrome" };
  const num = (v) => Number(v);
  if (type === "tap") {
    const x = num(params.x);
    const y = num(params.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("chrome_touch_gesture tap requires numeric x and y");
    const point = { x, y, id: 1, radiusX: 1, radiusY: 1, force: 1 };
    await cdp(tab.id, "Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await cdp(tab.id, "Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    result.x = x; result.y = y;
  } else if (type === "touchMove") {
    const points = Array.isArray(params.points) ? params.points : [];
    if (!points.length) throw new Error("chrome_touch_gesture touchMove requires a points array [{x,y,id?}]");
    const start = points.map((p, i) => ({ x: num(p.x), y: num(p.y), id: typeof p.id === "number" ? p.id : i + 1, radiusX: 1, radiusY: 1, force: 1 }));
    if (start.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))) throw new Error("chrome_touch_gesture points must be numeric");
    await cdp(tab.id, "Input.dispatchTouchEvent", { type: "touchStart", touchPoints: start });
    const moves = Array.isArray(params.movePoints) && params.movePoints.length
      ? params.movePoints.map((p, i) => ({ x: num(p.x), y: num(p.y), id: typeof p.id === "number" ? p.id : i + 1, radiusX: 1, radiusY: 1, force: 1 }))
      : start.map((p) => ({ ...p, y: p.y + 40 }));
    await cdp(tab.id, "Input.dispatchTouchEvent", { type: "touchMove", touchPoints: moves });
    await cdp(tab.id, "Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    result.points = points.length;
  } else if (type === "pinch") {
    const x = num(params.x);
    const y = num(params.y);
    const scaleFactor = num(params.scale) || 1;
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("chrome_touch_gesture pinch requires numeric x and y");
    await cdp(tab.id, "Input.synthesizePinchGesture", {
      x, y,
      scaleFactor,
      relativeSpeed: typeof params.relativeSpeed === "number" ? params.relativeSpeed : 800,
      gestureSourceType: "touch",
    }).catch(() => undefined);
    result.x = x; result.y = y; result.scaleFactor = scaleFactor;
  } else if (type === "scroll") {
    const x = num(params.x);
    const y = num(params.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("chrome_touch_gesture scroll requires numeric x and y");
    await cdp(tab.id, "Input.synthesizeScrollGesture", {
      x, y,
      xDistance: typeof params.xDistance === "number" ? params.xDistance : 0,
      yDistance: typeof params.yDistance === "number" ? params.yDistance : 200,
      xOverscroll: typeof params.xOverscroll === "number" ? params.xOverscroll : 0,
      yOverscroll: typeof params.yOverscroll === "number" ? params.yOverscroll : 0,
      preventFling: params.preventFling !== false,
      speed: typeof params.speed === "number" ? params.speed : 400,
      gestureSourceType: "touch",
    }).catch(() => undefined);
    result.x = x; result.y = y;
  } else {
    throw new Error(`Unknown touch gesture type: ${type} (expected tap|touchMove|pinch|scroll)`);
  }
  if (pauseNote) result.pausedAutoResumed = pauseNote;
  return result;
}

// ---- storage cluster -------------------------------------------------------
// storage.usage — chrome_storage_usage: per-origin usage vs quota.
async function chromeStorageUsage(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  let origin = params.origin ? String(params.origin) : null;
  if (!origin) {
    try { origin = new URL(tab.url || "about:blank").origin; } catch {}
  }
  if (!origin || origin === "null" || origin === "about:blank") {
    throw new Error("chrome_storage_usage requires an explicit origin (the tab's URL has no usable origin)");
  }
  const res = await cdp(tab.id, "Storage.getUsageAndQuota", { origin });
  return {
    origin,
    usage: typeof res?.usage === "number" ? res.usage : null,
    quota: typeof res?.quota === "number" ? res.quota : null,
    usageBreakdown: Array.isArray(res?.usageBreakdown)
      ? res.usageBreakdown.slice(0, 50).map((b) => ({ type: String(b?.type ?? ""), usage: typeof b?.usage === "number" ? b.usage : null }))
      : [],
    overrideActive: res?.overrideActive === true,
  };
}

// cache.op — chrome_cache_storage: Cache Storage API inspect/read/delete.
async function chromeCacheStorage(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  let origin = params.origin ? String(params.origin) : null;
  if (!origin) {
    try { origin = new URL(tab.url || "about:blank").origin; } catch {}
  }
  if (!origin || origin === "null") throw new Error("chrome_cache_storage requires an explicit origin");
  const action = String(params.action || "list");
  if (action === "list") {
    const res = await cdp(tab.id, "CacheStorage.requestCacheNames", { securityOrigin: origin });
    const caches = Array.isArray(res?.caches) ? res.caches : [];
    return {
      origin, action,
      caches: caches.slice(0, 100).map((c) => ({ cacheId: String(c?.cacheId ?? ""), cacheName: String(c?.cacheName ?? ""), securityOrigin: String(c?.securityOrigin ?? origin) })),
      count: caches.length,
    };
  }
  const cacheId = params.cacheId ? String(params.cacheId) : null;
  if (!cacheId) throw new Error(`chrome_cache_storage ${action} requires cacheId (from the list action)`);
  const headersOf = (h) => (Array.isArray(h) ? h.slice(0, 20).map((x) => ({ name: String(x?.name ?? ""), value: String(x?.value ?? "") })) : []);
  if (action === "read") {
    const pageSize = Math.min(Math.max(Number(params.pageSize) || 100, 1), CACHE_STORAGE_ENTRIES_MAX);
    const res = await cdp(tab.id, "CacheStorage.requestEntries", {
      cacheId,
      skipCount: 0,
      pageSize,
      ...(params.requestUrl ? { pathFilter: String(params.requestUrl) } : {}),
    });
    const entries = (Array.isArray(res?.cacheDataEntries) ? res.cacheDataEntries : []).slice(0, CACHE_STORAGE_ENTRIES_MAX).map((e) => {
      const body = String(e?.responseBody ?? "");
      return {
        requestURL: String(e?.requestURL ?? ""),
        requestMethod: String(e?.requestMethod ?? "GET"),
        requestHeaders: headersOf(e?.requestHeaders),
        responseStatus: typeof e?.responseStatus === "number" ? e.responseStatus : null,
        responseStatusText: String(e?.responseStatusText ?? ""),
        responseTime: typeof e?.responseTime === "number" ? e.responseTime : null,
        responseHeaders: headersOf(e?.responseHeaders),
        responseBodyPreview: body.slice(0, CACHE_STORAGE_BODY_PREVIEW_MAX),
        bodyPreviewTruncated: body.length > CACHE_STORAGE_BODY_PREVIEW_MAX,
      };
    });
    return {
      origin, action, cacheId,
      entries,
      count: entries.length,
      hasMore: (res?.cacheDataEntries || []).length >= pageSize,
      truncated: entries.length >= CACHE_STORAGE_ENTRIES_MAX,
    };
  }
  if (action === "delete") {
    if (params.requestUrl) {
      await cdp(tab.id, "CacheStorage.deleteEntry", { cacheId, request: { url: String(params.requestUrl), method: params.requestMethod || "GET" } });
      return { origin, action: "deleteEntry", cacheId, requestUrl: String(params.requestUrl) };
    }
    await cdp(tab.id, "CacheStorage.deleteCache", { cacheId });
    return { origin, action: "deleteCache", cacheId };
  }
  throw new Error(`Unknown cache action: ${action} (expected list|read|delete)`);
}

// storage.clearSiteData — chrome_clear_site_data: DESTRUCTIVE, gated (confirm + origin required).
async function chromeClearSiteData(params) {
  if (params.confirm !== true) {
    throw new Error("chrome_clear_site_data is destructive — pass confirm:true and an explicit origin (e.g. https://example.com) to clear that origin's site data.");
  }
  const origin = params.origin ? String(params.origin) : null;
  if (!origin) throw new Error("chrome_clear_site_data requires an explicit origin — refusing to clear without one.");
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  const storageTypes = params.storageTypes ? String(params.storageTypes) : "all";
  await cdp(tab.id, "Storage.clearDataForOrigin", { origin, storageTypes });
  let httpCacheCleared = false;
  if (params.clearHttpCache !== false) {
    await cdp(tab.id, "Network.clearBrowserCache", {}).catch(() => undefined);
    httpCacheCleared = true;
  }
  return { cleared: true, origin, storageTypes, httpCacheCleared };
}

// ---- system/browser cluster ------------------------------------------------
// serviceworker.list / serviceworker.action — chrome_service_worker.
async function chromeServiceWorker(params) {
  const action = String(params.action || "list");
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  if (action === "list") {
    const st = serviceWorkerPerTab.get(tab.id) || { registrations: [], versions: [], errors: [] };
    await enableCdpDomain(tab.id, "ServiceWorker").catch(() => undefined);
    return {
      action,
      registrations: st.registrations.slice(-SERVICE_WORKER_RING_MAX),
      versions: st.versions.slice(-SERVICE_WORKER_RING_MAX),
      errors: st.errors.slice(-SERVICE_WORKER_RING_MAX),
      counts: { registrations: st.registrations.length, versions: st.versions.length, errors: st.errors.length },
      enabled: true,
    };
  }
  await enableCdpDomain(tab.id, "ServiceWorker").catch(() => undefined);
  if (action === "start" || action === "stop") {
    if (!params.versionId) throw new Error(`chrome_service_worker ${action} requires versionId`);
    await cdp(tab.id, action === "start" ? "ServiceWorker.startWorker" : "ServiceWorker.stopWorker", { versionId: String(params.versionId) });
    return { action, versionId: String(params.versionId) };
  }
  if (action === "unregister") {
    if (!params.scopeURL) throw new Error("chrome_service_worker unregister requires scopeURL");
    await cdp(tab.id, "ServiceWorker.unregister", { scopeURL: String(params.scopeURL) });
    return { action, scopeURL: String(params.scopeURL) };
  }
  if (action === "inspect") {
    if (!params.versionId) throw new Error("chrome_service_worker inspect requires versionId");
    await cdp(tab.id, "ServiceWorker.inspectWorker", { versionId: String(params.versionId) });
    return { action, versionId: String(params.versionId) };
  }
  throw new Error(`Unknown service worker action: ${action} (expected list|start|stop|unregister|inspect)`);
}

// system.info — chrome_system_info: OS/CPU/GPU + per-process table (version-degraded).
async function chromeSystemInfo(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  let info = null;
  let degraded = false;
  try {
    const res = await cdp(tab.id, "SystemInfo.getInfo", {});
    info = {
      arch: String(res?.arch ?? ""),
      modelName: String(res?.modelName ?? ""),
      platform: String(res?.platform ?? ""),
      platformVersion: String(res?.platformVersion ?? ""),
      osVersion: String(res?.osVersion ?? ""),
      hostname: String(res?.hostname ?? ""),
      gpu: res?.gpu ? {
        devices: Array.isArray(res.gpu.devices) ? res.gpu.devices.slice(0, 10).map((d) => ({
          vendorId: d?.vendorId ?? null, deviceId: d?.deviceId ?? null,
          vendorString: String(d?.vendorString ?? ""), deviceString: String(d?.deviceString ?? ""),
          driverVersion: String(d?.driverVersion ?? ""),
        })) : [],
        featureStatus: res.gpu.featureStatus ? { ...res.gpu.featureStatus } : null,
      } : null,
    };
  } catch {
    degraded = true;
  }
  let processes = null;
  if (params.processes === true) {
    try {
      const res = await cdp(tab.id, "SystemInfo.getProcessInfo", {});
      processes = Array.isArray(res?.processInfo)
        ? res.processInfo.slice(0, 200).map((p) => ({
            id: p?.id ?? null,
            type: String(p?.type ?? ""),
            cpuTime: typeof p?.cpuTime === "number" ? p.cpuTime : null,
            commandLine: String(p?.commandLine ?? "").slice(0, 300),
          }))
        : [];
    } catch {
      degraded = true;
      processes = null;
    }
  }
  if (!info && !processes) {
    return { info: null, processes: null, degraded: true, error: "SystemInfo domain unavailable on this Chrome build (page-target attach)" };
  }
  return { info, processes, degraded };
}

// target.evaluate — chrome_target_evaluate: attach chrome.debugger to a worker/target id.
async function chromeTargetEvaluate(params) {
  const targetId = params.targetId ? String(params.targetId) : null;
  if (!targetId) throw new Error("chrome_target_evaluate requires targetId (from chrome_targets)");
  const expression = params.expression !== undefined ? String(params.expression) : null;
  if (expression === null) throw new Error("chrome_target_evaluate requires expression");
  const debuggee = { targetId };
  await withTimeout(
    chrome.debugger.attach(debuggee, CDP_VERSION),
    TARGET_EVAL_ATTACH_TIMEOUT_MS,
    `debugger attach to target ${targetId}`,
    async () => { try { await chrome.debugger.detach(debuggee); } catch {} },
  );
  attachedTargets.set(targetId, { attachedAt: Date.now() });
  try {
    let res;
    try {
      res = await cdpSend(debuggee, "Runtime.evaluate", {
        expression,
        returnByValue: params.returnByValue !== false,
        awaitPromise: true,
        userGesture: false,
      }, CDP_EVALUATE_TIMEOUT_MS);
    } catch (error) {
      // One auto-recover for a stale session (mirrors cdp()): detach + reattach + retry once.
      if (/Debugger is not attached|Target closed|Detached while/i.test(String(error?.message || error))) {
        attachedTargets.delete(targetId);
        try { await chrome.debugger.detach(debuggee); } catch {}
        await withTimeout(chrome.debugger.attach(debuggee, CDP_VERSION), TARGET_EVAL_ATTACH_TIMEOUT_MS, `debugger re-attach to target ${targetId}`, async () => {
          try { await chrome.debugger.detach(debuggee); } catch {}
        });
        attachedTargets.set(targetId, { attachedAt: Date.now() });
        res = await cdpSend(debuggee, "Runtime.evaluate", {
          expression,
          returnByValue: params.returnByValue !== false,
          awaitPromise: true,
          userGesture: false,
        }, CDP_EVALUATE_TIMEOUT_MS);
      } else {
        throw error;
      }
    }
    if (res.exceptionDetails) {
      return {
        targetId,
        ok: false,
        exception: { text: String(res.exceptionDetails.text ?? ""), description: String(res.exceptionDetails.exception?.description ?? "").slice(0, 2000) },
      };
    }
    const r = res.result || {};
    let value;
    if (r.value !== undefined) value = r.value;
    else if (r.description !== undefined) value = r.description;
    else if (r.type !== undefined) value = { type: r.type, subtype: r.subtype ?? null };
    else value = null;
    return { targetId, ok: true, result: value };
  } finally {
    attachedTargets.delete(targetId);
    try { await chrome.debugger.detach(debuggee); } catch {}
  }
}

// browser.setPermission — chrome_set_permission: grant/deny/prompt per origin (degraded).
async function chromeSetPermission(params) {
  const origin = params.origin ? String(params.origin) : null;
  if (!origin) throw new Error("chrome_set_permission requires origin (e.g. https://example.com)");
  const permission = params.permission ? String(params.permission) : null;
  if (!permission) throw new Error("chrome_set_permission requires permission (e.g. geolocation, notifications)");
  const setting = ["granted", "denied", "prompt"].includes(String(params.setting)) ? String(params.setting) : "prompt";
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  try {
    await cdp(tab.id, "Browser.setPermission", { origin, permission: { name: permission }, setting });
  } catch (error) {
    return { origin, permission, setting, degraded: true, error: String(error?.message || error).slice(0, 400) };
  }
  return { origin, permission, setting, degraded: false };
}

// ---- visual cluster --------------------------------------------------------
// page.layoutMetrics — chrome_layout_metrics: viewport/content geometry + overflow scan.
async function chromeLayoutMetrics(params) {
  const tab = await getTabByParams(params);
  const pauseNote = await ensurePageUsable(tab.id, "layout metrics");
  await attachDebugger(tab.id);
  const res = await cdp(tab.id, "Page.getLayoutMetrics", {});
  const lm = res || {};
  const geometry = {
    layoutViewport: lm.layoutViewport ? { x: lm.layoutViewport.x, y: lm.layoutViewport.y, width: lm.layoutViewport.width, height: lm.layoutViewport.height, scaleX: lm.layoutViewport.scaleX, scaleY: lm.layoutViewport.scaleY } : null,
    visualViewport: lm.visualViewport ? { x: lm.visualViewport.x, y: lm.visualViewport.y, width: lm.visualViewport.width, height: lm.visualViewport.height, pageX: lm.visualViewport.pageX, pageY: lm.visualViewport.pageY, scale: lm.visualViewport.scale, offsetTop: lm.visualViewport.offsetTop, offsetLeft: lm.visualViewport.offsetLeft } : null,
    contentSize: lm.contentSize ? { x: lm.contentSize.x, y: lm.contentSize.y, width: lm.contentSize.width, height: lm.contentSize.height } : null,
    cssContentSize: lm.cssContentSize ? { x: lm.cssContentSize.x, y: lm.cssContentSize.y, width: lm.cssContentSize.width, height: lm.cssContentSize.height } : null,
  };
  let scan = null;
  // detectOverflow gates the in-page overflow/scrollable-container scan (default on).
  if (params.detectOverflow !== false) {
    try {
      const scanRes = await cdpEval(tab.id, `(() => {
      const MAX = 100;
      const doc = document.documentElement;
      const overflowing = [];
      const scrollables = [];
      const idHint = (el) => { const parts = [el.tagName.toLowerCase()]; if (el.id) parts.push('#' + el.id); if (el.className && typeof el.className === 'string') { const c = el.className.split(/\\s+/).filter(Boolean).slice(0, 2); if (c.length) parts.push('.' + c.join('.')); } return parts.join(''); };
      if (doc.scrollWidth > doc.clientWidth + 1) overflowing.push({ tag: 'html', width: doc.scrollWidth, viewport: doc.clientWidth, hint: 'html' });
      for (const el of doc.querySelectorAll('body,div,section,main,article,aside,nav,header,footer,table,ul,ol,form')) {
        if (el.scrollWidth > el.clientWidth + 1) {
          const cs = getComputedStyle(el);
          if (cs.overflowX === 'visible') continue;
          scrollables.push({ tag: el.tagName.toLowerCase(), hint: idHint(el), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, overflowX: cs.overflowX });
          if (scrollables.length >= MAX) break;
        }
      }
      for (const el of doc.querySelectorAll('*')) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && (r.left < -1 || r.right > innerWidth + 1)) {
          overflowing.push({ tag: el.tagName.toLowerCase(), hint: idHint(el), left: Math.round(r.left), right: Math.round(r.right), viewport: innerWidth });
          if (overflowing.length >= MAX) break;
        }
      }
      return { overflowing, scrollables, docWidth: doc.scrollWidth, viewportWidth: innerWidth, docHeight: doc.scrollHeight };
    })()`);
      const v = scanRes?.result?.value;
      if (v) scan = v;
    } catch {}
  }
  // detectCLS opts into cumulative-layout-shift reporting from performance entries.
  let cls = null;
  if (params.detectCLS === true) {
    try {
      const clsRes = await cdpEval(tab.id, `(() => { try { const entries = typeof performance.getEntriesByType === 'function' ? performance.getEntriesByType('layout-shift') : []; const value = entries.reduce((a, e) => a + (e && typeof e.value === 'number' ? e.value : 0), 0); return { value, entries: entries.length }; } catch { return null; } })()`);
      const v = clsRes?.result?.value;
      if (v && typeof v.value === "number") cls = v;
    } catch {}
  }
  const result = {
    ...geometry,
    overflow: scan ? { items: scan.overflowing, count: scan.overflowing.length, docWidth: scan.docWidth, viewportWidth: scan.viewportWidth } : null,
    scrollableContainers: scan ? scan.scrollables : null,
    docHeight: scan ? scan.docHeight : null,
    cls: cls ? { value: cls.value, entries: cls.entries } : null,
  };
  if (pauseNote) result.pausedAutoResumed = pauseNote;
  return result;
}

// page.animations — chrome_animations: list/pause/resume/seek/rate + waitSettled.
async function chromeAnimations(params) {
  const action = String(params.action || "list");
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  await enableCdpDomain(tab.id, "Animation");
  if (action === "list") {
    let current = [];
    try {
      const res = await cdpEval(tab.id, `(() => {
        if (typeof document.getAnimations !== "function") return { unavailable: true };
        const anims = document.getAnimations();
        const targetOf = (a) => { const t = a.effect && a.effect.target; if (!t) return null; return { tag: t.tagName ? t.tagName.toLowerCase() : null, id: t.id || null, className: (typeof t.className === 'string') ? t.className : null }; };
        return { unavailable: false, animations: anims.slice(0, 100).map((a) => ({ id: a.id || null, playState: a.playState, playbackRate: a.playbackRate, currentTime: a.currentTime, startTime: a.startTime, target: targetOf(a), pending: a.pending === true })) };
      })()`);
      const v = res?.result?.value;
      if (v && !v.unavailable) current = v.animations;
    } catch {}
    const st = animationPerTab.get(tab.id) || { events: [], pausedIds: new Set() };
    return {
      action,
      animations: current,
      count: current.length,
      running: current.filter((a) => a.playState === "running" || a.playState === "pending").length,
      pausedCount: st.pausedIds.size,
      eventLog: st.events.slice(-50),
    };
  }
  if (action === "pause" || action === "resume") {
    if (!params.animationId) throw new Error(`chrome_animations ${action} requires animationId`);
    const id = String(params.animationId);
    const paused = action === "pause";
    await cdp(tab.id, "Animation.setPaused", { animations: [id], paused });
    const st = animationPerTab.get(tab.id) || { events: [], pausedIds: new Set() };
    if (paused) {
      st.pausedIds.add(id);
      registerMode(tab.id, MODE_ANIMATIONS);
    } else {
      st.pausedIds.delete(id);
      if (!st.pausedIds.size) unregisterMode(tab.id, MODE_ANIMATIONS);
    }
    animationPerTab.set(tab.id, st);
    return { action, animationId: id, paused, pausedCount: st.pausedIds.size };
  }
  if (action === "seek") {
    if (!params.animationId) throw new Error("chrome_animations seek requires animationId");
    if (typeof params.currentTime !== "number") throw new Error("chrome_animations seek requires currentTime (ms)");
    await cdp(tab.id, "Animation.seekAnimations", { animations: [String(params.animationId)], currentTime: params.currentTime });
    return { action, animationId: String(params.animationId), currentTime: params.currentTime };
  }
  if (action === "rate") {
    if (!params.animationId) throw new Error("chrome_animations rate requires animationId");
    if (typeof params.playbackRate !== "number") throw new Error("chrome_animations rate requires playbackRate");
    await cdp(tab.id, "Animation.setPlaybackRate", { animations: [String(params.animationId)], playbackRate: params.playbackRate });
    return { action, animationId: String(params.animationId), playbackRate: params.playbackRate };
  }
  if (action === "waitSettled") {
    const timeoutMs = Math.min(Math.max(Number(params.timeoutMs) || 10_000, 100), MUTATION_WAIT_MAX_MS);
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      let running = 1;
      try {
        const res = await cdpEval(tab.id, `(() => { const a = typeof document.getAnimations === 'function' ? document.getAnimations() : []; return a.filter((x) => x.playState === 'running' || x.playState === 'pending').length; })()`);
        if (typeof res?.result?.value === "number") running = res.result.value;
      } catch {}
      if (running === 0) return { action, settled: true, elapsedMs: Date.now() - started };
      await sleep(150);
    }
    return { action, settled: false, elapsedMs: timeoutMs };
  }
  throw new Error(`Unknown animation action: ${action} (expected list|pause|resume|seek|rate|waitSettled)`);
}

// page.pdf — chrome_pdf: Page.printToPDF (base64 to host file writer; headless-gate feature-test).
const PDF_MAX_BASE64_CHARS = 6 * 1024 * 1024; // leave headroom under the 8MB result cap

async function chromePdf(params) {
  const tab = await getTabByParams(params);
  // Deterministic virtual time (page.virtualTime) freezes rendering — printToPDF hangs under an
  // active virtual-time policy and must never be combined (TOOL_CONTRACTS §7 row 72 edge).
  if (virtualTimePerTab.has(tab.id)) {
    throw new Error("chrome_pdf cannot run while a virtual-time policy is active (page.virtualTime) — call chrome_virtual_time reset first.");
  }
  const pauseNote = await ensurePageUsable(tab.id, "pdf export");
  await attachDebugger(tab.id);
  const options = {
    landscape: params.landscape === true,
    printBackground: params.printBackground === true,
    preferCSSPageSize: params.preferCSSPageSize === true,
    generateTaggedPDF: params.generateTaggedPDF === true,
    displayHeaderFooter: params.displayHeaderFooter === true,
    scale: typeof params.scale === "number" ? Math.min(Math.max(params.scale, 0.1), 2) : 1,
    transferMode: "ReturnAsBase64",
  };
  if (params.paperWidth !== undefined) options.paperWidth = Number(params.paperWidth);
  if (params.paperHeight !== undefined) options.paperHeight = Number(params.paperHeight);
  for (const m of ["marginTop", "marginBottom", "marginLeft", "marginRight"]) {
    if (params[m] !== undefined) options[m] = Number(params[m]);
  }
  if (params.pageRanges) options.pageRanges = String(params.pageRanges);
  if (params.headerTemplate) options.headerTemplate = String(params.headerTemplate);
  if (params.footerTemplate) options.footerTemplate = String(params.footerTemplate);
  let res;
  try {
    res = await cdpSend(tab.id, "Page.printToPDF", options, PRINT_TO_PDF_TIMEOUT_MS);
  } catch (error) {
    const msg = String(error?.message || error);
    if (/headless/i.test(msg)) {
      return { supported: false, reason: msg.slice(0, 400), hint: "Page.printToPDF requires headless Chrome; headed builds return an empty PDF." };
    }
    throw error;
  }
  if (!res || typeof res.data !== "string") {
    return { supported: false, reason: "Page.printToPDF returned no data", hint: "Headed Chrome builds do not support printToPDF — use --headless." };
  }
  const base64 = res.data;
  const result = {
    supported: true,
    pageSize: res.pageSize || null,
    base64Length: base64.length,
    truncated: false,
    tooLarge: base64.length > PDF_MAX_BASE64_CHARS,
  };
  if (result.tooLarge) {
    result.hint = "PDF exceeds the bridge result cap — reduce scale/pageRanges or print a smaller section.";
  } else {
    result.data = base64;
  }
  if (pauseNote) result.pausedAutoResumed = pauseNote;
  return result;
}

// ---- perf cluster ----------------------------------------------------------
// profiler.cpuStart / profiler.cpuStop — chrome_cpu_profile.
async function chromeCpuProfile(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  const action = String(params.action || "start");
  if (action === "start") {
    // CDP Profiler.enable via enableCdpDomain, then Profiler.start (maxBufferSize budget) /
    // Profiler.stop (row 58: enable → start → collect).
    await enableCdpDomain(tab.id, "Profiler");
    if (typeof params.samplingInterval === "number" && params.samplingInterval > 0) {
      await cdp(tab.id, "Profiler.setSamplingInterval", { interval: Math.max(Number(params.samplingInterval), 50) }).catch(() => undefined);
    }
    const startParams = {};
    if (typeof params.maxBufferSize === "number" && params.maxBufferSize > 0) startParams.maxBufferSize = params.maxBufferSize;
    await cdp(tab.id, "Profiler.start", startParams);
    const startedAt = Date.now();
    cpuProfilePerTab.set(tab.id, { recording: true, startedAt });
    registerMode(tab.id, MODE_CPU_PROFILE);
    return { recording: true, startedAt };
  }
  if (action === "stop") {
    const rec = cpuProfilePerTab.get(tab.id);
    if (!rec || !rec.recording) throw new Error("No CPU profile recording active on this tab — call chrome_cpu_profile start first");
    cpuProfilePerTab.delete(tab.id);
    unregisterMode(tab.id, MODE_CPU_PROFILE);
    let profile = null;
    try {
      profile = await cdp(tab.id, "Profiler.stop", {});
    } catch (error) {
      return { recording: false, lost: true, error: String(error?.message || error) };
    }
    const cdpProfile = profile?.profile || null;
    const summary = summarizeCpuProfile(cdpProfile, CPU_PROFILE_SUMMARY_MAX_FRAMES);
    const result = {
      recording: false,
      startedAt: rec.startedAt,
      elapsedMs: Date.now() - rec.startedAt,
      ...summary,
    };
    const full = JSON.stringify(cdpProfile);
    if (cdpProfile && full.length <= CPU_PROFILE_INLINE_MAX_CHARS) result.profile = cdpProfile;
    else result.profileTooLarge = full.length;
    return result;
  }
  throw new Error(`Unknown cpu profile action: ${action} (expected start|stop)`);
}

// coverage.get — chrome_coverage: per-file unused-byte tables (JS + CSS rule usage).
async function chromeCoverage(params) {
  const tab = await getTabByParams(params);
  const pauseNote = await ensurePageUsable(tab.id, "coverage");
  await attachDebugger(tab.id);
  await enableCdpDomain(tab.id, "Profiler");
  let jsCoverage = null;
  try {
    jsCoverage = await cdp(tab.id, "Profiler.getBestEffortCoverage", {});
  } catch {}
  let cssCoverage = null;
  try {
    await enableCdpDomain(tab.id, "CSS");
    await cdp(tab.id, "CSS.startRuleUsageTracking", {}).catch(() => undefined);
    await sleep(100);
    cssCoverage = await cdp(tab.id, "CSS.takeCoverageDelta", {}).catch(() => null);
    await cdp(tab.id, "CSS.stopRuleUsageTracking", {}).catch(() => undefined);
  } catch {}
  const files = buildCoverageTables(jsCoverage, cssCoverage, COVERAGE_MAX_FILES);
  const totalBytes = files.reduce((a, f) => a + (f.totalBytes || 0), 0);
  const totalUnusedBytes = files.reduce((a, f) => a + (f.unusedBytes || 0), 0);
  const result = {
    files,
    totalFiles: files.length,
    totalBytes,
    totalUnusedBytes,
    unusedPct: totalBytes > 0 ? Math.round((totalUnusedBytes / totalBytes) * 1000) / 10 : 0,
    capped: files.length >= COVERAGE_MAX_FILES,
    jsSources: jsCoverage ? (Array.isArray(jsCoverage.result) ? jsCoverage.result.length : 0) : 0,
    cssRules: cssCoverage ? (Array.isArray(cssCoverage.coverage) ? cssCoverage.coverage.length : 0) : 0,
  };
  if (pauseNote) result.pausedAutoResumed = pauseNote;
  return result;
}

// =================== P2: audits, trace/heap, replay, breakpoints, virtual time ===================

// Compact break-pause record from the Debugger.paused cache (event/DOM breakpoint pauses).
function recordBreakPause(ring, paused, cap) {
  const frames = Array.isArray(paused?.callFrames)
    ? paused.callFrames.slice(0, 20).map((f) => ({
        functionName: String(f?.functionName || ""),
        url: String(f?.url || ""),
        lineNumber: typeof f?.lineNumber === "number" ? f.lineNumber : null,
        columnNumber: typeof f?.columnNumber === "number" ? f.columnNumber : null,
      }))
    : [];
  ringPush(ring, { at: Date.now(), reason: String(paused?.reason || "other"), frameCount: frames.length, frames }, cap);
}

// ---- tracing (chrome_trace) -----------------------------------------------------------
const TRACE_CATEGORIES_DEFAULT = [
  "devtools.timeline", "v8.execute", "disabled-by-default-v8.compile", "disabled-by-default-v8.runtime",
  "blink.user_timing", "loading", "disabled-by-default-blink.feature_usage", "toplevel",
];

function normalizeTraceCategories(categories) {
  if (!Array.isArray(categories) || !categories.length) return TRACE_CATEGORIES_DEFAULT.slice();
  return categories.map((c) => String(c)).slice(0, 40);
}

async function startTraceRecording(tabId, categories) {
  await enableCdpDomain(tabId, "Tracing");
  await cdp(tabId, "Tracing.start", {
    categories: normalizeTraceCategories(categories).join(","),
    transferMode: "ReportEvents",
    bufferUsageReportingInterval: 1000,
  });
}

// Accumulate Tracing.dataCollected event arrays into the per-tab buffer under a byte budget.
// Chunked incremental append (never one giant concat); over budget the buffer keeps a bounded
// recent tail so hot-path analysis stays actionable and the result never crosses the bridge cap.
function recordTraceData(tabId, eventParams) {
  const rec = tracingPerTab.get(tabId);
  if (!rec || !rec.recording) return;
  const events = Array.isArray(eventParams?.value) ? eventParams.value : [];
  if (!events.length) return;
  let addedBytes = 0;
  try { addedBytes = JSON.stringify(events).length; } catch { addedBytes = events.length * 80; }
  rec.eventCount += events.length;
  rec.bytes += addedBytes;
  if (rec.truncated) return;
  rec.events.push(...events);
  if (rec.events.length > TRACE_MAX_EVENTS || rec.bytes > TRACE_MAX_BUFFER_BYTES) {
    const keep = Math.min(rec.events.length, Math.max(TRACE_MAX_EVENTS / 4, 100_000));
    rec.events = rec.events.slice(Math.max(0, rec.events.length - keep));
    try { rec.bytes = JSON.stringify(rec.events).length; } catch { rec.bytes = rec.events.length * 40; }
    rec.truncated = true;
  }
}

// Plain-language hot-path summary over the buffered trace events (bounded scan, pure helper).
function buildTraceSummary(events, top = TRACE_SUMMARY_TOP) {
  const selfTime = new Map();
  const counts = new Map();
  const longTasks = [];
  const frameTotals = { Layout: 0, UpdateLayoutTree: 0, RecalculateStyles: 0, Paint: 0, Commit: 0 };
  for (const e of events) {
    if (!e || typeof e !== "object") continue;
    const name = String(e.name || "");
    const dur = typeof e.dur === "number" && e.dur > 0 ? e.dur : 0;
    if (dur > 0) selfTime.set(name, (selfTime.get(name) || 0) + dur);
    counts.set(name, (counts.get(name) || 0) + 1);
    if (name === "RunTask" && dur > 50_000) {
      const data = e.args && e.args.data && typeof e.args.data === "object" ? e.args.data : null;
      longTasks.push({ name: "RunTask", durUs: dur, ts: typeof e.ts === "number" ? e.ts : null, frame: data?.frame ? String(data.frame) : null });
    }
    if (Object.prototype.hasOwnProperty.call(frameTotals, name)) frameTotals[name] += dur;
  }
  const topSelfTime = Array.from(selfTime.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, top)
    .map(([name, selfUs]) => ({ name, selfUs, count: counts.get(name) || 0 }));
  const topByCount = Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, top)
    .map(([name, count]) => ({ name, count }));
  longTasks.sort((a, b) => b.durUs - a.durUs);
  return {
    eventCount: events.length,
    topSelfTime,
    topByCount,
    longTasks: longTasks.slice(0, 10),
    frameTotals,
    longestTaskMs: longTasks.length ? Math.round(longTasks[0].durUs / 1000) : 0,
  };
}

// tracing.start / tracing.stop / tracing.getCategories — chrome_trace.
async function chromeTrace(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  const action = String(params.action || "start");
  if (action === "getCategories") {
    const res = await cdp(tab.id, "Tracing.getCategories", {}).catch(() => null);
    const categories = Array.isArray(res?.categories) ? res.categories.slice(0, TRACE_CATEGORIES_MAX) : [];
    return { categories, count: categories.length };
  }
  if (action === "start") {
    const existing = tracingPerTab.get(tab.id);
    if (existing && existing.recording) return { recording: true, alreadyRecording: true, categories: existing.categories };
    const categories = normalizeTraceCategories(params.categories);
    await startTraceRecording(tab.id, categories);
    tracingPerTab.set(tab.id, { recording: true, categories, events: [], bytes: 0, eventCount: 0, startedAt: Date.now(), truncated: false });
    registerMode(tab.id, MODE_TRACING);
    return { recording: true, categories, transferMode: "ReportEvents" };
  }
  if (action === "stop") {
    const rec = tracingPerTab.get(tab.id);
    if (!rec || !rec.recording) throw new Error("No tracing recording active on this tab — call chrome_trace start first");
    if (rec.lost) {
      tracingPerTab.delete(tab.id);
      unregisterMode(tab.id, MODE_TRACING);
      throw new Error("Tracing recording was lost (debugger attach dropped or the service worker restarted) — start a new chrome_trace recording.");
    }
    unregisterMode(tab.id, MODE_TRACING);
    let completed = rec.tracingComplete === true;
    try {
      if (!completed) {
        // tracing.stop (wire kind) maps to the CDP verb Tracing.end — the protocol has no
        // Tracing.stop method; DevTools renamed stop-at-the-API-layer. Arm the tracingComplete
        // waiter BEFORE Tracing.end so a fast flush cannot race it; the event branch also sets
        // rec.tracingComplete so an already-delivered event skips the wait.
        await new Promise((resolve) => {
          const timer = setTimeout(() => { tracingCompleteWaiters.delete(tab.id); resolve(false); }, TRACE_COMPLETE_WAIT_MS);
          tracingCompleteWaiters.set(tab.id, { resolve: () => resolve(true), timer });
        });
        await cdp(tab.id, "Tracing.end", {});
        const waiter = tracingCompleteWaiters.get(tab.id);
        if (waiter) { tracingCompleteWaiters.delete(tab.id); clearTimeout(waiter.timer); }
        completed = rec.tracingComplete === true;
      }
    } catch (error) {
      tracingPerTab.delete(tab.id);
      throw new Error(`chrome_trace stop failed: ${String(error?.message || error)}`);
    }
    const events = Array.isArray(rec.events) ? rec.events : [];
    const result = {
      recording: false,
      startedAt: rec.startedAt,
      elapsedMs: Date.now() - rec.startedAt,
      eventCount: rec.eventCount || events.length,
      bytes: rec.bytes || 0,
      completed,
      truncated: rec.truncated === true,
      dataLoss: rec.dataLossOccurred === true,
      summary: buildTraceSummary(events),
      trace: events,
    };
    tracingPerTab.delete(tab.id);
    return result;
  }
  throw new Error(`Unknown trace action: ${action} (expected start|stop|getCategories)`);
}

// ---- heap snapshot (chrome_heap_snapshot) ---------------------------------------------
// Best-effort structural parse of a .heapsnapshot JSON (standard V8 layout): header counts + top
// self-size nodes. The nodes array is a flat number sequence stepped by node_fields.length;
// the strings table is the JSON array at the end of the snapshot. Bounded scans mark partial.
const HEAP_NODE_FIELDS = ["type", "name", "id", "self_size", "edge_count", "trace_node_id", "detachedness"];
const HEAP_NODE_TYPE_NAMES = ["hidden", "array", "string", "object", "code", "closure", "regexp", "number", "native", "synthetic", "concatenated string", "sliced string", "symbol", "bigint", "object shape"];
const HEAP_SUMMARY_NODES_MAX = 100_000; // bounded node scan
const HEAP_SUMMARY_STRINGS_MAX = 30_000; // bounded string-table resolve

function summarizeHeapSnapshot(text, top = HEAP_SNAPSHOT_SUMMARY_TOP) {
  const summary = { nodeCount: null, edgeCount: null, stringCount: null, selfSizeBytes: null, topSelfSize: [], partial: false };
  try {
    const mCount = /"node_count"\s*:\s*(\d+)/.exec(text);
    const mEdge = /"edge_count"\s*:\s*(\d+)/.exec(text);
    if (mCount) summary.nodeCount = Number(mCount[1]);
    if (mEdge) summary.edgeCount = Number(mEdge[1]);
    const nodesStart = text.indexOf('"nodes"');
    const stringsStart = text.indexOf('"strings"');
    if (nodesStart < 0 || stringsStart < 0 || stringsStart < nodesStart) {
      summary.partial = true;
      return summary;
    }
    // strings table is the last JSON field; parse up to the final ']'.
    const strOpen = text.indexOf("[", stringsStart);
    const strEnd = text.lastIndexOf("]");
    const stringValues = [];
    if (strOpen >= 0 && strEnd > strOpen) {
      const strBody = text.slice(strOpen + 1, strEnd);
      const re = /"((?:[^"\\]|\\.)*)"/g;
      let m;
      while ((m = re.exec(strBody)) && stringValues.length < HEAP_SUMMARY_STRINGS_MAX) stringValues.push(m[1]);
      summary.stringCount = stringValues.length;
      if (stringValues.length >= HEAP_SUMMARY_STRINGS_MAX) summary.partial = true;
    }
    // nodes array: bracket-match the interior, step by node_fields length.
    const nodeOpen = text.indexOf("[", nodesStart);
    const nodeEnd = findArrayEnd(text, nodeOpen);
    if (nodeOpen >= 0 && nodeEnd > nodeOpen) {
      const nodeBody = text.slice(nodeOpen + 1, nodeEnd);
      const parts = nodeBody.split(",");
      const step = HEAP_NODE_FIELDS.length;
      const scanned = Math.min(Math.floor(parts.length / step), HEAP_SUMMARY_NODES_MAX);
      if (Math.floor(parts.length / step) > HEAP_SUMMARY_NODES_MAX) summary.partial = true;
      const rows = [];
      let selfSizeBytes = 0;
      for (let i = 0; i < scanned; i++) {
        const base = i * step;
        const typeIdx = Number(parts[base]) || 0;
        const nameIdx = Number(parts[base + 1]) || 0;
        const selfSize = Number(parts[base + 3]) || 0;
        if (!selfSize) continue;
        selfSizeBytes += selfSize;
        rows.push({
          type: HEAP_NODE_TYPE_NAMES[typeIdx] || "unknown",
          name: stringValues[nameIdx] !== undefined ? stringValues[nameIdx] : "",
          selfSize,
        });
      }
      summary.selfSizeBytes = selfSizeBytes;
      rows.sort((a, b) => b.selfSize - a.selfSize);
      summary.topSelfSize = rows.slice(0, top);
    } else {
      summary.partial = true;
    }
  } catch {
    summary.partial = true;
  }
  return summary;
}

// Bracket-match the array/object literal starting at openIndex (string-aware).
function findArrayEnd(text, openIndex) {
  let depth = 0;
  let state = "code";
  for (let i = openIndex; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];
    if (state === "str") {
      if (c === "\\") { i++; continue; }
      if (c === '"') state = "code";
      continue;
    }
    if (c === '"') { state = "str"; continue; }
    if (c === "[" || c === "{") { depth++; continue; }
    if (c === "]" || c === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// heap.snapshot — chrome_heap_snapshot: one-shot streamed capture (summaryOnly first, full
// .heapsnapshot JSON inlined only when it fits under the bridge cap; host writes the file).
const HEAP_SNAPSHOT_CMD_PARAMS = { reportProgress: true, captureNumericValue: false };

async function chromeHeapSnapshot(params) {
  const tabId = Number(params?.targetId);
  const hasTab = Number.isInteger(tabId) && tabId > 0;
  const buf = { text: "", totalBytes: 0, chunkCount: 0, truncated: false, done: false };
  // Register the chunk buffer + issue takeHeapSnapshot IN THE DISPATCH TICK: the renderer
  // streams HeapProfiler.addHeapSnapshotChunk events while the command is pending (real protocol
  // order), so the buffer must exist before the first chunk arrives. A cold tab (not yet
  // attached) fails fast with "Debugger is not attached" and the call is re-issued after attach.
  let pending = hasTab ? cdpSend(tabId, "HeapProfiler.takeHeapSnapshot", HEAP_SNAPSHOT_CMD_PARAMS, 120_000) : null;
  if (hasTab) heapSnapshotPerTab.set(tabId, buf);
  let tab = null;
  try {
    tab = await getTabByParams(params);
    const pauseNote = await ensurePageUsable(tab.id, "heap snapshot");
    await attachDebugger(tab.id);
    await enableCdpDomain(tab.id, "HeapProfiler");
    if (pending) {
      try {
        await pending;
      } catch (error) {
        if (!/not attached/i.test(String(error?.message || error))) throw error;
        await cdpSend(tab.id, "HeapProfiler.takeHeapSnapshot", HEAP_SNAPSHOT_CMD_PARAMS, 120_000);
      }
    } else {
      await cdpSend(tab.id, "HeapProfiler.takeHeapSnapshot", HEAP_SNAPSHOT_CMD_PARAMS, 120_000);
    }
    // Drain any trailing chunk events that queued behind the command callback (Chrome delivers
    // the final addHeapSnapshotChunk around the takeHeapSnapshot response).
    await sleep(30);
    // takeHeapSnapshot is done; the done flag drops any straggler racing behind the drain.
    buf.done = true;
    const summaryTop = Number(params.maxNodes) > 0 ? Math.min(Number(params.maxNodes), HEAP_SNAPSHOT_SUMMARY_TOP * 10) : HEAP_SNAPSHOT_SUMMARY_TOP;
    const summary = summarizeHeapSnapshot(buf.text, summaryTop);
    const truncated = buf.truncated === true;
    const result = {
      summaryOnly: true,
      summary: {
        ...summary,
        totalBytes: buf.totalBytes,
        chunkCount: buf.chunkCount,
        truncated,
      },
      bytes: buf.totalBytes,
      truncated,
    };
    if (truncated) {
      result.snapshotTooLarge = buf.totalBytes;
      result.hint = "Heap snapshot exceeds the bridge result cap — run chrome_allocation_profile for sampling attribution, or free memory and retry.";
    } else {
      // summaryOnly-first: the SW-side summary is always shipped; the full .heapsnapshot JSON
      // rides along (host writes it to file) whenever it fits the bridge budget.
      result.snapshot = buf.text;
    }
    if (pauseNote) result.pausedAutoResumed = pauseNote;
    return result;
  } finally {
    const bufTab = (tab && tab.id) || tabId;
    if (Number.isInteger(bufTab) && bufTab > 0) heapSnapshotPerTab.delete(bufTab);
  }
}

// ---- allocation sampling (chrome_allocation_profile) ----------------------------------
// Top self-size allocation rows from a SamplingHeapProfile (pure helper).
function summarizeSamplingProfile(profile, top = HEAP_SAMPLING_SUMMARY_TOP) {
  const rows = [];
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    const cf = node.callFrame || {};
    rows.push({
      functionName: String(cf.functionName || ""),
      url: String(cf.url || ""),
      lineNumber: typeof cf.lineNumber === "number" ? cf.lineNumber : null,
      selfSize: typeof node.selfSize === "number" ? node.selfSize : 0,
    });
    if (Array.isArray(node.children)) { for (const c of node.children) visit(c); }
  };
  visit(profile && profile.head);
  rows.sort((a, b) => b.selfSize - a.selfSize);
  return {
    topSelfSize: rows.slice(0, top),
    totalSelfSize: rows.reduce((a, r) => a + r.selfSize, 0),
    sampleCount: Array.isArray(profile?.samples) ? profile.samples.length : 0,
    nodeCount: rows.length,
  };
}

// heap.samplingStart / heap.samplingStop — chrome_allocation_profile.
async function chromeAllocationProfile(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  const action = String(params.action || "samplingStart");
  if (action === "samplingStart" || action === "start") {
    const existing = heapSamplingPerTab.get(tab.id);
    if (existing && existing.sampling) return { sampling: true, alreadySampling: true };
    await enableCdpDomain(tab.id, "HeapProfiler");
    const startParams = {};
    if (typeof params.samplingInterval === "number" && params.samplingInterval > 0) startParams.samplingInterval = params.samplingInterval;
    if (params.trackObjects === true) {
      await cdp(tab.id, "HeapProfiler.startTrackingHeapObjects", { trackAllocations: true, captureNumericValue: false }).catch(() => undefined);
    }
    await cdp(tab.id, "HeapProfiler.startSampling", startParams);
    heapSamplingPerTab.set(tab.id, { sampling: true, startedAt: Date.now() });
    registerMode(tab.id, MODE_HEAP_RECORDING);
    return { sampling: true, startedAt: heapSamplingPerTab.get(tab.id).startedAt };
  }
  if (action === "samplingStop" || action === "stop") {
    const rec = heapSamplingPerTab.get(tab.id);
    if (!rec || !rec.sampling) throw new Error("No heap sampling recording active on this tab — call chrome_allocation_profile samplingStart first");
    heapSamplingPerTab.delete(tab.id);
    unregisterMode(tab.id, MODE_HEAP_RECORDING);
    let profile = null;
    try {
      profile = await cdp(tab.id, "HeapProfiler.stopSampling", {});
    } catch (error) {
      return { sampling: false, lost: true, error: String(error?.message || error) };
    }
    const cdpProfile = profile?.profile || null;
    const summary = summarizeSamplingProfile(cdpProfile);
    const result = {
      sampling: false,
      startedAt: rec.startedAt,
      elapsedMs: Date.now() - rec.startedAt,
      ...summary,
    };
    const full = JSON.stringify(cdpProfile);
    if (cdpProfile && full.length <= HEAP_SAMPLING_INLINE_MAX_CHARS) result.profile = cdpProfile;
    else result.profileTooLarge = full.length;
    return result;
  }
  if (action === "samplingProfile" || action === "profile") {
    // Non-destructive peek: read the current SamplingHeapProfile without stopping sampling.
    const rec = heapSamplingPerTab.get(tab.id);
    if (!rec || !rec.sampling) throw new Error("No heap sampling recording active on this tab — call chrome_allocation_profile samplingStart first");
    const res = await cdp(tab.id, "HeapProfiler.getSamplingProfile", {}).catch((error) => ({ __error: String(error?.message || error) }));
    if (res && res.__error) return { sampling: true, peek: true, degraded: true, error: res.__error.slice(0, 300) };
    const summary = summarizeSamplingProfile(res?.profile || null);
    return { sampling: true, peek: true, startedAt: rec.startedAt, ...summary };
  }
  throw new Error(`Unknown allocation profile action: ${action} (expected samplingStart|samplingStop|samplingProfile)`);
}

// ---- session recording (chrome_record_session) ----------------------------------------
// The timeline composes CDP Network + Runtime/Log rings (filtered to the recording window) with
// the injected in-page MutationObserver ring and periodic JPEG screenshots. All buffers bounded.

async function ensureSessionRecorderInjected(tabId) {
  const rec = sessionRecordPerTab.get(tabId);
  if (rec && rec.injected) return true;
  const started = await cdpEval(tabId, `(async () => {
    if (typeof globalThis.__piChromeSessionRecorder === "function") { globalThis.__piChromeSessionRecorder.start(); return true; }
    return false;
  })()`).catch(() => null);
  if (started && started.result && started.result.value === true) {
    if (rec) rec.injected = true;
    return true;
  }
  const src = await snapshotSourceText().catch(() => null);
  if (!src) return false;
  const res = await cdpEval(tabId, `${src}\n;(typeof globalThis.__piChromeSessionRecorder === "function") ? (globalThis.__piChromeSessionRecorder.start(), true) : false`).catch(() => null);
  if (res && res.result && res.result.value === true && rec) rec.injected = true;
  return res && res.result && res.result.value === true;
}

async function readSessionMutations(tabId) {
  const res = await cdpEval(tabId, `(() => {
    const s = window.__PI_CHROME_STATE__;
    return s && Array.isArray(s.sessionRecording) ? s.sessionRecording.slice() : [];
  })()`).catch(() => null);
  const v = res && res.result ? res.result.value : null;
  return Array.isArray(v) ? v : [];
}

async function captureRecordingScreenshot(tabId) {
  const rec = sessionRecordPerTab.get(tabId);
  if (!rec || !rec.recording) return;
  if (rec.screenshots.length >= SESSION_RECORD_MAX_SCREENSHOTS || rec.screenshotBytes >= SESSION_RECORD_SCREENSHOT_BUDGET_BYTES) return;
  const res = await cdp(tabId, "Page.captureScreenshot", { format: "jpeg", quality: 50, fromSurface: true }).catch(() => null);
  if (res && typeof res.data === "string") {
    rec.screenshots.push({ t: Date.now(), data: res.data });
    rec.screenshotBytes += res.data.length;
  }
}

function startRecordingScreenshotLoop(tabId) {
  const existing = recordingScreenshotTimers.get(tabId);
  if (existing) clearInterval(existing);
  const interval = Math.max(sessionRecordPerTab.get(tabId)?.screenshotIntervalMs || SESSION_RECORD_SCREENSHOT_INTERVAL_MS, 200);
  const timer = setInterval(() => { void captureRecordingScreenshot(tabId).catch(() => undefined); }, interval);
  recordingScreenshotTimers.set(tabId, timer);
}

async function reapplySessionRecording(tabId) {
  await enableNetworkDomain(tabId).catch(() => undefined);
  await enableCdpDomain(tabId, "Runtime").catch(() => undefined);
  await enableCdpDomain(tabId, "Log").catch(() => undefined);
  await ensureSessionRecorderInjected(tabId).catch(() => undefined);
  startRecordingScreenshotLoop(tabId);
}

// Compose the time-correlated timeline from the shared rings, filtered to the recording window.
function buildSessionTimeline(tabId, rec) {
  const startedAt = rec.startedAt;
  const events = [];
  const net = cdpNetworkEntries.get(tabId);
  if (net) {
    for (const entry of net.values()) {
      if (!entry.startedAt || entry.startedAt < startedAt) continue;
      events.push({ t: entry.startedAt, type: "network", method: entry.method, url: String(entry.url || "").slice(0, 300), status: entry.status ?? null, resourceType: entry.resourceType || "" });
    }
  }
  const consoleRing = consoleEntriesPerTab.get(tabId) || [];
  for (const e of consoleRing) {
    const t = e.timestamp ?? e.t ?? 0;
    if (!t || t < startedAt) continue;
    events.push({ t, type: "console", level: String(e.type || "log"), text: String(e.args?.[0]?.value ?? e.text ?? "").slice(0, 300) });
  }
  const logRing = logEntriesPerTab.get(tabId) || [];
  for (const e of logRing) {
    const t = e.timestamp ?? e.t ?? 0;
    if (!t || t < startedAt) continue;
    events.push({ t, type: "log", level: String(e.level || "info"), text: String(e.text || "").slice(0, 300), source: e.source || "" });
  }
  const exRing = runtimeExceptionsPerTab.get(tabId) || [];
  for (const e of exRing) {
    const t = e.timestamp ?? e.t ?? 0;
    if (!t || t < startedAt) continue;
    events.push({ t, type: "exception", text: String(e.text || e.preview?.value || "").slice(0, 300) });
  }
  events.sort((a, b) => a.t - b.t);
  if (events.length > SESSION_RECORD_MAX_EVENTS) {
    events.splice(0, events.length - SESSION_RECORD_MAX_EVENTS);
    rec.truncated = true;
  }
  return events;
}

// session.record / session.export — chrome_record_session.
async function chromeRecordSession(params) {
  const action = String(params.action || "record");
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  if (action === "record") {
    const existing = sessionRecordPerTab.get(tab.id);
    if (existing && existing.recording) return { recording: true, alreadyRecording: true, startedAt: existing.startedAt, durationMs: existing.durationMs };
    const durationMs = Math.min(Math.max(Number(params.durationMs) || SESSION_RECORD_DEFAULT_DURATION_MS, 1000), SESSION_RECORD_MAX_DURATION_MS);
    const screenshotIntervalMs = Math.min(Math.max(Number(params.screenshotIntervalMs) || SESSION_RECORD_SCREENSHOT_INTERVAL_MS, 200), 5000);
    const rec = {
      recording: true, startedAt: Date.now(), durationMs, screenshotIntervalMs,
      events: [], mutations: [], screenshots: [], screenshotBytes: 0, truncated: false, injected: false,
      hadNetwork: networkModeTabs.has(tab.id), hadConsole: consoleCaptureTabs.has(tab.id),
    };
    sessionRecordPerTab.set(tab.id, rec);
    registerMode(tab.id, MODE_RECORD_SESSION);
    await enableNetworkDomain(tab.id).catch(() => undefined);
    networkModeTabs.add(tab.id);
    await enableCdpDomain(tab.id, "Runtime").catch(() => undefined);
    await enableCdpDomain(tab.id, "Log").catch(() => undefined);
    consoleCaptureTabs.add(tab.id);
    await ensureSessionRecorderInjected(tab.id).catch(() => undefined);
    startRecordingScreenshotLoop(tab.id);
    return { recording: true, startedAt: rec.startedAt, durationMs, screenshotIntervalMs };
  }
  if (action === "export") {
    const rec = sessionRecordPerTab.get(tab.id);
    if (!rec || !rec.recording) throw new Error("No session recording active on this tab — call chrome_record_session record first");
    if (rec.lost) {
      sessionRecordPerTab.delete(tab.id);
      unregisterMode(tab.id, MODE_RECORD_SESSION);
      throw new Error("Session recording was lost (debugger attach dropped or the service worker restarted) — start a new chrome_record_session recording.");
    }
    unregisterMode(tab.id, MODE_RECORD_SESSION);
    const timer = recordingScreenshotTimers.get(tab.id);
    if (timer) { clearInterval(timer); recordingScreenshotTimers.delete(tab.id); }
    await sleep(150);
    await captureRecordingScreenshot(tab.id).catch(() => undefined);
    const mutations = await readSessionMutations(tab.id).catch(() => []);
    const events = buildSessionTimeline(tab.id, rec);
    const result = {
      startedAt: rec.startedAt,
      durationMs: Date.now() - rec.startedAt,
      eventCount: events.length,
      mutationCount: mutations.length,
      screenshotCount: rec.screenshots.length,
      truncated: rec.truncated === true || events.length >= SESSION_RECORD_MAX_EVENTS,
      events,
      mutations,
      screenshots: rec.screenshots.map((s) => ({ t: s.t, data: s.data })),
    };
    sessionRecordPerTab.delete(tab.id);
    if (!rec.hadNetwork) networkModeTabs.delete(tab.id);
    if (!rec.hadConsole) consoleCaptureTabs.delete(tab.id);
    return result;
  }
  throw new Error(`Unknown session action: ${action} (expected record|export)`);
}

// ---- background service (chrome_background_service) ------------------------------------
const BACKGROUND_SERVICE_NAMES = ["backgroundFetch", "backgroundSync", "pushMessaging", "notifications", "paymentHandler", "periodicBackgroundSync"];

function recordBackgroundServiceEvent(tabId, eventParams) {
  const ev = eventParams?.backgroundServiceEvent;
  if (!ev || typeof ev !== "object") return;
  let st = backgroundServicePerTab.get(tabId);
  if (!st) return;
  ringPush(st.events, {
    timestamp: normalizeCdpTimestamp(ev.timestamp),
    origin: String(ev.origin || ""),
    service: String(ev.service || ""),
    eventName: String(ev.eventName || ""),
    instanceId: String(ev.instanceId || "").slice(0, 120),
    serviceWorkerRegistrationId: String(ev.serviceWorkerRegistrationId || "").slice(0, 120),
    metadata: Array.isArray(ev.eventMetadata) ? ev.eventMetadata.slice(0, 20).map((m) => ({ key: String(m.key || ""), value: String(m.value || "").slice(0, 500) })) : [],
  }, BACKGROUND_SERVICE_RING_MAX);
}

// background.service — chrome_background_service.
async function chromeBackgroundService(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  const action = String(params.action || "list");
  if (action === "list") {
    return { action, services: BACKGROUND_SERVICE_NAMES.slice(), count: BACKGROUND_SERVICE_NAMES.length };
  }
  const service = params.serviceName ? String(params.serviceName) : (params.service ? String(params.service) : null);
  if (!service) throw new Error(`chrome_background_service ${action} requires service (one of ${BACKGROUND_SERVICE_NAMES.join(", ")})`);
  let st = backgroundServicePerTab.get(tab.id);
  if (!st) { st = { observing: new Set(), recording: new Set(), events: [] }; backgroundServicePerTab.set(tab.id, st); }
  if (action === "observe") {
    const mode = String(params.mode || "recording");
    await cdp(tab.id, "BackgroundService.startObserving", { service, mode });
    if (mode === "recording" && params.shouldRecord !== false) {
      await cdp(tab.id, "BackgroundService.setRecording", { shouldRecord: true, service }).catch(() => undefined);
      st.recording.add(service);
    }
    st.observing.add(service);
    registerMode(tab.id, MODE_BACKGROUND_SERVICE);
    return { action, service, observing: true, mode, eventCount: st.events.filter((e) => e.service === service).length };
  }
  if (action === "stop") {
    await cdp(tab.id, "BackgroundService.stopObserving", { service }).catch(() => undefined);
    st.observing.delete(service);
    st.recording.delete(service);
    if (!st.observing.size) {
      backgroundServicePerTab.delete(tab.id);
      unregisterMode(tab.id, MODE_BACKGROUND_SERVICE);
    }
    return { action, service, observing: false };
  }
  if (action === "events") {
    const limit = Math.min(Math.max(Number(params.limit) || BACKGROUND_SERVICE_RING_MAX, 1), BACKGROUND_SERVICE_RING_MAX);
    const ring = st.events.filter((e) => e.service === service).slice(-BACKGROUND_SERVICE_RING_MAX);
    // BackgroundService.getEvents returns the browser-persisted events for the service; merge
    // with the live ring (deduped by instanceId) so a restart never empties the observation.
    let protocol = [];
    try {
      const res = await cdp(tab.id, "BackgroundService.getEvents", { service }).catch(() => null);
      if (res && Array.isArray(res.events)) {
        protocol = res.events.map((e) => ({
          timestamp: normalizeCdpTimestamp(Number(e?.timestamp)),
          origin: String(e?.origin || ""),
          service: String(e?.service || service),
          eventName: String(e?.eventName || ""),
          instanceId: String(e?.instanceId || "").slice(0, 120),
          serviceWorkerRegistrationId: String(e?.serviceWorkerRegistrationId || "").slice(0, 120),
          metadata: Array.isArray(e?.eventMetadata) ? e.eventMetadata.slice(0, 20).map((m) => ({ key: String(m?.key || ""), value: String(m?.value || "").slice(0, 500) })) : [],
          source: "protocol",
        }));
      }
    } catch {}
    const seen = new Set(protocol.map((e) => e.instanceId || `${e.timestamp}-${e.eventName}`));
    const merged = protocol.slice();
    for (const r of ring) {
      if (!seen.has(r.instanceId || `${r.timestamp}-${r.eventName}`)) merged.push({ ...r, source: "ring" });
    }
    merged.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    const events = merged.slice(-limit);
    return { action, service, events, count: events.length, limit };
  }
  throw new Error(`Unknown background service action: ${action} (expected list|observe|stop|events)`);
}

// ---- storage watch (chrome_watch_storage) ----------------------------------------------
function recordStorageWatchEvent(tabId, method, eventParams) {
  const st = storageWatchPerTab.get(tabId);
  if (!st) return;
  const t = Date.now();
  const origin = String(eventParams?.origin || st.origin || "");
  if (method === "Storage.indexedDBListUpdated") {
    ringPush(st.events, { t, origin, kind: "indexedDB", event: "listUpdated" }, STORAGE_WATCH_RING_MAX);
  } else if (method === "Storage.indexedDBContentUpdated") {
    ringPush(st.events, { t, origin, kind: "indexedDB", event: "contentUpdated", databaseName: String(eventParams?.databaseName || ""), objectStoreName: String(eventParams?.objectStoreName || "") }, STORAGE_WATCH_RING_MAX);
  } else if (method === "Storage.cacheStorageListUpdated") {
    ringPush(st.events, { t, origin, kind: "cacheStorage", event: "listUpdated" }, STORAGE_WATCH_RING_MAX);
  } else if (method === "Storage.cacheStorageContentUpdated") {
    ringPush(st.events, { t, origin, kind: "cacheStorage", event: "contentUpdated", cacheName: String(eventParams?.cacheName || "") }, STORAGE_WATCH_RING_MAX);
  }
}

// Capture the current origin IDB database + cache names (before/after diff material).
async function storageWatchSnapshot(tabId, origin) {
  const databases = [];
  const caches = [];
  try {
    const res = await cdp(tabId, "IndexedDB.requestDatabaseNames", { securityOrigin: origin }).catch(() => null);
    if (res && Array.isArray(res.databaseNames)) databases.push(...res.databaseNames.map(String));
  } catch {}
  try {
    const res = await cdp(tabId, "CacheStorage.requestCacheNames", { securityOrigin: origin }).catch(() => null);
    if (res && Array.isArray(res.caches)) caches.push(...res.caches.map((c) => String(c.cacheName || c.securityOrigin || "")));
  } catch {}
  return { databases, caches };
}

// storage.watch — chrome_watch_storage.
async function chromeWatchStorage(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  const action = String(params.action || "start");
  const origin = params.origin ? String(params.origin) : null;
  const trackKinds = Array.isArray(params.track) && params.track.length
    ? params.track.map((k) => String(k)).filter((k) => k === "indexedDB" || k === "cacheStorage")
    : ["indexedDB", "cacheStorage"];
  if (action === "start") {
    if (!origin) throw new Error("chrome_watch_storage start requires origin (e.g. https://example.com)");
    const existing = storageWatchPerTab.get(tab.id);
    if (existing && existing.tracking.size) return { watching: true, alreadyWatching: true, origin: existing.origin, tracking: Array.from(existing.tracking) };
    const st = { tracking: new Set(), origin, events: [], before: null };
    if (trackKinds.includes("indexedDB")) {
      await cdp(tab.id, "Storage.trackIndexedDBForOrigin", { origin });
      st.tracking.add("indexedDB");
    }
    if (trackKinds.includes("cacheStorage")) {
      await cdp(tab.id, "Storage.trackCacheStorageForOrigin", { origin });
      st.tracking.add("cacheStorage");
    }
    st.before = await storageWatchSnapshot(tab.id, origin).catch(() => null);
    storageWatchPerTab.set(tab.id, st);
    registerMode(tab.id, MODE_STORAGE_WATCH);
    return { watching: true, origin, tracking: Array.from(st.tracking), before: st.before };
  }
  if (action === "stop") {
    const st = storageWatchPerTab.get(tab.id);
    if (!st) return { watching: false };
    if (st.tracking.has("indexedDB")) await cdp(tab.id, "Storage.untrackIndexedDBForOrigin", { origin: st.origin }).catch(() => undefined);
    if (st.tracking.has("cacheStorage")) await cdp(tab.id, "Storage.untrackCacheStorageForOrigin", { origin: st.origin }).catch(() => undefined);
    storageWatchPerTab.delete(tab.id);
    unregisterMode(tab.id, MODE_STORAGE_WATCH);
    return { watching: false };
  }
  if (action === "events") {
    const st = storageWatchPerTab.get(tab.id);
    if (!st) throw new Error("No storage watch active on this tab — call chrome_watch_storage start first");
    const after = await storageWatchSnapshot(tab.id, st.origin).catch(() => null);
    const before = st.before || { databases: [], caches: [] };
    const dbAdded = (after?.databases || []).filter((d) => !before.databases.includes(d));
    const dbRemoved = before.databases.filter((d) => !(after?.databases || []).includes(d));
    const cacheAdded = (after?.caches || []).filter((c) => !before.caches.includes(c));
    const cacheRemoved = before.caches.filter((c) => !(after?.caches || []).includes(c));
    return {
      origin: st.origin,
      tracking: Array.from(st.tracking),
      events: st.events.slice(-STORAGE_WATCH_RING_MAX),
      count: st.events.length,
      diff: { databasesAdded: dbAdded, databasesRemoved: dbRemoved, cachesAdded: cacheAdded, cachesRemoved: cacheRemoved },
    };
  }
  throw new Error(`Unknown storage watch action: ${action} (expected start|stop|events)`);
}

// ---- event breakpoints (chrome_event_breakpoint) --------------------------------------
// debug.eventBreak: persistent set/remove/list (MODE_EVENT_BREAKPOINTS, pauses recorded + auto-
// resumed by the Debugger.paused branch) or a one-shot capture (waiter + remove + resume rail).
const EVENT_BREAK_ANY = "*";

async function chromeEventBreakpoint(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  await enableCdpDomain(tab.id, "Debugger");
  await enableCdpDomain(tab.id, "DOMDebugger");
  const action = String(params.action || "set");
  if (action === "list") {
    const st = eventBreakPerTab.get(tab.id);
    const names = st ? Array.from(st.breakpoints) : [];
    return { action, eventNames: names, count: names.length, pauseCount: st ? st.pauses.length : 0 };
  }
  if (action === "set" || action === "remove") {
    const names = Array.isArray(params.eventNames) ? params.eventNames.map((n) => String(n)) : (params.eventName ? [String(params.eventName)] : []);
    if (!names.length) throw new Error(`chrome_event_breakpoint ${action} requires eventNames (e.g. ["click", "*"] for all)`);
    let st = eventBreakPerTab.get(tab.id);
    if (!st) { st = { breakpoints: new Set(), pauses: [] }; eventBreakPerTab.set(tab.id, st); }
    if (action === "set") {
      await cdp(tab.id, "DOMDebugger.setEventListenerBreakpoints", { eventListenerNames: names });
      for (const name of names) st.breakpoints.add(name);
    } else {
      await cdp(tab.id, "DOMDebugger.removeEventListenerBreakpoints", { eventListenerNames: names }).catch(() => undefined);
      for (const name of names) st.breakpoints.delete(name);
    }
    if (st.breakpoints.size) registerMode(tab.id, MODE_EVENT_BREAKPOINTS);
    else { eventBreakPerTab.delete(tab.id); unregisterMode(tab.id, MODE_EVENT_BREAKPOINTS); }
    return { action, eventNames: names, active: Array.from(st.breakpoints || []), count: (st.breakpoints || new Set()).size };
  }
  if (action === "capture") {
    const names = Array.isArray(params.eventNames) ? params.eventNames.map((n) => String(n)) : [String(params.eventName || EVENT_BREAK_ANY)];
    const waitMs = Math.min(Math.max(Number(params.timeoutMs) || 10_000, 100), EVENT_BREAK_MAX_WAIT_MS);
    let waiterEntry = null;
    const waiter = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (eventBreakWaiters.get(tab.id) === waiterEntry) eventBreakWaiters.delete(tab.id);
        reject(new Error(`No event (${names.join(", ")}) fired within ${waitMs}ms — the temporary breakpoint was removed.`));
      }, waitMs);
      waiterEntry = { resolve, reject, timer, eventNames: names };
      eventBreakWaiters.set(tab.id, waiterEntry);
    });
    try {
      await cdp(tab.id, "DOMDebugger.setEventListenerBreakpoints", { eventListenerNames: names });
      await waiter;
      const paused = pausedTabs.get(tab.id);
      const frames = paused ? paused.callFrames : [];
      const stack = frames.map((f) => ({ functionName: f.functionName, url: f.url, lineNumber: f.lineNumber, columnNumber: f.columnNumber }));
      if (pausedTabs.delete(tab.id)) unregisterMode(tab.id, MODE_PAUSED);
      await cdp(tab.id, "Debugger.resume", {}).catch(() => undefined);
      return { captured: true, eventNames: names, stack, frameCount: stack.length };
    } finally {
      eventBreakWaiters.delete(tab.id);
      await cdp(tab.id, "DOMDebugger.removeEventListenerBreakpoints", { eventListenerNames: names }).catch(() => undefined);
    }
  }
  throw new Error(`Unknown event breakpoint action: ${action} (expected set|remove|list|capture)`);
}

// ---- DOM breakpoints (chrome_dom_breakpoint) ------------------------------------------
// debug.domBreak: DOMDebugger.setDOMBreakpoint {nodeId, type} on a resolved node; same rail
// semantics as event breakpoints (persistent mode records + auto-resumes, capture waits once).
const DOM_BREAK_TYPES = ["subtree-modified", "attribute-modified", "node-removed"];

async function chromeDomBreakpoint(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  await enableCdpDomain(tab.id, "Debugger");
  await enableCdpDomain(tab.id, "DOMDebugger");
  const action = String(params.action || "set");
  const types = Array.isArray(params.types)
    ? params.types.map((t) => String(t)).filter((t) => DOM_BREAK_TYPES.includes(t))
    : (params.type ? [String(params.type)].filter((t) => DOM_BREAK_TYPES.includes(t)) : []);
  if (action === "list") {
    const st = domBreakPerTab.get(tab.id);
    return { action, types: st ? Array.from(st.types) : [], pauseCount: st ? st.pauses.length : 0 };
  }
  if (types.length === 0) throw new Error(`chrome_dom_breakpoint requires types from ${DOM_BREAK_TYPES.join(", ")}`);
  if (action === "set" || action === "remove") {
    const nodeParams = params.uid || params.selector ? { uid: params.uid ?? null, selector: params.selector ?? null } : null;
    const resolved = nodeParams ? await resolveCdpNode(tab.id, nodeParams) : null;
    let st = domBreakPerTab.get(tab.id);
    if (!st) { st = { types: new Set(), node: nodeParams, pauses: [] }; domBreakPerTab.set(tab.id, st); }
    try {
      for (const type of types) {
        if (action === "set") {
          if (!resolved) throw new Error("chrome_dom_breakpoint set requires uid or selector");
          await cdp(tab.id, "DOMDebugger.setDOMBreakpoint", { nodeId: resolved.nodeId, type });
          st.types.add(type);
        } else {
          if (resolved) await cdp(tab.id, "DOMDebugger.removeDOMBreakpoint", { nodeId: resolved.nodeId, type }).catch(() => undefined);
          st.types.delete(type);
        }
      }
      if (st.types.size) registerMode(tab.id, MODE_DOM_BREAKPOINTS);
      else { domBreakPerTab.delete(tab.id); unregisterMode(tab.id, MODE_DOM_BREAKPOINTS); }
      return { action, types, active: Array.from(st.types || []), node: nodeParams };
    } finally {
      if (resolved) await cdp(tab.id, "Runtime.releaseObject", { objectId: resolved.objectId }).catch(() => undefined);
    }
  }
  if (action === "capture") {
    const nodeParams = params.uid || params.selector ? { uid: params.uid ?? null, selector: params.selector ?? null } : null;
    if (!nodeParams) throw new Error("chrome_dom_breakpoint capture requires uid or selector");
    const type = types[0];
    const waitMs = Math.min(Math.max(Number(params.timeoutMs) || 10_000, 100), EVENT_BREAK_MAX_WAIT_MS);
    const resolved = await resolveCdpNode(tab.id, nodeParams);
    let waiterEntry = null;
    const waiter = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (domBreakWaiters.get(tab.id) === waiterEntry) domBreakWaiters.delete(tab.id);
        reject(new Error(`No DOM ${type} mutation within ${waitMs}ms — the temporary breakpoint was removed.`));
      }, waitMs);
      waiterEntry = { resolve, reject, timer, type };
      domBreakWaiters.set(tab.id, waiterEntry);
    });
    try {
      await cdp(tab.id, "DOMDebugger.setDOMBreakpoint", { nodeId: resolved.nodeId, type });
      await waiter;
      const paused = pausedTabs.get(tab.id);
      const frames = paused ? paused.callFrames : [];
      const stack = frames.map((f) => ({ functionName: f.functionName, url: f.url, lineNumber: f.lineNumber, columnNumber: f.columnNumber }));
      if (pausedTabs.delete(tab.id)) unregisterMode(tab.id, MODE_PAUSED);
      await cdp(tab.id, "Debugger.resume", {}).catch(() => undefined);
      return { captured: true, type, stack, frameCount: stack.length };
    } finally {
      domBreakWaiters.delete(tab.id);
      await cdp(tab.id, "Runtime.releaseObject", { objectId: resolved.objectId }).catch(() => undefined);
      await cdp(tab.id, "DOMDebugger.removeDOMBreakpoint", { nodeId: resolved.nodeId, type }).catch(() => undefined);
    }
  }
  throw new Error(`Unknown DOM breakpoint action: ${action} (expected set|remove|list|capture)`);
}

// ---- IME composition (chrome_ime_compose) ----------------------------------------------
// page.ime — Input.imeSetComposition / Input.imeCommitComposition (CJK/predictive entry).
async function chromeImeCompose(params) {
  const tab = await getTabByParams(params);
  const pauseNote = await ensurePageUsable(tab.id, "ime composition");
  await attachDebugger(tab.id);
  const action = String(params.action || "compose");
  if (action === "compose" || action === "set") {
    const text = params.text !== undefined ? String(params.text) : "";
    const selectionStart = typeof params.selectionStart === "number" ? params.selectionStart : text.length;
    const selectionEnd = typeof params.selectionEnd === "number" ? params.selectionEnd : selectionStart;
    const payload = { text, selectionStart, selectionEnd };
    if (typeof params.replacementStart === "number") payload.replacementStart = params.replacementStart;
    if (typeof params.replacementEnd === "number") payload.replacementEnd = params.replacementEnd;
    await cdp(tab.id, "Input.imeSetComposition", payload);
    const result = { composed: true, text, selectionStart, selectionEnd, committed: false };
    if (pauseNote) result.pausedAutoResumed = pauseNote;
    return result;
  }
  if (action === "commit") {
    const payload = {};
    if (params.text !== undefined) payload.text = String(params.text);
    await cdp(tab.id, "Input.imeCommitComposition", payload);
    const result = { composed: false, committed: true, text: params.text !== undefined ? String(params.text) : null };
    if (pauseNote) result.pausedAutoResumed = pauseNote;
    return result;
  }
  throw new Error(`Unknown ime action: ${action} (expected compose|commit)`);
}

// ---- virtual time (chrome_virtual_time) ------------------------------------------------
// page.virtualTime — Emulation.setVirtualTimePolicy with budgetExpired handling. NEVER combined
// with printToPDF (chromePdf guards against an active MODE_VIRTUAL_TIME).
async function chromeVirtualTime(params) {
  const action = String(params.action || "start");
  const tabId = Number(params?.targetId);
  const hasTab = Number.isInteger(tabId) && tabId > 0;
  if (action === "status") {
    const tab = await getTabByParams(params);
    const vt = virtualTimePerTab.get(tab.id);
    return vt ? { active: true, ...vt } : { active: false };
  }
  if (action === "reset" || action === "pause") {
    const tab = await getTabByParams(params);
    await attachDebugger(tab.id);
    const policy = action === "pause" ? "pause" : "advance";
    const res = await cdp(tab.id, "Emulation.setVirtualTimePolicy", { policy, maxVirtualTimeTaskStarvationCount: 1000 }).catch(() => null);
    const vt = virtualTimePerTab.get(tab.id) || { policy, budgetMs: null, budgetExpired: false };
    vt.policy = policy;
    if (action === "reset") {
      vt.budgetMs = null;
      vt.budgetExpired = false;
      virtualTimePerTab.delete(tab.id);
      unregisterMode(tab.id, MODE_VIRTUAL_TIME);
    } else {
      virtualTimePerTab.set(tab.id, vt);
      registerMode(tab.id, MODE_VIRTUAL_TIME);
    }
    return { action, policy, virtualTimeTicksBase: res?.virtualTimeTicksBase ?? null, active: virtualTimePerTab.has(tab.id) };
  }
  if (action === "start" || action === "advance") {
    const budgetMs = Math.min(Math.max(Number(params.budgetMs) || 0, 0), VIRTUAL_TIME_MAX_BUDGET_MS);
    const policy = params.waitForNavigation === true ? "pauseIfNetworkFetchesPending" : "advance";
    const setParams = { policy, maxVirtualTimeTaskStarvationCount: 1000 };
    if (budgetMs > 0) setParams.budget = budgetMs;
    if (params.initialVirtualTime) setParams.initialVirtualTime = Number(params.initialVirtualTime);
    // Issue setVirtualTimePolicy and arm the budget-expired waiter IN THE DISPATCH TICK so the
    // deterministic CDP event drives the advance; a cold tab (not yet attached) fails fast with
    // "Debugger is not attached" and the call is re-issued after attach below.
    let pending = hasTab ? cdpSend(tabId, "Emulation.setVirtualTimePolicy", setParams, VIRTUAL_TIME_BUDGET_WAIT_MS) : null;
    let budgetWaiterEntry = null;
    let budgetWaiter = null;
    if (budgetMs > 0 && hasTab) {
      budgetWaiter = new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (virtualTimeWaiters.get(tabId) === budgetWaiterEntry) virtualTimeWaiters.delete(tabId);
          resolve({ expired: false });
        }, VIRTUAL_TIME_BUDGET_WAIT_MS);
        budgetWaiterEntry = { resolve: (ev) => resolve(ev || { expired: true }), timer };
        virtualTimeWaiters.set(tabId, budgetWaiterEntry);
      });
    }
    const tab = await getTabByParams(params);
    await attachDebugger(tab.id);
    let res = null;
    if (pending) {
      try {
        res = await pending;
      } catch (error) {
        if (!/not attached/i.test(String(error?.message || error))) throw error;
        res = await cdp(tab.id, "Emulation.setVirtualTimePolicy", setParams);
      }
    } else {
      res = await cdp(tab.id, "Emulation.setVirtualTimePolicy", setParams);
    }
    const vt = {
      policy, budgetMs: budgetMs > 0 ? budgetMs : null, budgetExpired: false,
      virtualTimeTicksBase: res?.virtualTimeTicksBase ?? null,
    };
    virtualTimePerTab.set(tab.id, vt);
    registerMode(tab.id, MODE_VIRTUAL_TIME);
    let budgetExpired = false;
    let advancedMs = null;
    if (budgetMs > 0) {
      const ev = budgetWaiter ? await budgetWaiter : { expired: false };
      const waiter = virtualTimeWaiters.get(tab.id);
      if (waiter) { virtualTimeWaiters.delete(tab.id); clearTimeout(waiter.timer); }
      budgetExpired = ev.expired === true;
      if (typeof ev.elapsedVirtualTime === "number") advancedMs = ev.elapsedVirtualTime;
      else if (typeof ev.advancedMs === "number") advancedMs = ev.advancedMs;
      if (virtualTimePerTab.get(tab.id)) virtualTimePerTab.get(tab.id).budgetExpired = budgetExpired;
    }
    return { action, policy, budgetMs: budgetMs > 0 ? budgetMs : null, budgetExpired, advancedMs, virtualTimeTicksBase: vt.virtualTimeTicksBase };
  }
  throw new Error(`Unknown virtual time action: ${action} (expected start|advance|pause|reset|status)`);
}

// ---- device matrix (chrome_device_matrix) ----------------------------------------------
// page.deviceMatrix — compose emulation + screenshot + perfMetrics per profile (bounded sweep).
const DEVICE_MATRIX_DEFAULT_PROFILES = [
  { name: "desktop-1280x800", width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
  { name: "mobile-390x844", width: 390, height: 844, deviceScaleFactor: 3, mobile: true },
];

function normalizeDeviceMatrixProfiles(profiles) {
  if (!Array.isArray(profiles) || !profiles.length) return DEVICE_MATRIX_DEFAULT_PROFILES.slice();
  return profiles.slice(0, DEVICE_MATRIX_MAX_PROFILES).map((p) => {
    const rec = {
      name: p && p.name ? String(p.name).replace(/[^\w-]+/g, "-") : `profile-${Math.floor(Math.random() * 1e6)}`,
      width: Math.max(Number(p?.width) || 1280, 200),
      height: Math.max(Number(p?.height) || 800, 200),
      deviceScaleFactor: Math.max(Number(p?.deviceScaleFactor) || 1, 0.25),
      mobile: p?.mobile === true,
    };
    if (p?.ua) rec.ua = String(p.ua);
    if (p?.platform) rec.platform = String(p.platform);
    return rec;
  });
}

async function chromeDeviceMatrix(params) {
  const tab = await getTabByParams(params);
  const pauseNote = await ensurePageUsable(tab.id, "device matrix");
  await attachDebugger(tab.id);
  const profiles = normalizeDeviceMatrixProfiles(params.profiles);
  const format = String(params.format || "jpeg");
  const quality = typeof params.quality === "number" ? params.quality : 60;
  const results = [];
  for (const profile of profiles) {
    const metricsOverride = {
      width: profile.width, height: profile.height, deviceScaleFactor: profile.deviceScaleFactor, mobile: profile.mobile,
    };
    try {
      await cdp(tab.id, "Emulation.setDeviceMetricsOverride", metricsOverride);
      if (profile.ua) await cdp(tab.id, "Emulation.setUserAgentOverride", { userAgent: profile.ua, platform: profile.platform || undefined }).catch(() => undefined);
      await sleep(120);
      const shot = await cdp(tab.id, "Page.captureScreenshot", { format: format === "png" ? "png" : "jpeg", quality: format === "png" ? undefined : quality, fromSurface: true });
      await enableCdpDomain(tab.id, "Performance").catch(() => undefined);
      const perf = await cdp(tab.id, "Performance.getMetrics").catch(() => null);
      const metrics = Array.isArray(perf?.metrics) ? perf.metrics.map((m) => ({ name: m.name, value: m.value })) : [];
      results.push({ name: profile.name, emulation: metricsOverride, screenshot: typeof shot?.data === "string" ? shot.data : null, perfMetrics: metrics });
    } catch (error) {
      results.push({ name: profile.name, emulation: metricsOverride, error: String(error?.message || error).slice(0, 300) });
    } finally {
      await cdp(tab.id, "Emulation.clearDeviceMetricsOverride", {}).catch(() => undefined);
      await cdp(tab.id, "Emulation.setUserAgentOverride", { userAgent: navigator.userAgent }).catch(() => undefined);
    }
  }
  const result = { profiles: results, count: results.length, format, capped: profiles.length >= DEVICE_MATRIX_MAX_PROFILES };
  if (pauseNote) result.pausedAutoResumed = pauseNote;
  return result;
}

// ---- MHTML snapshot (chrome_snapshot_mhtml) --------------------------------------------
// page.mhtml — Page.captureSnapshot {format:"mhtml"} (base64 to host file writer).
async function chromeSnapshotMhtml(params) {
  const tabId = Number(params?.targetId);
  const hasTab = Number.isInteger(tabId) && tabId > 0;
  // Issue Page.captureSnapshot in the dispatch tick (the base64 payload arrives in the command
  // callback; an already-attached tab resolves it directly). A cold tab (not yet attached) fails
  // fast with "Debugger is not attached" and the call is re-issued after attach below.
  const pending = hasTab ? cdpSend(tabId, "Page.captureSnapshot", { format: "mhtml" }, PRINT_TO_PDF_TIMEOUT_MS) : null;
  const tab = await getTabByParams(params);
  const pauseNote = await ensurePageUsable(tab.id, "mhtml export");
  await attachDebugger(tab.id);
  let res = null;
  if (pending) {
    try {
      res = await pending;
    } catch (error) {
      if (!/not attached/i.test(String(error?.message || error))) throw error;
      res = await cdpSend(tab.id, "Page.captureSnapshot", { format: "mhtml" }, PRINT_TO_PDF_TIMEOUT_MS);
    }
  } else {
    res = await cdpSend(tab.id, "Page.captureSnapshot", { format: "mhtml" }, PRINT_TO_PDF_TIMEOUT_MS);
  }
  if (!res || typeof res.data !== "string") {
    const reason = res && res.__error ? res.__error : "Page.captureSnapshot returned no data";
    return { supported: false, reason: reason.slice(0, 400), hint: "MHTML export may require headless Chrome on some builds." };
  }
  const base64 = res.data;
  const result = {
    supported: true,
    base64Length: base64.length,
    tooLarge: base64.length > MHTML_MAX_BASE64_CHARS,
    truncated: false,
  };
  if (result.tooLarge) {
    result.hint = "MHTML exceeds the bridge result cap — the page is too large for a single-file archive.";
  } else {
    result.data = base64;
  }
  if (pauseNote) result.pausedAutoResumed = pauseNote;
  return result;
}

// ---- TLS certificate (chrome_network_tls) ----------------------------------------------
// network.certificate — best-effort X.509 surface: Network.getCertificate tableNames + the
// securityDetails captured on network entries (subject/issuer/validity/SANs) when capture was on.
function pickTlsEntry(stored, params) {
  if (!stored) return null;
  if (params.requestId && stored.has(String(params.requestId))) return stored.get(String(params.requestId));
  if (params.urlIncludes) {
    const needle = String(params.urlIncludes);
    const matches = Array.from(stored.values()).filter((e) => String(e.url || "").includes(needle));
    return matches.length ? matches[matches.length - 1] : null;
  }
  return null;
}

async function chromeNetworkTls(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  const origin = params.origin ? String(params.origin) : null;
  const result = { bestEffort: true };
  if (origin) {
    result.origin = origin;
    const res = await cdp(tab.id, "Network.getCertificate", { origin }).catch((error) => ({ __error: String(error?.message || error) }));
    if (res && !res.__error && Array.isArray(res.tableNames)) {
      const limit = Math.min(Math.max(Number(params.limit) || NETWORK_CERT_TABLE_NAMES_MAX, 1), NETWORK_CERT_TABLE_NAMES_MAX);
      result.tableNames = res.tableNames.slice(0, limit);
      result.tableNamesCapped = res.tableNames.length > limit;
    } else if (res && res.__error) {
      result.degraded = true;
      result.error = res.__error.slice(0, 300);
    }
  }
  if (params.requestId || params.urlIncludes) {
    const stored = cdpNetworkEntries.get(tab.id);
    const entry = pickTlsEntry(stored, params);
    if (entry && entry.securityDetails) {
      result.securityDetails = {
        protocol: entry.securityDetails.protocol || null,
        subjectName: entry.securityDetails.subjectName || null,
        issuer: entry.securityDetails.issuer || null,
        validFrom: entry.securityDetails.validFrom ?? null,
        validTo: entry.securityDetails.validTo ?? null,
        sanList: Array.isArray(entry.securityDetails.sanList) ? entry.securityDetails.sanList.slice(0, 20) : [],
        certificateId: entry.securityDetails.certificateId ?? null,
        cipher: entry.securityDetails.cipher || null,
        keyExchange: entry.securityDetails.keyExchange || null,
      };
      result.requestId = entry.requestId;
      result.url = String(entry.url || "").slice(0, 300);
      result.securityDetailsAvailable = true;
    } else {
      result.securityDetailsAvailable = false;
      result.securityDetailsError = "No TLS securityDetails captured — enable chrome_network_capture and reload while the request is made.";
    }
  }
  if (result.tableNames === undefined && result.securityDetails === undefined) {
    throw new Error("chrome_network_tls requires origin (Network.getCertificate) or a captured request (requestId/urlIncludes with chrome_network_capture on)");
  }
  return result;
}

// ---- DOM snapshot (chrome_dom_snapshot) ------------------------------------------------
// dom.snapshot — DOMSnapshot.captureSnapshot, written to a file by the host. The full snapshot
// JSON is inlined only while under the bridge cap; beyond that a structural summary is returned.
async function chromeDomSnapshot(params) {
  const tab = await getTabByParams(params);
  const pauseNote = await ensurePageUsable(tab.id, "dom snapshot");
  await attachDebugger(tab.id);
  await enableCdpDomain(tab.id, "DOMSnapshot").catch(() => undefined);
  const computedStyles = Array.isArray(params.computedStyles)
    ? params.computedStyles.map((s) => String(s)).slice(0, 50)
    : ["color", "font-size", "font-family", "display", "position", "width", "height", "background-color"];
  const res = await cdpSend(tab.id, "DOMSnapshot.captureSnapshot", { computedStyles, includePaintOrder: true, includeDOMRects: true }, 60_000);
  const snap = res || {};
  const documents = Array.isArray(snap.documents) ? snap.documents : [];
  const strings = Array.isArray(snap.strings) ? snap.strings : [];
  const docSummaries = documents.slice(0, 20).map((d) => {
    const nodes = d && d.nodes ? d.nodes : {};
    const layout = d && d.layout ? d.layout : {};
    return {
      documentURL: typeof d.documentURL === "number" ? (strings[d.documentURL] || "") : "",
      title: typeof d.title === "number" ? (strings[d.title] || "") : "",
      frameId: d.frameId ? String(d.frameId) : null,
      nodeCount: Array.isArray(nodes.nodeType) ? nodes.nodeType.length : 0,
      layoutCount: Array.isArray(layout.nodeIndex) ? layout.nodeIndex.length : 0,
      textBoxCount: Array.isArray(d.textBoxes && d.textBoxes.start) ? d.textBoxes.start.length : 0,
    };
  });
  const totalNodes = docSummaries.reduce((a, d) => a + d.nodeCount, 0);
  let bytes = 0;
  try { bytes = JSON.stringify(snap).length; } catch { bytes = -1; }
  const summary = { documentCount: documents.length, totalNodes, stringPool: strings.length, documents: docSummaries, bytes };
  const result = { summary, truncated: false };
  if (bytes > 0 && bytes <= DOM_SNAPSHOT_MAX_INLINE_BYTES) {
    result.snapshot = snap;
  } else {
    result.summaryOnly = true;
    result.snapshotTooLarge = bytes;
    result.hint = "DOM snapshot exceeds the bridge result cap — use chrome_snapshot or chrome_a11y_tree for a smaller capture.";
  }
  if (pauseNote) result.pausedAutoResumed = pauseNote;
  return result;
}

// ---- CSS audit (chrome_css_audit) -------------------------------------------------------
// ---- Shared colour probe (page-side) ----------------------------------------------------
// A computed colour keeps its colour space: `color: oklch(0.52 0.014 260)` reads back as that
// string, so a numeric parse of it scores oklch channels on the 0-255 RGB scale — the source of
// the false contrast failures. Paint a 1x1 canvas and read the pixel instead: the engine's own
// pipeline resolves oklch / color-mix / relative syntax to sRGB, and both audits share the result.
// A value the engine refuses (a page that removed 2D contexts, a throwing readback, garbage)
// returns null, so a caller reports an unresolved node instead of scoring it as a failure. Alpha
// is returned so a caller can walk past a translucent ground instead of compositing it wrongly.
const CSS_CONTRAST_PROBE_SRC = `
  const piProbe = (() => {
    let ctx = null;
    let unusable = false;
    const cache = new Map();
    const getCtx = () => {
      if (ctx || unusable) return ctx;
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 1;
        canvas.height = 1;
        ctx = canvas.getContext('2d', { willReadFrequently: true });
      } catch (e) { ctx = null; }
      if (!ctx) unusable = true;
      return ctx;
    };
    const piSrgb = (value) => {
      const text = String(value == null ? '' : value).trim();
      if (!text) return null;
      const hit = cache.get(text);
      if (hit !== undefined) return hit;
      let out = null;
      const probe = getCtx();
      if (probe) {
        try {
          // A rejected assignment leaves fillStyle untouched. The sentinel carries a fractional
          // alpha so no real computed colour can serialize to the same string.
          probe.fillStyle = 'rgba(1, 2, 3, 0.0123)';
          const marker = probe.fillStyle;
          probe.fillStyle = text;
          if (probe.fillStyle !== marker) {
            probe.clearRect(0, 0, 1, 1);
            probe.fillStyle = text;
            probe.fillRect(0, 0, 1, 1);
            const px = probe.getImageData(0, 0, 1, 1).data;
            out = [px[0], px[1], px[2], px[3] / 255];
          }
        } catch (e) {
          out = null;
          unusable = true;
        }
      }
      cache.set(text, out);
      return out;
    };
    const piLuminance = (rgb) => {
      if (!rgb || rgb.length < 3) return null;
      const ch = [];
      for (let i = 0; i < 3; i++) {
        const v = Number(rgb[i]) / 255;
        if (!Number.isFinite(v)) return null;
        ch.push(v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
      }
      return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
    };
    const piRatio = (fg, bg) => {
      const a = piLuminance(fg);
      const b = piLuminance(bg);
      if (a === null || b === null) return null;
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    };
    const piVerdict = (fg, bg, need) => {
      const ratio = piRatio(fg, bg);
      if (ratio === null) return { verdict: 'unresolved', ratio: null };
      return { verdict: ratio < need ? 'low' : 'ok', ratio: ratio };
    };
    const piOpaque = (rgb) => !!rgb && rgb[3] >= 0.95;
    return { piSrgb: piSrgb, piLuminance: piLuminance, piRatio: piRatio, piVerdict: piVerdict, piOpaque: piOpaque };
  })();
`;

// css.audit — client-side aggregation over layout/computed-style primitives (in-page scan,
// bounded element + comparison budgets; zero new CDP domains).
async function chromeCssAudit(params) {
  const tab = await getTabByParams(params);
  const pauseNote = await ensurePageUsable(tab.id, "css audit");
  await attachDebugger(tab.id);
  const maxElements = Math.min(Math.max(Number(params.maxElements) || CSS_AUDIT_MAX_ELEMENTS, 1), CSS_AUDIT_MAX_ELEMENTS);
  const expr = `(() => {
    ${CSS_CONTRAST_PROBE_SRC}
    const MAX_EL = ${maxElements};
    const MAX_COMPARE = ${CSS_AUDIT_MAX_COMPARISONS};
    const MAX_CONTRAST = ${CSS_AUDIT_MAX_CONTRAST};
    const issues = [];
    const counts = { overlap: 0, zeroSize: 0, truncated: 0, lowContrast: 0, unresolvedContrast: 0, hidden: 0, scanned: 0 };
    const idHint = (el) => { const p = [el.tagName.toLowerCase()]; if (el.id) p.push('#' + el.id); if (typeof el.className === 'string') { const c = el.className.split(/\\s+/).filter(Boolean).slice(0, 2); if (c.length) p.push('.' + c.join('.')); } return p.join(''); };
    const all = Array.from(document.querySelectorAll('body *')).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }).slice(0, MAX_EL);
    counts.scanned = all.length;
    let zeroScanned = 0;
    for (const el of document.querySelectorAll('div,span,button,a,img,input,select,textarea,ul,li,table')) {
      if (zeroScanned >= MAX_EL) break;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      if (r.width === 0 && r.height === 0 && cs.display !== 'none' && cs.visibility !== 'hidden') {
        counts.zeroSize++; issues.push({ kind: 'zero-size', hint: idHint(el), detail: '0x0 rect but not display:none' }); zeroScanned++;
      }
    }
    const rects = all.map((el) => { const r = el.getBoundingClientRect(); return { el, r }; });
    let comparisons = 0;
    outer: for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        if (comparisons++ >= MAX_COMPARE) break outer;
        const a = rects[i], b = rects[j];
        const r1 = a.r, r2 = b.r;
        const overlapW = Math.max(0, Math.min(r1.right, r2.right) - Math.max(r1.left, r2.left));
        const overlapH = Math.max(0, Math.min(r1.bottom, r2.bottom) - Math.max(r1.top, r2.top));
        const overlapArea = overlapW * overlapH;
        const minArea = Math.min(r1.width * r1.height, r2.width * r2.height);
        if (minArea > 0 && overlapArea / minArea > 0.7) {
          const zi = Number(getComputedStyle(a.el).zIndex) || 0;
          const zj = Number(getComputedStyle(b.el).zIndex) || 0;
          if (zi > zj) {
            counts.overlap++;
            issues.push({ kind: 'overlap', hint: idHint(b.el) + ' covered by ' + idHint(a.el), detail: 'zIndex ' + zi + ' vs ' + zj + ' covers ~' + Math.round((overlapArea / minArea) * 100) + '%' });
          }
        }
      }
    }
    let truncScanned = 0;
    for (const el of all) {
      if (truncScanned >= MAX_EL) break;
      const cs = getComputedStyle(el);
      if (cs.overflowX === 'hidden' && el.scrollWidth > el.clientWidth + 1 && el.textContent && el.textContent.trim()) {
        counts.truncated++;
        issues.push({ kind: 'truncated', hint: idHint(el), detail: 'scrollWidth ' + el.scrollWidth + ' > clientWidth ' + el.clientWidth });
        truncScanned++;
      }
    }
    let contrastChecked = 0;
    for (const el of all) {
      if (contrastChecked >= MAX_CONTRAST) break;
      if (!el.textContent || !el.textContent.trim() || el.children.length > 2) continue;
      contrastChecked++;
      const cs = getComputedStyle(el);
      const fgTriple = piProbe.piSrgb(cs.color);
      // Resolve the painted ground by walking to the root, not a fixed eight levels: a text node
      // inside a list row sits ~10 parents below the page background, and the cap fell through to
      // white, which no palette contains. The probe reports alpha, so a translucent row is walked
      // past rather than composited into a wrong score.
      let bgCss = cs.backgroundColor;
      let bgTriple = piProbe.piSrgb(bgCss);
      let walker = el;
      let depth = 0;
      while (!piProbe.piOpaque(bgTriple) && walker.parentElement && depth < 32) {
        walker = walker.parentElement;
        bgCss = getComputedStyle(walker).backgroundColor;
        bgTriple = piProbe.piSrgb(bgCss);
        depth++;
      }
      if (!piProbe.piOpaque(bgTriple)) {
        bgCss = getComputedStyle(document.documentElement).backgroundColor;
        bgTriple = piProbe.piSrgb(bgCss);
      }
      if (!piProbe.piOpaque(bgTriple)) {
        bgTriple = [255, 255, 255, 1];
        bgCss = 'rgb(255, 255, 255)';
      }
      const fontSize = parseFloat(cs.fontSize) || 16;
      const weight = Number(cs.fontWeight) || 400;
      const large = fontSize >= 18 || (fontSize >= 14 && weight >= 600);
      const need = large ? 3 : 4.5;
      const verdict = fgTriple ? piProbe.piVerdict(fgTriple, bgTriple, need) : { verdict: 'unresolved', ratio: null };
      if (verdict.verdict === 'unresolved') {
        counts.unresolvedContrast++;
      } else if (verdict.verdict === 'low') {
        counts.lowContrast++;
        issues.push({ kind: 'low-contrast', hint: idHint(el), detail: 'contrast ' + verdict.ratio.toFixed(2) + ' < ' + need + ' (' + cs.color + ' on ' + bgCss + ')' });
      }
    }
    counts.hidden = all.filter((el) => getComputedStyle(el).visibility === 'hidden').length;
    return { issues: issues.slice(0, ${CSS_AUDIT_MAX_ELEMENTS}), counts, capped: issues.length >= ${CSS_AUDIT_MAX_ELEMENTS} };
  })()`;
  const res = await cdpEval(tab.id, expr);
  if (res.exceptionDetails) throw new Error(`chrome_css_audit failed: ${cdpExceptionText(res.exceptionDetails) || "evaluation failed"}`);
  const v = res && res.result ? res.result.value : null;
  const result = v || { issues: [], counts: {}, capped: false };
  if (pauseNote) result.pausedAutoResumed = pauseNote;
  return result;
}

// ---- A11y audit (chrome_a11y_audit) ------------------------------------------------------
// a11y.audit — Lighthouse-lite report: engine AX-tree structural violations (missing names /
// alts / input labels) + bounded low-contrast checks resolved through the shared in-page colour
// probe (see CSS_CONTRAST_PROBE_SRC). An AX StaticText node is a text node, where getComputedStyle
// and CSS.getBackgroundColors do not apply, so the probe resolves from the owning element.

async function chromeA11yAudit(params) {
  const tab = await getTabByParams(params);
  const pauseNote = await ensurePageUsable(tab.id, "a11y audit");
  await attachDebugger(tab.id);
  await enableCdpDomain(tab.id, "Accessibility");
  await enableCdpDomain(tab.id, "DOM").catch(() => undefined);
  await enableCdpDomain(tab.id, "CSS").catch(() => undefined);
  const depth = Math.min(Math.max(Number(params.depth) || 0, 0), AX_TREE_DEPTH_MAX);
  const res = await cdp(tab.id, "Accessibility.getFullAXTree", depth > 0 ? { depth } : {}).catch(() => null);
  const rawNodes = Array.isArray(res?.nodes) ? res.nodes.slice(0, AX_TREE_MAX_NODES) : [];
  const nodes = rawNodes.map((n) => normalizeAxNode(n, depth));
  const summary = buildAxTreeSummary(nodes, AX_SUMMARY_ROLES_MAX);
  const violations = [];
  const counts = { missingName: 0, missingAlt: 0, unlabeledInput: 0, emptyLink: 0, lowContrast: 0 };
  const byBackend = new Map();
  const prop = (n, name) => { const p = Array.isArray(n.properties) ? n.properties.find((x) => x.name === name) : null; return p ? p.value : null; };
  for (const n of nodes) {
    if (n.ignored) continue;
    const role = String(n.role || "");
    const name = String(n.name || "");
    const backendNodeId = n.backendDOMNodeId;
    if (backendNodeId) byBackend.set(backendNodeId, n);
    if ((role === "button" || role === "link" || role === "checkbox" || role === "radio") && !name) {
      counts.missingName++;
      violations.push({ role, name: "", issue: "missing-accessible-name", backendNodeId, reason: `${role} without an accessible name` });
    }
    if (role === "link" && !name) {
      counts.emptyLink++;
      violations.push({ role, name: "", issue: "empty-link", backendNodeId, reason: "link with no text or aria-label" });
    }
    if ((role === "image" || role === "img") && !name) {
      counts.missingAlt++;
      violations.push({ role, name: "", issue: "image-without-alt", backendNodeId, reason: "image has no accessible name (alt text)" });
    }
    if (role === "textbox" || role === "combobox") {
      const label = prop(n, "name") || name;
      if (!label) {
        counts.unlabeledInput++;
        violations.push({ role, name: "", issue: "unlabeled-input", backendNodeId, reason: "form control without an accessible label" });
      }
    }
  }
  // Bounded low-contrast check over name-bearing text/button/link nodes.
  const contrastLimit = Math.min(Math.max(Number(params.contrastLimit) || 30, 0), A11Y_AUDIT_MAX_CONTRAST);
  let contrastChecked = 0;
  for (const [backendNodeId, n] of byBackend) {
    if (contrastChecked >= contrastLimit) break;
    const role = String(n.role || "");
    if (!["staticText", "text", "link", "button"].includes(role) || !n.name) continue;
    contrastChecked++;
    try {
      const resolved = await cdp(tab.id, "DOM.resolveNode", { backendNodeId }).catch(() => null);
      const objectId = resolved && resolved.object ? resolved.object.objectId : null;
      if (!objectId) continue;
      const probed = await cdp(tab.id, "Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: `function(){ ${CSS_CONTRAST_PROBE_SRC}
          const host = this && this.nodeType === 3 ? this.parentElement : this;
          if (!host || !host.nodeType) return { unresolved: true };
          const cs = getComputedStyle(host);
          if (!cs) return { unresolved: true };
          const fontSize = parseFloat(cs.fontSize) || 16;
          const weight = Number(cs.fontWeight) || 400;
          const need = (fontSize >= 18 || (fontSize >= 14 && weight >= 600)) ? 3 : 4.5;
          const fg = piProbe.piSrgb(cs.color);
          if (!fg) return { unresolved: true };
          let bg = piProbe.piSrgb(cs.backgroundColor);
          let walker = host;
          let depth = 0;
          while (!piProbe.piOpaque(bg) && walker.parentElement && depth < 32) { walker = walker.parentElement; bg = piProbe.piSrgb(getComputedStyle(walker).backgroundColor); depth++; }
          if (!piProbe.piOpaque(bg)) bg = piProbe.piSrgb(getComputedStyle(document.documentElement).backgroundColor);
          if (!piProbe.piOpaque(bg)) bg = [255, 255, 255, 1];
          const verdict = piProbe.piVerdict(fg, bg, need);
          return { verdict: verdict.verdict, ratio: verdict.ratio, need: need, fg: cs.color };
        }`,
        returnByValue: true,
      }).catch(() => null);
      await cdp(tab.id, "Runtime.releaseObject", { objectId }).catch(() => undefined);
      const got = probed && probed.result ? probed.result.value : null;
      // An unresolved colour is skipped, never counted: a page that removes 2D contexts must not
      // produce contrast violations.
      if (got && got.verdict === "low") {
        counts.lowContrast++;
        violations.push({ role, name: String(n.name).slice(0, 80), issue: "low-contrast", backendNodeId, reason: `text contrast ${Number(got.ratio).toFixed(2)} < ${got.need} (${String(got.fg)})` });
      }

    } catch {}
  }
  const result = {
    summary,
    counts,
    violations: violations.slice(0, A11Y_AUDIT_MAX_VIOLATIONS),
    violationCount: violations.length,
    capped: violations.length >= A11Y_AUDIT_MAX_VIOLATIONS,
  };
  if (pauseNote) result.pausedAutoResumed = pauseNote;
  return result;
}


// ==========================================================================
// Parity batch (pi-trackers#138): extension control, raw CDP escape hatch,
// clipboard, WebAuthn virtual authenticator, Media players, OPFS, Schema.
// Every one rides the existing debugger/scripting permissions — no manifest
// change, so no new install warning.
// ==========================================================================

const EXTENSION_RELOAD_MANUAL_STEPS = [
  "Open chrome://extensions in the Chrome profile you normally use.",
  "Find the extension by name or id.",
  "Click its reload (circular arrow) button.",
];
const EXTENSION_RELOAD_PERM_HINT =
  "Reloading ANOTHER extension needs the 'management' permission, which this build does not request. Reload pi-chrome's own companion with chrome_extension action=reload (no permission needed), or click reload on chrome://extensions.";

const CLIPBOARD_MAX_CHARS = 100_000;
const OPFS_READ_MAX_BYTES = 1_048_576;
const OPFS_WRITE_MAX_CHARS = 1_048_576;
const OPFS_ENTRY_CAP = 500;
const MEDIA_EVENT_RING_MAX = 500;
const MEDIA_PLAYER_PROP_CAP = 200;
const WEBAUTHN_RECENT_CAP = 50;
const CDP_RAW_DEFAULT_TIMEOUT_MS = 5_000;
const CDP_RAW_MAX_TIMEOUT_MS = 120_000;
const CDP_RAW_RESULT_MAX_CHARS = 256 * 1024;
// Background mode never raises the Chrome window, so these two raw methods are refused.
const CDP_RAW_BACKGROUND_BLOCKED = new Set(["Page.bringToFront", "Target.activateTarget", "Browser.setWindowBounds"]);

const webauthnPerTab = new Map(); // tabId -> { enabled, authenticators: Map<id, opts>, recent: ring }
const mediaPerTab = new Map(); // tabId -> { enabled, players: Map<playerId, entry>, events: ring }

// Same call as cdpRaw(), but with a caller-supplied deadline (chrome_cdp timeoutMs, up to 120s).
function cdpWithTimeout(tabId, method, params, timeoutMs) {
  const debuggee = attachedTabs.get(tabId)?.debuggee || { tabId };
  const ms = Math.max(1_000, Math.min(CDP_RAW_MAX_TIMEOUT_MS, Number(timeoutMs) || CDP_RAW_DEFAULT_TIMEOUT_MS));
  return withTimeout(new Promise((resolve, reject) => {
    chrome.debugger.sendCommand(debuggee, method, params || {}, (result) => {
      if (chrome.runtime.lastError) reject(new Error(`${method}: ${chrome.runtime.lastError.message}`));
      else resolve(result);
    });
  }), ms, `CDP ${method}`, async () => {
    // A hung raw call must not wedge the session: drop the attach so the next call re-attaches.
    attachedTabs.delete(tabId);
    try { await chrome.debugger.detach(debuggee); } catch {}
  });
}

function extensionInfoSummary(info) {
  return {
    id: String(info?.id ?? ""),
    name: String(info?.name ?? ""),
    version: String(info?.version ?? ""),
    enabled: info?.enabled !== false,
    installType: String(info?.installType ?? "unknown"),
    type: String(info?.type ?? "extension"),
    isSelf: info?.id === chrome.runtime.id,
  };
}

// extension.op — chrome_extension: list installed extensions and reload one from disk.
// Self-reload needs no permission (chrome.runtime.reload). Reloading ANOTHER unpacked extension
// needs the "management" permission; without it the caller gets the manual steps, never a
// silent no-op. Loading a NEW unpacked directory is impossible from an extension: Chrome exposes
// developerPrivate only to chrome://extensions.
async function chromeExtensionOp(params) {
  const action = String(params.action || "list");
  const mgmt = chrome.management;
  if (action === "reload") {
    const wanted = typeof params.id === "string" && params.id.trim() ? params.id.trim() : chrome.runtime.id;
    if (wanted === chrome.runtime.id) {
      return {
        action: "reload",
        id: wanted,
        name: String(chrome.runtime.getManifest()?.name ?? "pi-chrome companion"),
        self: true,
        reloading: true,
        reloadAfterResult: true,
        note: "The companion extension re-reads its unpacked folder from disk and restarts its service worker. The next call re-attaches automatically.",
      };
    }
    if (!mgmt || typeof mgmt.setEnabled !== "function" || typeof mgmt.get !== "function") {
      return { action: "reload", id: wanted, reloading: false, unsupported: true, reason: EXTENSION_RELOAD_PERM_HINT, steps: EXTENSION_RELOAD_MANUAL_STEPS };
    }
    let info = null;
    try { info = await mgmt.get(wanted); }
    catch (error) { throw new Error(`No installed extension with id ${wanted}: ${String(error?.message || error)}`); }
    if (info && info.installType && info.installType !== "development") {
      throw new Error(`${String(info.name || wanted)} is not an unpacked (development) extension (installType=${String(info.installType)}); Chrome only reloads unpacked extensions from disk.`);
    }
    await mgmt.setEnabled(wanted, false);
    await mgmt.setEnabled(wanted, true);
    let after = null;
    try { after = await mgmt.get(wanted); } catch {}
    return { action: "reload", id: wanted, name: String(after?.name ?? info?.name ?? ""), self: false, reloading: true, enabled: after ? after.enabled !== false : true };
  }
  // action=list
  const selfSummary = extensionInfoSummary({ id: chrome.runtime.id, name: chrome.runtime.getManifest()?.name ?? "pi-chrome companion", version: chrome.runtime.getManifest()?.version ?? "", enabled: true, installType: "development", type: "extension" });
  if (!mgmt || typeof mgmt.getAll !== "function") {
    return { action: "list", extensions: [selfSummary], count: 1, managementApi: false, note: "chrome.management is unavailable, so only the companion extension itself is listed. " + EXTENSION_RELOAD_PERM_HINT };
  }
  const all = await mgmt.getAll().catch(() => []);
  const extensions = (Array.isArray(all) ? all : []).slice(0, 200).map(extensionInfoSummary);
  return { action: "list", extensions, count: extensions.length, managementApi: true };
}

// cdp.call — chrome_cdp: one raw CDP method on a tab. Binary payloads and results over 256 KiB
// are summarised instead of inlined, and background mode refuses the methods that raise the window.
function summarizeCdpResult(value) {
  let json;
  try { json = JSON.stringify(value === undefined ? null : value); } catch { json = undefined; }
  if (json === undefined) return { truncated: true, chars: 0, preview: "[unserializable result]" };
  const looksBinary = /^"[A-Za-z0-9+/=]{512,}"$/.test(json);
  if (!looksBinary && json.length <= CDP_RAW_RESULT_MAX_CHARS) {
    try { return { value: JSON.parse(json) }; } catch { return { value: null }; }
  }
  return {
    truncated: true,
    chars: json.length,
    preview: json.slice(0, 2048),
    note: "Result reduced: binary payloads and results over 256 KiB are summarised, never inlined.",
  };
}

async function chromeCdpCall(params) {
  const method = String(params.method || "").trim();
  if (!/^[A-Z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/.test(method)) {
    throw new Error(`chrome_cdp: method must look like "Domain.method" (e.g. Runtime.evaluate, Emulation.setDeviceMetricsOverride). Got: ${method || "(empty)"}`);
  }
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  if (!params.foreground && CDP_RAW_BACKGROUND_BLOCKED.has(method)) {
    throw new Error(`${method} raises the Chrome window, and background mode forbids it. Pass background=false (or run /chrome background off) if bringing Chrome forward is acceptable.`);
  }
  const methodParams = params.params && typeof params.params === "object" && !Array.isArray(params.params) ? params.params : {};
  const timeoutMs = Math.max(1_000, Math.min(CDP_RAW_MAX_TIMEOUT_MS, Number(params.timeoutMs) || CDP_RAW_DEFAULT_TIMEOUT_MS));
  const value = await cdpWithTimeout(tab.id, method, methodParams, timeoutMs);
  return { method, tabId: tab.id, ...summarizeCdpResult(value) };
}

// clipboard.op — chrome_clipboard: read/write the OS clipboard through the resolved tab.
// navigator.clipboard needs a permission grant for the origin; we grant it for the tab we drive
// and report the grant state so a refusal is explainable.
async function chromeClipboardOp(params) {
  const action = String(params.action || "read");
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  let origin = null;
  try { origin = new URL(tab.url || "").origin; } catch {}
  let granted = false;
  if (origin && origin !== "null") {
    try {
      await cdpWithTimeout(tab.id, "Browser.grantPermissions", { origin, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] }, 5_000);
      granted = true;
    } catch {}
  }
  if (action === "write") {
    const text = String(params.text ?? "");
    if (text.length > CLIPBOARD_MAX_CHARS) throw new Error(`chrome_clipboard write: text is ${text.length} chars; the cap is ${CLIPBOARD_MAX_CHARS}.`);
    const res = await cdpEval(tab.id, `(async () => { try { await navigator.clipboard.writeText(${JSON.stringify(text)}); return { ok: true, length: ${text.length} }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } })()`);
    const v = res?.result?.value || {};
    if (!v.ok) return { action, written: false, granted, error: String(v.error || "clipboard write refused") };
    return { action, written: true, length: text.length, granted };
  }
  const res = await cdpEval(tab.id, `(async () => { try { const t = await navigator.clipboard.readText(); return { ok: true, text: t }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } })()`);
  const v = res?.result?.value || {};
  if (!v.ok) return { action: "read", text: null, granted, error: String(v.error || "clipboard read refused") };
  const text = String(v.text ?? "");
  return { action: "read", text: text.slice(0, CLIPBOARD_MAX_CHARS), length: text.length, truncated: text.length > CLIPBOARD_MAX_CHARS, granted };
}

// webauthn.op — chrome_webauthn: drive WebAuthn with a virtual authenticator (passkey/2FA tests).
// The authenticator ids are per debugger session, so they are kept per tab and dropped on detach.
function recordWebauthnEvent(tabId, method, eventParams) {
  let st = webauthnPerTab.get(tabId);
  if (!st) { st = { enabled: true, authenticators: new Map(), recent: [] }; webauthnPerTab.set(tabId, st); }
  ringPush(st.recent, {
    direction: method.replace("WebAuthn.", ""),
    authenticatorId: String(eventParams?.authenticatorId ?? ""),
    credentialId: eventParams?.credential?.credentialId ?? null,
    isResidentCredential: eventParams?.credential?.isResidentCredential ?? null,
    timestamp: Date.now(),
  }, WEBAUTHN_RECENT_CAP);
}

async function chromeWebauthnOp(params) {
  const action = String(params.action || "listAuthenticators");
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  let st = webauthnPerTab.get(tab.id);
  if (!st) { st = { enabled: false, authenticators: new Map(), recent: [] }; webauthnPerTab.set(tab.id, st); }
  const ensureEnabled = async () => {
    if (st.enabled) return;
    await cdpWithTimeout(tab.id, "WebAuthn.enable", { enableUI: false }, 10_000);
    st.enabled = true;
  };
  const authenticatorId = typeof params.authenticatorId === "string" ? params.authenticatorId : (st.authenticators.keys().next().value || "");
  switch (action) {
    case "enable":
      await ensureEnabled();
      return { enabled: true, authenticators: [...st.authenticators.values()] };
    case "disable":
      if (st.enabled) await cdpWithTimeout(tab.id, "WebAuthn.disable", {}, 5_000).catch(() => undefined);
      st.enabled = false;
      st.authenticators.clear();
      return { enabled: false, authenticators: [] };
    case "addAuthenticator": {
      await ensureEnabled();
      const options = {
        protocol: params.protocol === "u2f" ? "u2f" : "ctap2",
        transport: ["usb", "nfc", "ble", "internal"].includes(String(params.transport)) ? String(params.transport) : "internal",
        hasResidentKey: params.hasResidentKey !== false,
        hasUserVerification: params.hasUserVerification !== false,
        isUserVerified: params.isUserVerified === true,
        automaticPresenceSimulation: params.automaticPresenceSimulation !== false,
      };
      const res = await cdpWithTimeout(tab.id, "WebAuthn.addVirtualAuthenticator", { options }, 10_000);
      const id = String(res?.authenticatorId ?? "");
      if (!id) throw new Error("WebAuthn.addVirtualAuthenticator returned no authenticatorId; the page target may not support virtual authenticators");
      st.authenticators.set(id, { authenticatorId: id, ...options, createdAt: Date.now() });
      return { authenticatorId: id, ...options, count: st.authenticators.size };
    }
    case "removeAuthenticator": {
      if (!authenticatorId) throw new Error("chrome_webauthn removeAuthenticator needs authenticatorId (or an existing authenticator)");
      await cdpWithTimeout(tab.id, "WebAuthn.removeVirtualAuthenticator", { authenticatorId }, 10_000);
      st.authenticators.delete(authenticatorId);
      return { removed: authenticatorId, count: st.authenticators.size };
    }
    case "listCredentials": {
      if (!authenticatorId) return { authenticatorId: null, credentials: [], count: 0, note: "No virtual authenticator yet — run chrome_webauthn action=addAuthenticator first." };
      const res = await cdpWithTimeout(tab.id, "WebAuthn.getCredentials", { authenticatorId }, 10_000);
      const credentials = Array.isArray(res?.credentials) ? res.credentials : [];
      return {
        authenticatorId,
        credentials: credentials.map((c) => ({
          credentialId: c?.credentialId ?? "",
          isResidentCredential: c?.isResidentCredential === true,
          rpId: c?.rpId ?? null,
          userName: c?.userName ?? null,
          userHandle: c?.userHandle ?? null,
          signCount: typeof c?.signCount === "number" ? c.signCount : null,
        })),
        count: credentials.length,
      };
    }
    case "clearCredentials": {
      if (!authenticatorId) return { authenticatorId: null, cleared: true };
      await cdpWithTimeout(tab.id, "WebAuthn.clearCredentials", { authenticatorId }, 10_000);
      return { authenticatorId, cleared: true };
    }
    case "setUserVerified": {
      if (!authenticatorId) throw new Error("chrome_webauthn setUserVerified needs an authenticator");
      const verified = params.userVerified === true;
      await cdpWithTimeout(tab.id, "WebAuthn.setUserVerified", { authenticatorId, isUserVerified: verified }, 10_000);
      return { authenticatorId, userVerified: verified };
    }
    case "setAutomaticPresence": {
      if (!authenticatorId) throw new Error("chrome_webauthn setAutomaticPresence needs an authenticator");
      const enabled = params.enabled !== false;
      await cdpWithTimeout(tab.id, "WebAuthn.setAutomaticPresenceSimulation", { authenticatorId, enabled }, 10_000);
      return { authenticatorId, automaticPresenceSimulation: enabled };
    }
    default: {
      // listAuthenticators / status
      if (!st.authenticators.size && !st.enabled) {
        return { enabled: false, authenticators: [], count: 0 };
      }
      const list = [...st.authenticators.values()];
      return { enabled: st.enabled, authenticators: list, count: list.length, recent: st.recent.slice(-10) };
    }
  }
}


// media.op — chrome_media: Media domain events (players, properties, playback events, errors).
function recordMediaEvent(tabId, method, params) {
  let st = mediaPerTab.get(tabId);
  if (!st) { st = { enabled: true, players: new Map(), events: [] }; mediaPerTab.set(tabId, st); }
  const kind = method.replace("Media.", "");
  const playerId = String(params?.playerId ?? "");
  if (playerId && (kind === "playerCreated" || kind === "playerPropertiesChanged" || kind === "playerEventsAdded" || kind === "playerErrorsRaised" || kind === "playerMessagesLogged")) {
    if (!st.players.has(playerId)) {
      st.players.set(playerId, { playerId, domNodeId: params?.player?.domNodeId ?? null, properties: [], events: [], errors: [], firstSeen: Date.now() });
    }
    const entry = st.players.get(playerId);
    if (Array.isArray(params?.properties)) ringPush(entry.properties, ...params.properties.slice(0, 50).map((p) => ({ name: String(p?.name ?? ""), value: String(p?.value ?? "") })), MEDIA_PLAYER_PROP_CAP);
    if (Array.isArray(params?.events)) ringPush(entry.events, ...params.events.slice(0, 50).map((e) => ({ name: String(e?.value ?? ""), timestamp: e?.timestamp ?? null })), MEDIA_PLAYER_PROP_CAP);
    if (params?.error) ringPush(entry.errors, { errorType: String(params.error.errorType ?? ""), code: params.error.code ?? null, message: String(params.error.message ?? "") }, 50);
  }
  ringPush(st.events, { direction: kind, playerId, timestamp: Date.now() }, MEDIA_EVENT_RING_MAX);
}

async function chromeMediaOp(params) {
  const action = String(params.action || "players");
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  let st = mediaPerTab.get(tab.id);
  if (action === "enable") {
    await cdpWithTimeout(tab.id, "Media.enable", {}, 10_000);
    if (!st) { st = { enabled: true, players: new Map(), events: [] }; mediaPerTab.set(tab.id, st); }
    st.enabled = true;
    return { enabled: true, players: st.players.size, note: "Media events are captured until action=disable or the debugger detaches. Play media (or reload the page) to populate players." };
  }
  if (action === "disable") {
    await cdpWithTimeout(tab.id, "Media.disable", {}, 5_000).catch(() => undefined);
    if (st) st.enabled = false;
    return { enabled: false, players: st ? st.players.size : 0 };
  }
  if (!st) return { enabled: false, players: [], events: [], note: "Media capture is off — run chrome_media action=enable first, then play/reload the page." };
  if (action === "events") return { enabled: st.enabled, events: st.events.slice(-100), count: st.events.length };
  const players = [...st.players.values()].map((p) => ({
    playerId: p.playerId,
    domNodeId: p.domNodeId,
    properties: p.properties.slice(-40),
    events: p.events.slice(-40),
    errors: p.errors.slice(-10),
  }));
  const wanted = typeof params.playerId === "string" && params.playerId ? players.filter((p) => p.playerId === params.playerId) : players;
  return { enabled: st.enabled, players: wanted.slice(0, 50), count: wanted.length, eventCount: st.events.length };
}

// opfs.op — chrome_opfs: the Origin Private File System of the resolved tab's origin.
// Runs in the page (same origin), so it lists/reads/writes exactly what the app sees there.
async function chromeOpfsOp(params) {
  const action = String(params.action || "list");
  const tab = await getTabByParams(params);
  const parts = Array.isArray(params.path) ? params.path.map(String) : String(params.path || "").split("/").map((s) => s.trim()).filter(Boolean);
  const maxBytes = Math.max(1, Math.min(OPFS_READ_MAX_BYTES, Number(params.maxBytes) || 65536));
  const text = typeof params.text === "string" ? params.text : "";
  if (action === "write" && text.length > OPFS_WRITE_MAX_CHARS) throw new Error(`chrome_opfs write: text is ${text.length} chars; the cap is ${OPFS_WRITE_MAX_CHARS}.`);
  const recursive = params.recursive === true;
  const expression = `(async () => {
    const action = ${JSON.stringify(action)};
    const parts = ${JSON.stringify(parts)};
    const maxBytes = ${maxBytes};
    const entryCap = ${OPFS_ENTRY_CAP};
    if (!navigator.storage || typeof navigator.storage.getDirectory !== "function") return { unsupported: true, reason: "navigator.storage.getDirectory is unavailable (secure context required)" };
    const root = await navigator.storage.getDirectory();
    const parent = parts.slice(0, -1);
    const leaf = parts[parts.length - 1] || "";
    const dirOf = async (segments, create) => {
      let dir = root;
      for (const seg of segments) dir = await dir.getDirectoryHandle(seg, { create });
      return dir;
    };
    try {
      if (action === "list") {
        const dir = await dirOf(parts, false);
        const entries = [];
        for await (const [name, handle] of dir.entries()) {
          if (entries.length >= entryCap) break;
          const item = { name, kind: handle.kind };
          if (handle.kind === "file") { try { const f = await handle.getFile(); item.size = f.size; item.lastModified = f.lastModified; item.type = f.type; } catch {} }
          entries.push(item);
        }
        return { unsupported: false, path: parts.join("/") || "/", entries, count: entries.length, capped: entries.length >= entryCap };
      }
      if (action === "metadata") {
        if (!leaf) return { unsupported: false, error: "metadata needs a file path" };
        const dir = await dirOf(parent, false);
        const handle = await dir.getFileHandle(leaf);
        const f = await handle.getFile();
        return { unsupported: false, path: parts.join("/"), size: f.size, lastModified: f.lastModified, type: f.type };
      }
      if (action === "read") {
        if (!leaf) return { unsupported: false, error: "read needs a file path" };
        const dir = await dirOf(parent, false);
        const handle = await dir.getFileHandle(leaf);
        const f = await handle.getFile();
        const slice = f.slice(0, maxBytes);
        const body = await slice.text();
        return { unsupported: false, path: parts.join("/"), text: body, size: f.size, bytesRead: body.length, truncated: f.size > body.length };
      }
      if (action === "write") {
        if (!leaf) return { unsupported: false, error: "write needs a file path" };
        const dir = await dirOf(parent, true);
        const handle = await dir.getFileHandle(leaf, { create: true });
        const writable = await handle.createWritable();
        await writable.write(${JSON.stringify(text)});
        await writable.close();
        return { unsupported: false, path: parts.join("/"), written: ${text.length} };
      }
      if (action === "delete") {
        if (!leaf) return { unsupported: false, error: "delete needs a file or directory path" };
        const dir = await dirOf(parent, false);
        await dir.removeEntry(leaf, { recursive: ${recursive === true ? "true" : "false"} });
        return { unsupported: false, path: parts.join("/"), deleted: true, recursive: ${recursive === true ? "true" : "false"} };
      }
      return { unsupported: false, error: "unknown action " + action };
    } catch (e) {
      const name = String((e && e.name) || "");
      return { unsupported: false, error: String((e && e.message) || e), notFound: name === "NotFoundError" };
    }
  })()`;
  const res = await cdpEval(tab.id, expression, { awaitPromise: true });
  const value = res?.result?.value;
  if (!value) return { unsupported: false, error: cdpExceptionText(res?.exceptionDetails) || "chrome_opfs got no value from the page" };
  return { ...value, origin: originOfUrl(tab.url || "") };
}

// schema.op — chrome_schema: what this Chrome build's CDP actually supports (Schema.getDomains).
async function chromeSchemaOp(params) {
  const action = String(params.action || "domains");
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  const res = await cdpWithTimeout(tab.id, "Schema.getDomains", {}, 10_000);
  const domains = Array.isArray(res?.domains) ? res.domains : [];
  if (action === "describe") {
    const want = String(params.domain || "").trim().toLowerCase();
    if (!want) throw new Error("chrome_schema describe needs a domain name (e.g. Network)");
    const found = domains.find((d) => String(d?.name || "").toLowerCase() === want);
    if (!found) throw new Error(`This Chrome build does not expose the CDP domain "${params.domain}". Run chrome_schema action=domains for the supported list.`);
    return { domain: String(found.name ?? ""), version: String(found.version ?? ""), supported: true };
  }
  const names = domains.map((d) => ({ name: String(d?.name ?? ""), version: String(d?.version ?? "") })).sort((a, b) => a.name.localeCompare(b.name));
  return { domains: names, count: names.length };
}


async function dispatch(action, params) {
  switch (action) {
    case "tab.version":
      return {
        extensionId: chrome.runtime.id,
        extensionVersion: chrome.runtime.getManifest().version,
        bridgeUrl: BRIDGE_URL,
        userAgent: navigator.userAgent,
      };
    case "tab.save": {
      // Bind a name to a tab for this session (named handle). Re-binding the same name in the
      // same session overwrites the handle; a different session may not take the name over.
      if (!params.name) throw new Error("chrome_tab save requires a name");
      await hydrateTabRegistry();
      const sessionKey = sessionKeyOf(params);
      const existing = tabRegistry.get(params.name);
      if (existing && existing.ownerSessionKey !== sessionKey) {
        throw new Error(`handle ${params.name} already owned by another session`);
      }
      const tab = await getTabByParams(params);
      const entry = {
        name: params.name,
        tabId: tab.id,
        windowId: tab.windowId,
        url: tab.url || "",
        title: tab.title || "",
        ownerSessionKey: sessionKey,
        savedAt: Date.now(),
      };
      tabRegistry.set(params.name, entry);
      await persistTabRegistry();
      return { ok: true, handle: { ...entry } };
    }
    case "tab.list": {
      // QoL discoverability: return BOTH the user's open tabs and the named-handle registry.
      // tabs[] enumerates every open tab (including pi-chrome automation tabs) with group info
      // so an agent asked to "see my tab" can target a real page; handles[] keeps the existing
      // per-session named registry (owner filtering unchanged). When a sessionKey is given, only
      // that session's handles are returned; with none, all handles across sessions are listed.
      await hydrateTabRegistry();
      const owner = params && typeof params.sessionKey === "string" && params.sessionKey ? params.sessionKey : null;
      const handles = [];
      for (const entry of tabRegistry.values()) {
        if (owner === null || entry.ownerSessionKey === owner) handles.push({ ...entry });
      }
      // Dedupe group lookups per groupId: many tabs share a handful of groups, and each
      // groupRecord call is a chrome.tabGroups.get round-trip.
      const groupCache = new Map();
      const openTabs = await chrome.tabs.query({}).catch(() => []);
      const tabs = [];
      for (const candidate of openTabs || []) {
        if (!candidate || typeof candidate.id !== "number") continue;
        const groupId = typeof candidate.groupId === "number" ? candidate.groupId : -1;
        let group = null;
        if (groupId >= 0) {
          if (!groupCache.has(groupId)) groupCache.set(groupId, await groupRecord(groupId).catch(() => null));
          group = groupCache.get(groupId) ?? null;
        }
        tabs.push({
          id: candidate.id,
          windowId: candidate.windowId,
          active: Boolean(candidate.active),
          title: candidate.title || "",
          url: candidate.url || "",
          groupId,
          group,
        });
      }
      return { tabs, handles };
    }
    case "tab.active": {
      // Resolve the user's currently FOCUSED active tab (the tab the human is actually looking
      // at), never pi-chrome's automation tab. Read-only: never creates an automation target.
      if (!chrome.windows || typeof chrome.windows.getLastFocused !== "function") {
        throw new Error("chrome.windows.getLastFocused is unavailable; cannot resolve the active tab");
      }
      const focused = await chrome.windows.getLastFocused();
      if (!focused || typeof focused.id !== "number") {
        throw new Error("No focused Chrome window found");
      }
      const activeTabs = await chrome.tabs.query({ windowId: focused.id, active: true });
      const tab = Array.isArray(activeTabs) ? activeTabs[0] : undefined;
      if (!tab || typeof tab.id !== "number") {
        throw new Error(`No active tab found in the focused window (windowId=${focused.id})`);
      }
      return { ...(await formatTab(tab)), windowId: focused.id };
    }
    case "tab.new": {
      // Every Pi-opened tab must join a tab group. There is intentionally no opt-out: an ungrouped
      // Pi-created tab is easy to lose among user tabs. If grouping fails after creation, close the
      // tab best-effort before surfacing the error so tab.new never leaves an ungrouped Pi tab.
      const groupTitle = params.groupTitle || "Pi";
      const existingGroup = await findGroupRecordByTitle(groupTitle);
      // A background create leaves the user on their own tab: activating a new tab raises the
      // automation window on Windows (pi-trackers#117).
      const createParams = { url: params.url || "about:blank", active: params.foreground === true };
      if (existingGroup && typeof existingGroup.windowId === "number") createParams.windowId = existingGroup.windowId;
      const tab = await chrome.tabs.create(createParams);
      try {
        return await groupTab(tab, groupTitle, params.groupColor);
      } catch (error) {
        if (typeof tab.id === "number") await chrome.tabs.remove(tab.id).catch(() => {});
        throw error;
      }
    }
    case "tab.activate": {
      // Management actions never auto-create an automation target (createOwnedTarget:false): with
      // no explicit target they act on an owned target if one exists, else error — they must never
      // fall back to (or spawn a tab just to touch) the user's active tab. allowProtected: tab
      // management needs only chrome.tabs, so a chrome:// tab stays closable/movable.
      const tab = await getTabByParams(params, { createOwnedTarget: false, allowProtected: true });
      // activate = make this tab the active one inside its window. Taking the OS foreground needs
      // an explicit focusWindow (pi-trackers#117).
      if (params.focusWindow) await focusWindow(tab);
      return formatTab(await activateTab(tab));
    }
    case "tab.group": {
      const tab = await getTabByParams(params, { createOwnedTarget: false, allowProtected: true });
      return groupTab(tab, params.groupTitle || "Pi", params.groupColor);
    }
    case "tab.ungroup": {
      const tab = await getTabByParams(params, { createOwnedTarget: false, allowProtected: true });
      if (typeof tab.groupId === "number" && tab.groupId >= 0) await chrome.tabs.ungroup(tab.id);
      return formatTab(await chrome.tabs.get(tab.id));
    }
    case "tab.close": {
      const tab = await getTabByParams(params, { createOwnedTarget: false, allowProtected: true });
      await chrome.tabs.remove(tab.id);
      return { closed: tab.id };
    }
    case "page.snapshot":
      return snapshotInTab(params);
    case "page.inspect":
      return inspectInTab(params);
    case "page.evaluate":
      return evaluateInTab(params);
    case "page.click":
      return withOptionalSnapshot(params, chromeInputClick);
    case "page.hover":
      return chromeInputHover(params);
    case "page.drag":
      return chromeInputDrag(params);
    case "page.upload":
      return chromeInputUpload(params);
    case "page.type":
      return withOptionalSnapshot(params, chromeInputType);
    case "page.fill":
      return withOptionalSnapshot(params, chromeInputFill);
    case "page.fillForm":
      return chromeFillForm(params);
    case "page.dialog":
      return handleDialogCommand(params);
    case "page.emulate":
      return chromeEmulate(params);
    case "css.computedStyle":
      return chromeComputedStyle(params);
    case "css.boxModel":
      return chromeBoxModel(params);
    case "dom.point":
      return chromeDomAtPoint(params);
    case "page.outerHTML":
      return chromeNodeHtml(params);
    case "page.properties":
      return chromeGetProperties(params);
    case "page.watch":
      return chromeWatchExpression(params);
    case "page.eventListeners":
      return chromeEventListeners(params);
    case "page.drop":
      return chromeDrop(params);
    case "page.scrollTo":
      return chromeScrollTo(params);
    case "page.collectGarbage":
      return chromeCollectGarbage(params);
    case "page.memoryCounters":
      return chromeMemoryCounters(params);
    case "browser.info":
      return chromeBrowserInfo(params);
    case "target.list":
      return chromeTargets(params);
    // ---- parity batch (pi-trackers#138): extension control, raw CDP, clipboard, WebAuthn, Media, OPFS, Schema ----
    case "extension.op":
      return chromeExtensionOp(params);
    case "cdp.call":
      return chromeCdpCall(params);
    case "clipboard.op":
      return chromeClipboardOp(params);
    case "webauthn.op":
      return chromeWebauthnOp(params);
    case "media.op":
      return chromeMediaOp(params);
    case "opfs.op":
      return chromeOpfsOp(params);
    case "schema.op":
      return chromeSchemaOp(params);
    // ---- P1A: Debugger family (M5) + console/exceptions + network deep-dive (M6) ----
    case "debug.breakpoint":
      return chromeBreakpoint(params);
    case "debug.pause":
      return chromePause(params);
    case "debug.resume":
      return chromeResume(params);
    case "debug.step":
      return chromeStep(params);
    case "debug.callStack":
      return chromeGetCallStack(params);
    case "debug.evalFrame":
      return chromeEvaluateInFrame(params);
    case "debug.scriptSource":
      return chromeGetScriptSource(params);
    case "debug.pauseOnExceptions":
      return chromeSetPauseOnExceptions(params);
    case "debug.exceptions":
      return chromeListJsExceptions(params);
    case "console.capture":
      return chromeConsoleCapture(params);
    case "log.list":
      return chromeBrowserLog(params);
    case "network.cause":
      return chromeNetworkCause(params);
    case "network.headers":
      return chromeNetworkHeaders(params);
    case "network.intercept.on":
    case "network.intercept.off":
    case "network.intercept.list":
    case "network.intercept.resolve":
      // The wire kind IS the action (TOOL_CONTRACTS §4 row 41) — inject it so the handler does
      // not fall back to "on" when the caller only sent resolveAction.
      return chromeNetworkIntercept({ ...params, action: action.replace("network.intercept.", "") });
    case "network.websockets":
      return chromeWebsocketMessages(params);
    // ---- P1B: CSS/A11y + input/events + storage/system/visual/perf ----
    case "css.matchedRules":
      return chromeMatchedCssRules(params);
    case "css.pseudoState":
      return chromeForcePseudoState(params);
    case "css.mediaQueries":
      return chromeMediaQueries(params);
    case "css.backgroundColors":
      return chromeBackgroundColors(params);
    case "css.platformFonts":
      return chromePlatformFonts(params);
    case "a11y.tree":
      return chromeA11yTree(params);
    case "a11y.node":
      return chromeA11yNode(params);
    case "page.mutationWait":
      return chromeMutationWait(params);
    case "debug.xhrBreak":
      return chromeCaptureFetchStack(params);
    case "input.setIgnore":
      return chromeInputLock(params);
    case "page.gesture":
      return chromeTouchGesture(params);
    case "storage.usage":
      return chromeStorageUsage(params);
    case "cache.op":
      return chromeCacheStorage(params);
    case "storage.clearSiteData":
      return chromeClearSiteData(params);
    case "serviceworker.list":
    case "serviceworker.action":
      return chromeServiceWorker({ ...params, action: action === "serviceworker.action" ? String(params.action || "list") : "list" });
    case "system.info":
      return chromeSystemInfo(params);
    case "target.evaluate":
      return chromeTargetEvaluate(params);
    case "browser.setPermission":
      return chromeSetPermission(params);
    case "page.layoutMetrics":
      return chromeLayoutMetrics(params);
    case "page.animations":
      return chromeAnimations(params);
    case "page.pdf":
      return chromePdf(params);
    case "profiler.cpuStart":
      return chromeCpuProfile({ ...params, action: "start" });
    case "profiler.cpuStop":
      return chromeCpuProfile({ ...params, action: "stop" });
    case "coverage.get":
      return chromeCoverage(params);
    // ---- P2: audits / trace / heap / replay / storage / breakpoints / ime / virtual / visual ----
    case "dom.snapshot":
      return chromeDomSnapshot(params);
    case "css.audit":
      return chromeCssAudit(params);
    case "a11y.audit":
      return chromeA11yAudit(params);
    case "tracing.start":
      return chromeTrace({ ...params, action: "start" });
    case "tracing.stop":
      return chromeTrace({ ...params, action: "stop" });
    case "tracing.getCategories":
      return chromeTrace({ ...params, action: "getCategories" });
    case "heap.snapshot":
      return chromeHeapSnapshot(params);
    case "heap.samplingStart":
      return chromeAllocationProfile({ ...params, action: "samplingStart" });
    case "heap.samplingStop":
      return chromeAllocationProfile({ ...params, action: "samplingStop" });
    case "heap.samplingProfile":
      return chromeAllocationProfile({ ...params, action: "samplingProfile" });
    case "session.record":
      return chromeRecordSession({ ...params, action: "record" });
    case "session.export":
      return chromeRecordSession({ ...params, action: "export" });
    case "background.service":
      return chromeBackgroundService(params);
    case "storage.watch":
      return chromeWatchStorage(params);
    case "debug.eventBreak":
      return chromeEventBreakpoint(params);
    case "debug.domBreak":
      return chromeDomBreakpoint(params);
    case "page.ime":
      return chromeImeCompose(params);
    case "page.virtualTime":
      return chromeVirtualTime(params);
    case "page.deviceMatrix":
      return chromeDeviceMatrix(params);
    case "page.mhtml":
      return chromeSnapshotMhtml(params);
    case "network.certificate":
      return chromeNetworkTls(params);
    case "page.perfMetrics":
      return chromePerfMetrics(params);
    case "storage.op":
      return chromeStorage(params);
    case "downloads.list":
      return listDownloads(params);
    case "downloads.wait":
      return waitForDownload(params);
    case "downloads.clear":
      return clearDownloads(params);
    case "page.key":
      return withOptionalSnapshot(params, chromeInputKey);
    case "page.scroll":
      return chromeInputScroll(params);
    case "page.tap":
      return chromeInputTap(params);
    case "input.status":
      return inputStatus();
    case "input.debug":
      return inputDebug(params);
    case "page.console.list":
      return executeInTab(params, listConsoleMessages, [params.clear === true]);
    case "network.mode": {
      // Opt-in persistent CDP Network capture on the session automation tab (feat-cdp-network).
      // Off by default so the idle-detach model stays intact; on, the attach is held open and the
      // Network domain captures document/static/fetch/XHR traffic that in-page hooks cannot see.
      const enabled = params.enabled !== false;
      // Disabling must not spawn an automation window just to turn the mode off.
      const tab = enabled
        ? await getTabByParams(params)
        : await getTabByParams(params, { createOwnedTarget: false }).catch(() => null);
      if (tab) {
        if (enabled) {
          await ensureNetworkCapture(tab.id);
        } else {
          await disableNetworkCapture(tab.id);
        }
        if (params.clear === true) cdpNetworkEntries.set(tab.id, new Map());
      }
      const stored = tab ? cdpNetworkEntries.get(tab.id) : undefined;
      return {
        enabled: tab ? networkModeTabs.has(tab.id) : false,
        tabId: tab ? tab.id : null,
        capturedCdpEntries: stored ? stored.size : 0,
        blockedUrls: tab ? (blockedUrlsPerTab.get(tab.id) || []) : [],
      };
    }
    case "network.block": {
      // Block matching requests via Network.setBlockedURLs (wildcards supported). Requires the
      // network capture attach, which is created on demand if the mode is not already on.
      const tab = await getTabByParams(params);
      await ensureNetworkCapture(tab.id);
      const patterns = Array.isArray(params.urlPatterns) ? params.urlPatterns.map((p) => String(p)) : [];
      blockedUrlsPerTab.set(tab.id, patterns);
      try {
        await cdp(tab.id, "Network.setBlockedURLs", { urls: patterns });
      } catch (error) {
        // A stale session can auto-re-attach without the Network domain re-enabled; re-enable once.
        await enableNetworkDomain(tab.id);
        await cdp(tab.id, "Network.setBlockedURLs", { urls: patterns });
      }
      return { tabId: tab.id, urlPatterns: patterns, blocked: patterns.length > 0 };
    }
    case "network.list": {
      const tab = await getTabByParams(params);
      const stored = cdpNetworkEntries.get(tab.id);
      const cdpList = stored ? Array.from(stored.values()) : [];
      const cleared = params.clear === true ? cdpList.length : 0;
      if (params.clear === true) cdpNetworkEntries.set(tab.id, new Map());
      // Return metadata-only entries (bodies are fetched on demand by export); cap the payload.
      const recent = cdpList.length > NETWORK_LIST_MAX_RETURNED ? cdpList.slice(cdpList.length - NETWORK_LIST_MAX_RETURNED) : cdpList;
      return { entries: recent, count: recent.length, totalCdpEntries: cdpList.length, cleared, mode: networkModeTabs.has(tab.id) };
    }
    case "network.get": {
      const tab = await getTabByParams(params);
      const stored = cdpNetworkEntries.get(tab.id);
      const entry = stored && stored.get(String(params.requestId));
      if (!entry) throw new Error(`No CDP network entry with requestId ${params.requestId}`);
      if (entry.status && isHarBodyEligible(entry.mimeType) && entry.bodyError === undefined && params.includeBodies !== false) {
        const body = await fetchCdpResponseBody(tab.id, entry.requestId);
        if (body && typeof body.text === "string") entry._fetchedBody = capHarBody(body.text);
        else if (body && body.error) entry.bodyError = body.error;
      }
      return { ...entry };
    }
    case "network.initiatorChain": {
      // chrome_network_initiator_chain: rebuild the DevTools-style Request-initiator tree for one
      // captured request (ancestor chain + optional reverse dependents) from the CDP capture
      // store, which keeps the full initiator record captured at requestWillBeSent (M0).
      const tab = await getTabByParams(params);
      const stored = cdpNetworkEntries.get(tab.id);
      if (!stored || stored.size === 0) {
        throw new Error(
          "No CDP network entries captured for this tab — enable chrome_network_capture and reload the page before asking for an initiator chain",
        );
      }
      return buildInitiatorChain(stored, params);
    }
    case "network.summary": {
      // chrome_network_summary: aggregate the captured CDP store (pure builder, vm-testable).
      const tab = await getTabByParams(params);
      const stored = cdpNetworkEntries.get(tab.id);
      if (!stored || stored.size === 0) {
        throw new Error(
          "No CDP network entries captured for this tab — enable chrome_network_capture and reload the page before asking for a summary",
        );
      }
      return buildNetworkSummary(stored);
    }
    case "network.cache":
      return chromeNetworkCache(params);
    case "network.throttle":
      return chromeNetworkThrottle(params);
    case "network.export": {
      const tab = await getTabByParams(params);
      return exportNetworkHar(tab, params);
    }
    case "page.network.list": {
      const result = await executeInTab(params, listNetworkRequests, [params.includePreservedRequests === true, params.clear === true]);
      // Enrich with CDP Network-domain entries captured while network capture mode is on — the
      // in-page fetch/XHR capture cannot see document/static requests (feat-cdp-network).
      const tab = await getTabByParams(params);
      const stored = cdpNetworkEntries.get(tab.id);
      const cdpList = stored ? Array.from(stored.values()) : [];
      const recent = cdpList.length > NETWORK_LIST_MAX_RETURNED ? cdpList.slice(cdpList.length - NETWORK_LIST_MAX_RETURNED) : cdpList;
      return { ...result, cdpEntries: recent, cdpCount: cdpList.length, networkCaptureMode: networkModeTabs.has(tab.id) };
    }
    case "page.network.get": {
      try {
        return await executeInTab(params, getNetworkRequest, [params.requestId]);
      } catch (error) {
        // Fall back to CDP-captured entries when the id is not an in-page fetch/XHR request
        // (e.g. a document/static request captured by the Network domain).
        const tab = await getTabByParams(params);
        const stored = cdpNetworkEntries.get(tab.id);
        const entry = stored && stored.get(String(params.requestId));
        if (!entry) throw error;
        if (entry.status && isHarBodyEligible(entry.mimeType) && entry.bodyError === undefined && params.includeBodies !== false) {
          const body = await fetchCdpResponseBody(tab.id, entry.requestId);
          if (body && typeof body.text === "string") entry._fetchedBody = capHarBody(body.text);
          else if (body && body.error) entry.bodyError = body.error;
        }
        return { ...entry, source: "cdp" };
      }
    }
    case "page.waitFor": {
      // Poll from the service worker via CDP (bypasses CSP). The old approach ran the polling
      // loop in-page with new Function() for expression checks, which fails under strict CSP.
      const tab = await getTabByParams(params);
      if (params.foreground) await bringToFront(tab, params.focusWindow);
      if ((params.kind === "selector" || params.kind === "expression") && !params.value) {
        throw new Error(`chrome_wait_for: value is required for kind=${params.kind}`);
      }
      const timeoutMs = params.timeoutMs || 10000;
      const intervalMs = params.intervalMs || 250;
      const started = Date.now();
      // networkIdle needs the fetch/XHR instrumentation installed so entries are tagged pending.
      if (params.kind === "networkIdle") {
        try { await ensureNetworkInstrumentation(tab.id); } catch {}
      }
      const baselineUrl = tab.url || "";
      const idleMs = Math.max(Number(params.value) || 500, 100);
      let idleSince = null;
      while (Date.now() - started < timeoutMs) {
        let ok = false;
        try {
          let expr;
          if (params.kind === "selector") expr = `!!document.querySelector(${JSON.stringify(params.value)})`;
          else if (params.kind === "navigation") {
            // Wait until location.href differs from the command-start URL, or includes a given
            // substring when value is provided (click -> wait -> assert in one round trip).
            expr = params.value
              ? `location.href.includes(${JSON.stringify(params.value)})`
              : `location.href !== ${JSON.stringify(baselineUrl)}`;
          } else if (params.kind === "networkIdle") {
            expr = `(() => { const s = window.__PI_CHROME_STATE__; return !s || !Array.isArray(s.network) ? true : !s.network.some(e => e.status === "pending"); })()`;
          } else {
            expr = params.value;
          }
          // Reuse the resolved tab instead of re-resolving (chrome.tabs.get) every 250ms.
          ok = Boolean(await evaluateInResolvedTab(tab, { ...params, expression: expr, foreground: false }));
        } catch {
          ok = false;
        }
        if (ok) {
          if (params.kind === "networkIdle") {
            // Must stay request-free for the requested duration, not just one poll.
            if (idleSince === null) idleSince = Date.now();
            if (Date.now() - idleSince >= idleMs) {
              return { elapsedMs: Date.now() - started, kind: "networkIdle", idleMs };
            }
          } else {
            return { elapsedMs: Date.now() - started };
          }
        } else {
          idleSince = null;
        }
        await sleep(intervalMs);
      }
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${params.kind}: ${params.value}`);
    }
    case "page.probe":
      // Lightweight capability probe for /chrome-doctor. Runs in MAIN world.
      return executeInTab(params, probePage, []);
    case "page.navigate": {
      const tab = await getTabByParams(params);
      if (params.foreground) await bringToFront(tab, params.focusWindow);
      if (params.initScript) {
        // Register a one-shot document_start content script. We register, navigate, wait, then unregister.
        await registerInitScript(tab.id, params.initScript);
      }
      const wait = params.waitUntilLoad !== false ? waitForTabComplete(tab.id, params.timeoutMs || 15000) : Promise.resolve(undefined);
      const updated = await chrome.tabs.update(tab.id, { url: params.url });
      try {
        await wait;
      } finally {
        if (params.initScript) await unregisterInitScript(tab.id).catch(() => undefined);
      }
      return await formatTab(await chrome.tabs.get(updated.id));
    }
    case "page.screenshot":
      return takeScreenshot(params);
    case "automation.status": {
      // Report this session's owned automation target (ids only). Used for diagnostics/tests.
      await hydrateAutomationTargets();
      const t = automationTargets.get(sessionKeyOf(params));
      return { windowId: t?.windowId ?? null, tabId: t?.tabId ?? null };
    }
    case "automation.cleanup":
      // Close only THIS session's pi-chrome-owned window/tab AND drop that session's named
      // handles. Never touches user tabs/windows or another Pi session's target/handles.
      {
        const sessionKey = sessionKeyOf(params);
        const removedHandles = [];
        await hydrateTabRegistry();
        for (const [name, entry] of tabRegistry) {
          if (entry.ownerSessionKey === sessionKey) {
            tabRegistry.delete(name);
            removedHandles.push(name);
          }
        }
        if (removedHandles.length) await persistTabRegistry();
        return { ...(await cleanupAutomationTarget(sessionKey)), removedHandles };
      }
    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

async function formatTab(tab) {
  return {
    id: tab.id,
    windowId: tab.windowId,
    active: tab.active,
    highlighted: tab.highlighted,
    title: tab.title || "",
    url: tab.url || "",
    status: tab.status,
    pinned: tab.pinned,
    incognito: tab.incognito,
    groupId: typeof tab.groupId === "number" ? tab.groupId : -1,
    group: await groupRecord(tab.groupId),
  };
}

// Resolve which Chrome tab an action targets.
//
// Explicit targeting (targetId / urlIncludes / titleIncludes) is unchanged: callers can still act
// on any existing tab, including a user tab, when they ask for it by name. Only the implicit
// "no target given" case changed — it used to grab the user's *active* tab (and page.navigate
// would then overwrite it); it now resolves to this Pi session's dedicated automation target.
//
// `createOwnedTarget` controls the implicit case:
//   - true  (default): create the automation target on first use. Used by every page/content
//     action — page.navigate, click/type/fill/key/hover/drag/scroll/tap/upload, snapshot,
//     inspect, evaluate, screenshot, waitFor, console/network list, probe. These need a live
//     surface to drive, so auto-creating is correct and they no longer touch the user's tab.
//   - false: do NOT create. Used by tab.activate/close/group/ungroup (tab *management*): with no
//     explicit target they operate on an already-owned automation target if one exists, else
//     throw asking for an explicit target — so e.g. `chrome_tab close` can never silently close
//     the user's active tab the way it used to, and never spawns a throwaway tab just to close it.
// Chrome refuses extension automation on these schemes (chrome.tabs works on them, page.* does not).
function isProtectedAutomationUrl(url) {
  return /^(chrome|chrome-extension|devtools|edge):\/\//i.test(String(url || ""));
}

async function getTabByParams(params, { createOwnedTarget = true, resolution = null, allowProtected = false } = {}) {
  // Refuse a protected DESTINATION before any tab is created, so chrome_navigate never strands a
  // tab on chrome://extensions that no later page.* call can read (pi-trackers#138).
  if (!allowProtected && typeof params.url === "string" && isProtectedAutomationUrl(params.url)) {
    throw new Error(
      `Chrome blocks extension automation on protected URL: ${params.url} — Chrome does not allow extensions to automate chrome://, chrome-extension:// or devtools:// pages, so no tab was opened.`,
    );
  }
  // tab-enumeration: avoid the full chrome.tabs.query({}) when an explicit targetId is given —
  // chrome.tabs.get(id) is a single lookup, and waitFor polls evaluateInTab every 250ms. The
  // full enumeration is only needed for urlIncludes/titleIncludes matching and stale-id listings.
  let tab;
  if (params.targetId !== undefined) {
    const id = Number(params.targetId);
    tab = await chrome.tabs.get(id).catch(() => null);
    if (!tab?.id) {
      // Chrome tab ids are not stable across reloads/navigations; a long session can hold a
      // stale id. Surface the current tabs so the caller can re-target instead of guessing.
      throw new Error(
        `No Chrome tab with id ${id} (it was likely closed or replaced). ` +
        `Re-target with chrome_tab list, or pass urlIncludes/titleIncludes instead of targetId.\n` +
        `Current tabs:\n${(await listTabCandidates().catch(() => "")) || "  (none)"}`,
      );
    }
  } else if (params.urlIncludes) {
    // Multiple matches must NOT resolve silently to the first tab (audit: Array.find could drive
    // the wrong tab). Error with the candidate list so the caller re-targets explicitly.
    const tabs = await chrome.tabs.query({});
    const matching = tabs.filter((candidate) => (candidate.url || "").includes(params.urlIncludes));
    if (matching.length > 1) {
      throw ambiguityError(matching.length, `urlIncludes "${params.urlIncludes}"`, matching);
    }
    tab = matching[0];
  } else if (params.titleIncludes) {
    const tabs = await chrome.tabs.query({});
    const matching = tabs.filter((candidate) => (candidate.title || "").includes(params.titleIncludes));
    if (matching.length > 1) {
      throw ambiguityError(matching.length, `titleIncludes "${params.titleIncludes}"`, matching);
    }
    tab = matching[0];
  } else {
    // No explicit target: use this session's dedicated automation target instead of hijacking the
    // user's active tab. This keeps human browsing and Pi automation separated — navigating here
    // never replaces whatever the user currently has open. Callers that *want* a specific
    // existing tab pass targetId/urlIncludes/titleIncludes above.
    const sessionKey = sessionKeyOf(params);
    tab = createOwnedTarget
      ? await getOrCreateAutomationTarget(sessionKey, params.sessionGroupTitle)
      : await resolveOwnedAutomationTarget(sessionKey);
    if (!tab) {
      throw new Error(
        "No target tab specified and this Pi session has no automation tab yet. " +
        "Pass targetId/urlIncludes/titleIncludes, or run chrome_navigate first.",
      );
    }
    // QoL blank-tab hint: record that this target came from the implicit automation-target path
    // (not an explicit targetId), so snapshot/inspect can flag a blank owned tab for the caller.
    if (resolution) resolution.viaAutomationTarget = true;
  }
  if (!tab?.id) throw new Error("No matching Chrome tab found");
  const url = tab.url || "";
  // Tab management (`allowProtected`) only needs chrome.tabs, which works on protected tabs —
  // chrome_tab close must be able to close a chrome:// tab the agent or user opened.
  if (!allowProtected && isProtectedAutomationUrl(url)) {
    throw new Error(`Chrome blocks extension automation on protected URL: tab=${tab.id} url=${url}`);
  }
  // Tabs Pi interacts with (page.* actions) join this session's group so the user can see exactly
  // which tabs Pi is driving. We only adopt *ungrouped* tabs — never hijack a tab the user (or
  // another Pi session) already grouped, since groupTab would otherwise rename that group.
  if (params.joinSessionGroup && params.sessionGroupTitle) {
    await joinSessionGroup(tab, params.sessionGroupTitle);
  }
  return tab;
}

// Enumerate current tabs once for error listings (stale-id diagnostics).
async function listTabCandidates() {
  const tabs = await chrome.tabs.query({});
  return tabs
    .filter((candidate) => candidate.id !== undefined)
    .slice(0, 20)
    .map((candidate) => `  ${candidate.id}${candidate.active ? " *" : ""}\t${(candidate.title || "(untitled)").slice(0, 60)}\t${candidate.url || ""}`)
    .join("\n");
}

// A target predicate that matched several tabs is ambiguous — acting on the first match would
// silently drive the wrong tab. Surface the candidate list so the caller can disambiguate.
function ambiguityError(count, predicate, candidates) {
  const listed = candidates
    .slice(0, 20)
    .map((candidate) => `  ${candidate.id}${candidate.active ? " *" : ""}\t${(candidate.title || "(untitled)").slice(0, 60)}\t${candidate.url || ""}`)
    .join("\n");
  return new Error(`${count} tabs match ${predicate}; pass targetId or a more specific urlIncludes:\n${listed || "  (none)"}`);
}

// Add an ungrouped tab to the session's tab group (reusing it by title, else creating it).
// No-op when the tab is already grouped or tabGroups is unavailable.
async function joinSessionGroup(tab, title) {
  if (!chrome.tabGroups || typeof tab.id !== "number") return;
  if (typeof tab.groupId === "number" && tab.groupId >= 0) return;
  try {
    await groupTab(tab, title);
  } catch {
    // Grouping is best-effort; never block the actual page action on a grouping failure.
  }
}

// Helper sources that get concatenated into the injected MAIN-world script. Kept as separate
// functions so callers below can reference them by `.toString()`. The helpers do not perform any
// eval themselves — they're plain function declarations.
const HELPER_FUNCS = [
  getPiChromeState,
  rememberElement,
  elementBySelectorOrUid,
  installPiChromeInstrumentation,
  resolvePoint,
  dispatchInputEvents,
  setNativeValue,
  normalizeKey,
  isElementVisible,
  occluderAt,
  pageHash,
  pointerEventSequence,
  sleepPage,
  rand,
  dispatchPointerLikeEvent,
  humanMoveTo,
  humanClickPoint,
  usKeyLayoutForChar,
  printableKeyCode,
  dispatchKeyEvent,
  typeCharacter,
  pressKeyInPage,
  scrollPage,
];

// helper-globals: only helpers the CURRENT SW commands actually reference are injected, and they
// all live under one window.__piChromeHelpers namespace. The DOM-input emulation helpers
// (clickPage/typeIntoPage/humanMoveTo/rand/typeCharacter/...) are legacy code no command reaches
// today; injecting ~24 of them as bare page globals clobbered generic site globals.
const INJECTED_HELPERS = new Set(["getPiChromeState", "installPiChromeInstrumentation"]);

async function executeInTab(params, func, args) {
  const tab = await getTabByParams(params);
  if (params.foreground) await bringToFront(tab, params.focusWindow);
  // Paused-page rail (M0): a Debugger.paused page freezes the main thread; the injected page
  // script would hang until its timeout. Auto-resume first and surface the pause prominently.
  const pauseNote = await ensurePageUsable(tab.id, "in-page command");
  const mergePauseNote = (v) => {
    if (pauseNote && v && typeof v === "object" && !Array.isArray(v)) v.pausedAutoResumed = pauseNote;
    return v;
  };

  // Phase 1: define the helpers and the action function under the page's
  // window.__piChromeHelpers namespace via CDP Runtime.evaluate. This bypasses page CSP
  // (no `eval`/`new Function`), which is the root cause of snapshot/click/etc silently failing
  // on `script-src 'self'` sites.
  const assignments = HELPER_FUNCS
    .filter((helper) => INJECTED_HELPERS.has(helper.name))
    .map((helper) => `window.__piChromeHelpers[${JSON.stringify(helper.name)}]=${helper.toString()}`)
    .join(";\n");
  const actionAssign = `window.__piChromeHelpers.__piAction=(${func.toString()})`;
  const defineRes = await cdpEval(tab.id, `(()=>{window.__piChromeHelpers=window.__piChromeHelpers||{};\n${assignments};\n${actionAssign};})()`);
  if (defineRes.exceptionDetails) {
    throw new Error(`Failed to inject Chrome page helpers: ${cdpExceptionText(defineRes.exceptionDetails) || "unknown error"}`);
  }

  // Phase 2: run the action. chrome.scripting.executeScript (the `func:` form) is injected by
  // Chrome itself (not `new Function`), so it is CSP-safe and lets Chrome serialize the args —
  // but it can't reach restricted-scheme origins (about:blank etc.), where we fall back to CDP.
  if (await tabScriptingRestricted(tab)) {
    // Predefine the args under __piArgs, then call the action over CDP in the MAIN world. The
    // wrapper references window.__piChromeHelpers.__piAction defined in Phase 1 above.
    await cdpEvalInFrame(tab, 0, `window.__piArgs=${JSON.stringify(args || [])};`, {});
    const res = await cdpEvalInFrame(tab, 0,
      `(async()=>{try{return {ok:true,value:await window.__piChromeHelpers.__piAction(...window.__piArgs)};}catch(error){return {ok:false,error:error?.stack||error?.message||String(error)};}})()`,
      { awaitPromise: true });
    if (res && res.exceptionDetails) {
      throw new Error(`Failed to execute page action: ${cdpExceptionText(res.exceptionDetails) || "unknown error"}`);
    }
    const envelope = res && res.result && res.result.value;
    if (envelope && envelope.ok === false) throw new Error(envelope.error || "Chrome page script failed");
    return mergePauseNote(envelope && envelope.ok === true ? envelope.value : undefined);
  }
  const results = await executeScriptTimed({
    target: { tabId: tab.id },
    world: "MAIN",
    func: async (invocationArgs) => {
      try {
        return { ok: true, value: await window.__piChromeHelpers.__piAction(...invocationArgs) };
      } catch (error) {
        return { ok: false, error: error?.stack || error?.message || String(error) };
      }
    },
    args: [args || []],
  }, `execute page action in tab ${tab.id}`);
  const first = results?.[0];
  if (first?.error) {
    const message = typeof first.error === "string" ? first.error : (first.error.message || JSON.stringify(first.error));
    throw new Error(message);
  }
  const envelope = first?.result;
  if (envelope && typeof envelope === "object" && envelope.ok === false) {
    throw new Error(envelope.error || "Chrome page script failed");
  }
  return mergePauseNote(envelope?.value);
}

// Serializer for page.evaluate results. Embedded (via .toString()) into the CDP-evaluated
// expression so we can return rich markers for values that don't survive returnByValue
// (undefined/function/symbol/bigint/Error), plus expand DOMRect-like objects whose fields
// are non-enumerable. Kept as a standalone function so it stays editable/lintable.
function piEvalStringify(v) {
  if (v === undefined) return { kind: "undefined" };
  if (typeof v === "function") return { kind: "function", source: v.toString().slice(0, 500) };
  if (typeof v === "symbol") return { kind: "symbol", description: v.description };
  if (typeof v === "bigint") return { kind: "bigint", value: v.toString() };
  if (v instanceof Error) return { kind: "error", name: v.name, message: v.message, stack: v.stack };
  // DOMRect/DOMRectReadOnly (and getBoundingClientRect results) have non-enumerable
  // properties, so JSON.stringify yields `{}`. Expand the fields explicitly.
  if ((typeof DOMRectReadOnly !== "undefined" && v instanceof DOMRectReadOnly) ||
      (typeof DOMRect !== "undefined" && v instanceof DOMRect) ||
      (v && typeof v === "object" && typeof v.toJSON === "function" &&
       typeof v.width === "number" && typeof v.height === "number" && typeof v.top === "number")) {
    return { x: v.x, y: v.y, width: v.width, height: v.height, top: v.top, right: v.right, bottom: v.bottom, left: v.left };
  }
  return v;
}

// Dedicated executor for page.evaluate. Uses CDP Runtime.evaluate (via cdpEval) which is not
// subject to the page's CSP, fixing `chrome_evaluate` silently returning null / failing on
// pages that ship `script-src 'self'` without `'unsafe-eval'` (which blocks `eval`/`new Function`).
async function evaluateInTab(params) {
  const tab = await getTabByParams(params);
  return evaluateInResolvedTab(tab, params);
}

// Evaluate against an already-resolved tab (used by page.waitFor so the tab is not re-resolved
// on every 250ms iteration — tab-enumeration).
async function evaluateInResolvedTab(tab, params) {
  if (params.foreground) await bringToFront(tab, params.focusWindow);
  // Paused-page rail (M0): Runtime.evaluate on a Debugger.paused page hangs until the CDP
  // timeout. Auto-resume first; the pause is surfaced via console.warn + the diagnostics ring.
  const pauseNote = await ensurePageUsable(tab.id, "evaluate");
  const expression = String(params.expression ?? "");
  const stringifySrc = `(${piEvalStringify.toString()})`;
  // Wrap the user expression so the result is run through piEvalStringify in-page before it
  // crosses the returnByValue boundary. Try expression form first (so `1+1` / `document.title`
  // work without `return`); on a SyntaxError fall back to statement form for multi-statement
  // bodies (loops, var decls, etc), matching the previous new Function() two-form behavior.
  const buildWrapper = (form) => `(async () => { const __s=${stringifySrc}; const __v = await ${form}; return __s(__v); })()`;
  const exprForm = `(async () => (${expression}))()`;
  const stmtForm = `(async () => { ${expression} })()`;

  let res = await cdpEval(tab.id, buildWrapper(exprForm));
  if (res.exceptionDetails && cdpIsSyntaxError(res.exceptionDetails)) {
    res = await cdpEval(tab.id, buildWrapper(stmtForm));
  }
  if (res.exceptionDetails) {
    throw new Error(`chrome_evaluate failed: ${cdpExceptionText(res.exceptionDetails) || "evaluation failed"}`);
  }
  const result = res.result;
  if (!result || result.type === "undefined") return undefined;
  const v = result.value;
  // Unwrap special markers produced by piEvalStringify.
  if (v && typeof v === "object" && !Array.isArray(v)) {
    if (v.kind === "undefined") return undefined;
    if (v.kind === "function") return `[Function: ${v.source}]`;
    if (v.kind === "symbol") return `[Symbol: ${v.description}]`;
    if (v.kind === "bigint") return v.value;
    if (v.kind === "error") throw new Error(`${v.name}: ${v.message}\n${v.stack || ""}`);
  }
  if (pauseNote) {
    console.warn(`[pi-chrome] page was paused (${pauseNote.reason}); auto-resumed before evaluate`);
  }
  return v;
}

// Install the fetch/XHR instrumentation (same helper + action-injection path as executeInTab's
// Phase 1) so a networkIdle wait can see in-flight requests tagged status 'pending'.
async function ensureNetworkInstrumentation(tabId) {
  const assignments = HELPER_FUNCS
    .filter((helper) => INJECTED_HELPERS.has(helper.name))
    .map((helper) => `window.__piChromeHelpers[${JSON.stringify(helper.name)}]=${helper.toString()}`)
    .join(";\n");
  const res = await cdpEval(tabId, `(()=>{window.__piChromeHelpers=window.__piChromeHelpers||{};\n${assignments};\nwindow.__piChromeHelpers.installPiChromeInstrumentation();})()`);
  if (res.exceptionDetails) {
    throw new Error(`Failed to install network instrumentation: ${cdpExceptionText(res.exceptionDetails) || "unknown error"}`);
  }
}

async function withOptionalSnapshot(params, actionFn) {
  const result = await actionFn(params);
  if (params.includeSnapshot) {
    const snapshot = await snapshotInTab({ ...params, foreground: false });
    return { result, snapshot };
  }
  return result;
}

// Snapshot/inspect run from a packaged MAIN-world script (snapshot_injected.js) injected via
// chrome.scripting.executeScript({ files }). That file is free of eval/new Function, so it works
// on strict-CSP pages, and it installs globalThis.__piChromeSnapshotPage / __piChromeInspectTarget.
// It shares window.__PI_CHROME_STATE__ (same el- uid scheme) with the CDP-injected input helpers.
//
// Inject+invoke race: injection and invocation are separate executeScript calls, so a navigation
// between them leaves the invoke step with no global installed. On a "did not install" error we
// re-inject ONCE before failing (the navigation may have moved on again).
//
// Cross-origin iframes: the top frame is snapshotted as today; every sub-frame enumerated via
// chrome.webNavigation.getAllFrames is then snapshotted best-effort in its own context and its
// elements are merged in with a "frame:<frameId>" context marker. Sub-frame uids are renamed on
// the wire ("el-<n>" -> "el-f<frameId>-<n>") so act tools can route back to the owning frame.

// Sub-frame uid scheme: "el-f<frameId>-<seq>"; top-frame uids stay "el-<seq>". Returns the owning
// frame id (0 = top frame) plus the uid rewritten for lookup inside that frame's own state.
function parseFrameUid(uid) {
  if (typeof uid !== "string") return null;
  const match = /^el-f(\d+)-(.+)$/.exec(uid);
  if (!match) return null;
  return { frameId: Number(match[1]), localUid: `el-${match[2]}` };
}

// snapshotScriptFrames: per-tab (and per-frame) "snapshot script installed" tracking so the
// snapshot file is NOT re-injected on every snapshot (re-injection). Cleared on navigation via
// webNavigation.onCommitted and when a tab closes.
const snapshotScriptFrames = new Map(); // tabId -> Set<frameId>
async function injectSnapshotFile(tabId, frameId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const restricted = await tabScriptingRestricted(tab || { id: tabId });
  if (restricted) {
    // scripting.executeScript cannot reach restricted origins (about:blank etc.); inject the
    // snapshot source over CDP instead (the scripting files: path is unavailable there).
    await cdpEvalInFrame({ id: tabId }, frameId, await snapshotSourceText(), {});
  } else {
    await executeScriptTimed({
      target: { tabId, frameIds: [frameId] },
      world: "MAIN",
      files: ["snapshot_injected.js"],
    }, `inject snapshot script in tab ${tabId} frame ${frameId}`);
  }
  let set = snapshotScriptFrames.get(tabId);
  if (!set) { set = new Set(); snapshotScriptFrames.set(tabId, set); }
  set.add(frameId);
}

function isSnapshotScriptInstalled(tabId, frameId) {
  const set = snapshotScriptFrames.get(tabId);
  return !!set && set.has(frameId);
}

function clearSnapshotScriptInstalled(tabId, frameId) {
  if (frameId === 0) snapshotScriptFrames.delete(tabId);
  else {
    const set = snapshotScriptFrames.get(tabId);
    if (set) set.delete(frameId);
  }
}

// Invoke the installed snapshot page function inside one frame, re-injecting the file once when
// the tab navigated between injection and invocation (missing global).
async function runSnapshotPageInFrame(tab, frameId, args) {
  const invoke = async () => {
    if (await tabScriptingRestricted(tab)) {
      const res = await cdpEvalInFrame(tab, frameId, `window.__piArgs=${JSON.stringify(args || [])}; ${cdpSnapshotInvoke()}`, { awaitPromise: true });
      const outcome = unpackCdpInvoke(res, "Chrome snapshot script failed");
      return outcome;
    }
    const results = await executeScriptTimed({
      target: { tabId: tab.id, frameIds: [frameId] },
      world: "MAIN",
      func: async (invocationArgs) => {
        try {
          const snapshotPage = globalThis.__piChromeSnapshotPage;
          if (typeof snapshotPage !== "function") throw new Error("snapshot_injected.js did not install __piChromeSnapshotPage");
          const value = await snapshotPage(...invocationArgs);
          // elements-map surfacing: report evicted uids and an unresolved nearUid on the returned
          // snapshot so the agent refreshes instead of clicking a stale uid / assuming near-sort.
          if (value && typeof value === "object") {
            const pageState = globalThis.__PI_CHROME_STATE__;
            if (pageState && Array.isArray(pageState.evictedUids) && pageState.evictedUids.length) {
              if (!value.summary) value.summary = {};
              value.summary.evictedUids = pageState.evictedUids.slice(-20);
            }
            if (Array.isArray(invocationArgs) && typeof invocationArgs[3] === "string") {
              const resolved = pageState && pageState.elements ? pageState.elements[invocationArgs[3]] : null;
              if (!resolved || !resolved.isConnected) {
                if (!value.filter) value.filter = {};
                value.filter.nearUidResolved = false;
              }
            }
          }
          return { ok: true, value };
        } catch (error) {
          return { ok: false, error: error?.stack || error?.message || String(error) };
        }
      },
      args: [args],
    }, `run snapshot script in tab ${tab.id} frame ${frameId}`);
    return unpackFrameInvoke(results, "Chrome snapshot script failed");
  };
  let outcome = await invoke();
  if (outcome.missingGlobal) {
    await injectSnapshotFile(tab.id, frameId).catch(() => undefined);
    outcome = await invoke();
  }
  if (outcome.error) throw new Error(outcome.error);
  return outcome.value;
}

// Invoke the installed inspect target function inside one frame (same re-inject-once policy).
async function runInspectPageInFrame(tab, frameId, args) {
  const invoke = async () => {
    if (await tabScriptingRestricted(tab)) {
      const res = await cdpEvalInFrame(tab, frameId, `window.__piArgs=${JSON.stringify(args || [])}; ${cdpInspectInvoke()}`, { awaitPromise: true });
      const outcome = unpackCdpInvoke(res, "Chrome inspect script failed");
      return outcome;
    }
    const results = await executeScriptTimed({
      target: { tabId: tab.id, frameIds: [frameId] },
      world: "MAIN",
      func: async (invocationArgs) => {
        try {
          const inspectTarget = globalThis.__piChromeInspectTarget;
          if (typeof inspectTarget !== "function") throw new Error("snapshot_injected.js did not install __piChromeInspectTarget");
          return { ok: true, value: await inspectTarget(...invocationArgs) };
        } catch (error) {
          return { ok: false, error: error?.stack || error?.message || String(error) };
        }
      },
      args: [args],
    }, `run inspect script in tab ${tab.id} frame ${frameId}`);
    return unpackFrameInvoke(results, "Chrome inspect script failed");
  };
  let outcome = await invoke();
  if (outcome.missingGlobal) {
    await injectSnapshotFile(tab.id, frameId).catch(() => undefined);
    outcome = await invoke();
  }
  if (outcome.error) throw new Error(outcome.error);
  return outcome.value;
}

// Normalize an executeScript result envelope into { value } | { error } | { missingGlobal }.
function unpackFrameInvoke(results, fallbackError) {
  const first = results?.[0];
  if (first?.error) {
    const message = typeof first.error === "string" ? first.error : (first.error.message || JSON.stringify(first.error));
    return { missingGlobal: /did not install/.test(message), error: message };
  }
  const envelope = first?.result;
  if (envelope && typeof envelope === "object" && envelope.ok === false) {
    const message = envelope.error || fallbackError;
    return { missingGlobal: /did not install/.test(message), error: message };
  }
  return { value: envelope?.value };
}

async function snapshotInTab(params) {
  // QoL blank-tab hint: track whether the target was resolved via this session's
  // automation-target path (implicit, no targetId) so a blank owned tab can be flagged.
  const resolution = {};
  const tab = await getTabByParams(params, { resolution });
  if (params.foreground) await bringToFront(tab, params.focusWindow);
  // Paused-page rail (M0): the snapshot script injected into a Debugger.paused page never runs;
  // auto-resume first and surface the pause in the snapshot result.
  const pauseNote = await ensurePageUsable(tab.id, "snapshot");
  // Trailing budget args are the service-worker-side hookup for the snippet's single budgeted
  // TreeWalker pass (node + wall-clock budgets): the values are passed positionally (args 8/9)
  // and read by snapshot_injected.js when it grows optional params (budget-exhausted).
  const args = [
    params.maxElements || 80,
    params.containingText ?? null,
    params.roleFilter ?? null,
    params.nearUid ?? null,
    params.mode || "auto",
    params.query ?? null,
    params.maxTextChars ?? null,
    SNAPSHOT_DOM_NODE_BUDGET,
    SNAPSHOT_DOM_TIME_BUDGET_MS,
  ];
  // re-injection: skip the file injection when this tab/frame already has the script installed;
  // a navigation clears the flag (and the missingGlobal re-inject covers a replaced global).
  if (!isSnapshotScriptInstalled(tab.id, 0)) await injectSnapshotFile(tab.id, 0);
  const snapshot = await runSnapshotPageInFrame(tab, 0, args);
  await mergeSubframeSnapshots(tab, snapshot, args);
  if (snapshot && typeof snapshot === "object" && isBlankAutomationTarget(tab, params, resolution)) {
    snapshot._blankAutomationTab = true;
  }
  if (pauseNote && snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)) {
    snapshot.pausedAutoResumed = pauseNote;
  }
  return snapshot;
}

// Sub-frame snapshots contribute only element summaries to the merged result; force interactive
// mode (elements only) so per-frame text/pageMap/forms work is skipped on the output side
// (subframe-snapshot-cost; snapshot_injected.js can additionally skip the computation lazily).
function subframeSnapshotArgs(args) {
  const copy = Array.isArray(args) ? args.slice() : [];
  copy[4] = "interactive";
  return copy;
}

// Best-effort cross-origin/sub-frame enumeration: snapshot each sub-frame in its own context and
// merge its elements (uid-prefixed + frame-tagged) into the top-frame result. Frames that fail to
// snapshot — or that we skip because the shared wall-clock budget lapsed — are listed as iframe
// placeholders so callers know content lives in a frame (subframe-snapshot-cost).
async function mergeSubframeSnapshots(tab, snapshot, args) {
  if (!Array.isArray(snapshot.elements) || !chrome.webNavigation || typeof chrome.webNavigation.getAllFrames !== "function") return;
  let frames = [];
  try {
    frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
  } catch {
    return;
  }
  const subframes = (frames || []).filter((frame) => frame && typeof frame.frameId === "number" && frame.frameId > 0);
  if (!subframes.length) return;
  const started = Date.now();
  const subframeArgs = subframeSnapshotArgs(args);
  const results = new Array(subframes.length);
  let next = 0;
  // Bounded-concurrency worker pool (the serial per-frame full snapshots blew the command
  // timeout on multi-iframe pages).
  const worker = async () => {
    while (true) {
      const i = next++;
      if (i >= subframes.length) return;
      const frame = subframes[i];
      if (Date.now() - started > SUBFRAME_SNAPSHOT_BUDGET_MS) {
        results[i] = { skipped: true };
        continue;
      }
      let value = null;
      try {
        value = await runSnapshotPageInFrame(tab, frame.frameId, subframeArgs);
      } catch {
        // Best-effort: a frame we could not snapshot is still listed as an iframe placeholder.
      }
      results[i] = value && Array.isArray(value.elements) ? { elements: value.elements } : { elements: null };
    }
  };
  await Promise.all(Array.from({ length: Math.min(SUBFRAME_SNAPSHOT_CONCURRENCY, subframes.length) }, worker));
  const extra = [];
  let skipped = 0;
  let snapshotted = 0;
  for (let i = 0; i < subframes.length; i++) {
    const frame = subframes[i];
    const res = results[i] || {};
    if (res.skipped) { skipped++; extra.push(placeholderFrame(frame)); continue; }
    const frameElements = res.elements;
    if (frameElements && frameElements.length) {
      snapshotted++;
      for (const el of frameElements) {
        if (el && typeof el.uid === "string") el.uid = `el-f${frame.frameId}-${el.uid.replace(/^el-/, "")}`;
        if (el) {
          el.frame = frame.frameId;
          // context-clobber: preserve any structured context object (uid/label) and ADD the frame
          // marker instead of replacing it with a bare 'frame:<id>' string.
          el.context = { ...(typeof el.context === "object" && el.context !== null ? el.context : {}), frame: frame.frameId };
        }
      }
      extra.push(...frameElements);
    } else {
      extra.push(placeholderFrame(frame));
    }
  }
  if (!extra.length) return;
  const cap = Math.max(snapshot.elements.length, SNAPSHOT_MAX_MERGED_ELEMENTS);
  snapshot.elements = [...snapshot.elements, ...extra].slice(0, cap);
  if (snapshot.summary && typeof snapshot.summary.totalInteractiveSampled === "number") {
    snapshot.summary.totalInteractiveSampled += extra.length;
  }
  if (typeof snapshot.summary === "object" && snapshot.summary !== null) {
    snapshot.summary.subframes = { total: subframes.length, snapshotted, skipped, merged: extra.length };
  }
}

function placeholderFrame(frame) {
  return { tag: "iframe", role: "iframe", context: { frame: frame.frameId }, label: frame.url || "iframe" };
}

async function inspectInTab(params) {
  if (!params.uid && !params.selector) throw new Error("chrome_inspect requires uid or selector");
  // QoL blank-tab hint: same automation-path tracking as snapshotInTab.
  const resolution = {};
  const tab = await getTabByParams(params, { resolution });
  if (params.foreground) await bringToFront(tab, params.focusWindow);
  const frameUid = params.uid ? parseFrameUid(params.uid) : null;
  const frameId = frameUid ? frameUid.frameId : 0;
  const args = [frameUid ? frameUid.localUid : (params.uid ?? null), params.selector ?? null, params.scrollIntoView === true];
  const result = await runInspectPageInFrame(tab, frameId, args);
  if (result && typeof result === "object" && isBlankAutomationTarget(tab, params, resolution)) {
    result._blankAutomationTab = true;
  }
  return result;
}

// One-shot init script registry, scoped per tab. The source is registered with CDP
// Page.addScriptToEvaluateOnNewDocument, which runs it at document_start in the page's MAIN
// world and is NOT subject to page CSP (the old func:(code)=>new Function(code) path was
// blocked by `script-src 'self'`). page.navigate registers before the nav and unregisters
// after load, so only the intended navigation receives the script.
const initScriptIds = new Map(); // tabId -> CDP script identifier
async function registerInitScript(tabId, source) {
  await attachDebugger(tabId);
  await cdp(tabId, "Page.enable", {}).catch(() => undefined);
  const result = await cdp(tabId, "Page.addScriptToEvaluateOnNewDocument", { source });
  if (result && result.identifier !== undefined) initScriptIds.set(tabId, result.identifier);
}
async function unregisterInitScript(tabId) {
  const identifier = initScriptIds.get(tabId);
  if (identifier === undefined) return;
  initScriptIds.delete(tabId);
  await cdp(tabId, "Page.removeScriptToEvaluateOnNewDocument", { identifier }).catch(() => undefined);
}

// Always inject early console/network capture at document_start on every navigation.
// Catches console messages, errors, and network requests that fire during page load,
// before chrome_snapshot or chrome_evaluate install the instrumentation normally.
// The function installEarlyCapture sets __piChromeWrapped flags so the post-hoc
// installPiChromeInstrumentation() call is idempotent.
if (chrome.webNavigation && chrome.webNavigation.onCommitted) {
  chrome.webNavigation.onCommitted.addListener((details) => {
    // A committed navigation invalidates the injected snapshot script: top-frame navigations
    // clear the whole tab; sub-frame navigations clear just that frame (re-injection).
    clearSnapshotScriptInstalled(details.tabId, details.frameId);
    if (details.frameId !== 0) return;
    chrome.scripting.executeScript({
      target: { tabId: details.tabId, frameIds: [0] },
      world: "MAIN",
      injectImmediately: true,
      func: installEarlyCapture,
      args: [],
    }).catch(() => undefined);
  });
}

if (chrome.tabs && chrome.tabs.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => snapshotScriptFrames.delete(tabId));
}

// Activating a tab makes the page usable and visible inside its own window. Taking the OS
// foreground is a separate act, and it happens only when the CALLER asked for it: params.focusWindow
// is set by the host for an explicit `background: false` and for nothing else. A session default
// must never raise the window (pi-trackers#117).
async function activateTab(tab) {
  return chrome.tabs.update(tab.id, { active: true });
}
async function focusWindow(tab) {
  await chrome.windows.update(tab.windowId, { focused: true });
}
async function bringToFront(tab, focusWindowRequested) {
  await activateTab(tab);
  if (focusWindowRequested) await focusWindow(tab);
}

function waitForTabComplete(tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for tab ${tabId} to load`));
    }, timeoutMs);
    const listener = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve(true);
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
}

// Single-shot full-page capture via CDP Page.captureScreenshot { captureBeyondViewport: true }
// (chrome_full_page_screenshot, TOOL_CONTRACTS §5.17). Returns the same wire shape as the tile
// path ({ fullPage, dataUrl, dimensions }) or null so takeScreenshot can fall back to tiles.
// Extremely tall pages (> MAX_FULLPAGE_TILES * 3 viewport heights) skip the single shot — a
// viewport-height-only buffer risks renderer OOM on a mega capture.
async function captureFullPageViaCdp(tab, params) {
  await attachDebugger(tab.id);
  const metrics = await cdp(tab.id, "Page.getLayoutMetrics", {}).catch(() => null);
  const contentSize = metrics?.cssContentSize;
  if (!contentSize || typeof contentSize.width !== "number" || typeof contentSize.height !== "number") return null;
  const viewportHeight = metrics?.cssVisualViewport?.clientHeight || 800;
  const height = contentSize.height;
  if (height / Math.max(viewportHeight, 1) > MAX_FULLPAGE_TILES * 3) return null;
  const format = params.format || "png";
  const scale = Math.max(0.1, Math.min(3, Number(params.scale) || 1));
  const clip = params.clip && typeof params.clip === "object"
    ? {
        x: Number(params.clip.x) || 0,
        y: Number(params.clip.y) || 0,
        width: Math.max(1, Number(params.clip.width) || 1),
        height: Math.max(1, Number(params.clip.height) || 1),
        scale,
      }
    : undefined;
  const shot = await cdp(tab.id, "Page.captureScreenshot", {
    format,
    quality: format === "jpeg" ? (typeof params.quality === "number" ? params.quality : 90) : undefined,
    captureBeyondViewport: true,
    fromSurface: true,
    scale,
    ...(clip ? { clip } : {}),
  });
  if (!shot || typeof shot.data !== "string" || !shot.data) return null;
  return {
    fullPage: true,
    dataUrl: `data:image/${format};base64,${shot.data}`,
    tab: await formatTab(tab),
    dimensions: {
      width: clip ? clip.width : contentSize.width,
      height: clip ? clip.height : height,
      viewportHeight,
      dpr: contentSize.scale ?? 1,
    },
    captureMode: "cdp",
  };
}

// Viewport capture through the attached debugger. chrome.tabs.captureVisibleTab needs an active
// tab in a FOCUSED window, so it raised the user's browser and failed with "image readback failed"
// (or hung for 25 s) whenever Chrome sat behind another app. CDP renders the tab it is attached to,
// focused or not, so a background capture stays silent (pi-trackers#117).
async function captureViewportViaCdp(tab, params) {
  await attachDebugger(tab.id);
  const format = params.format || "png";
  const scale = Math.max(0.1, Math.min(3, Number(params.scale) || 1));
  const shot = await cdp(tab.id, "Page.captureScreenshot", {
    format,
    quality: format === "jpeg" ? (typeof params.quality === "number" ? params.quality : 90) : undefined,
    fromSurface: true,
    captureBeyondViewport: false,
    scale,
  }).catch((error) => {
    throw new Error(`chrome_screenshot: CDP capture failed (${String(error?.message || error)})`);
  });
  if (!shot || typeof shot.data !== "string" || !shot.data) {
    throw new Error("chrome_screenshot: CDP capture returned no image data");
  }
  const metrics = await cdp(tab.id, "Page.getLayoutMetrics", {}).catch(() => null);
  const viewport = metrics?.cssVisualViewport || {};
  const contentSize = metrics?.cssContentSize || {};
  return {
    dataUrl: `data:image/${format};base64,${shot.data}`,
    tab: await formatTab(tab),
    dimensions: {
      width: viewport.clientWidth,
      height: viewport.clientHeight,
      viewportHeight: viewport.clientHeight,
      dpr: contentSize.scale ?? 1,
    },
    captureMode: "cdp",
  };
}

async function takeScreenshot(params) {
  const tab = await getTabByParams(params);
  if (params.foreground) await bringToFront(tab, params.focusWindow);
  // Paused-page rail (M0): capture commands sent to a Debugger.paused page hang (the renderer
  // cannot composite a frame); auto-resume first and surface the pause in the result.
  const pauseNote = await ensurePageUsable(tab.id, "screenshot");
  const mergePauseNote = (obj) => {
    if (pauseNote && obj && typeof obj === "object" && !Array.isArray(obj)) obj.pausedAutoResumed = pauseNote;
    return obj;
  };
  // Element-scoped screenshots (feat-element-screenshot): resolve uid/selector to a viewport
  // rect and capture through the attached CDP debugger, which works on inactive tabs — so
  // background mode never activates the tab and never takes the OS foreground.
  if (params.uid || params.selector) {
    return elementScreenshot(tab, params);
  }
  if (params.fullPage) {
    // Single-shot full page (chrome_full_page_screenshot, TOOL_CONTRACTS §5.17): CDP
    // Page.captureScreenshot with captureBeyondViewport — no scroll churn, no lazy-load artifacts.
    const single = await captureFullPageViaCdp(tab, params).catch((error) => {
      throw new Error(`chrome_screenshot: CDP full-page capture failed (${String(error?.message || error)})`);
    });
    if (!single) {
      throw new Error("chrome_screenshot: full-page capture unavailable for this page (the renderer refused the single-shot capture); capture the viewport or a section instead");
    }
    return mergePauseNote(single);
  }
  return mergePauseNote(await captureViewportViaCdp(tab, params));
}

// Element-scoped screenshot via CDP Page.captureScreenshot {clip} on the attached debugger
// (feat-element-screenshot). resolveTargetInTab computes the element's top-level viewport rect
// (it scrolls the element into view first), then we capture just that rect. CDP capture works
// on non-active tabs, so this path never activates/restores the tab in background mode.
async function elementScreenshot(tab, params) {
  if (params.fullPage) {
    throw new Error("chrome_screenshot: fullPage cannot be combined with uid/selector; drop uid/selector for a full-page capture");
  }
  let resolved;
  try {
    resolved = await resolveTargetInTab(tab.id, params);
  } catch (error) {
    throw new Error(`chrome_screenshot: ${error?.message || error}`);
  }
  if (!resolved.rect || typeof resolved.rect.width !== "number" || typeof resolved.rect.height !== "number") {
    throw new Error("chrome_screenshot: could not compute a bounding rect for the target element");
  }
  await attachDebugger(tab.id);
  const format = params.format || "png";
  // CDP clip is in top-level-viewport CSS px; clamp into positive integers like Chrome expects.
  const clip = {
    x: Math.max(0, Math.round(resolved.rect.left)),
    y: Math.max(0, Math.round(resolved.rect.top)),
    width: Math.max(1, Math.round(resolved.rect.width)),
    height: Math.max(1, Math.round(resolved.rect.height)),
    scale: 1,
  };
  const shot = await cdp(tab.id, "Page.captureScreenshot", {
    format,
    quality: format === "jpeg" ? (typeof params.quality === "number" ? params.quality : 90) : undefined,
    clip,
    captureBeyondViewport: false,
  });
  if (!shot || typeof shot.data !== "string" || !shot.data) {
    throw new Error("chrome_screenshot: CDP capture returned no image data");
  }
  return {
    dataUrl: `data:image/${format};base64,${shot.data}`,
    tab: await formatTab(tab),
    element: { uid: params.uid ?? null, selector: params.selector ?? null, rect: resolved.rect },
  };
}

// ---------------------------------------------------------------------------
// MAIN-world helpers (function declarations injected into the page).
// ---------------------------------------------------------------------------

function getPiChromeState() {
  const state = window.__PI_CHROME_STATE__ || {
    nextElementUid: 1,
    elements: {},
    console: [],
    network: [],
    nextRequestId: 1,
    instrumentationInstalled: false,
  };
  window.__PI_CHROME_STATE__ = state;
  // Migrate states created before the remembered-element eviction landed (parity with
  // snapshot_injected.js so whichever copy initializes first stays compatible).
  if (typeof state.rememberedCount !== "number") state.rememberedCount = Object.keys(state.elements || {}).length;
  if (!Array.isArray(state.evictedUids)) state.evictedUids = [];
  return state;
}

function rememberElement(element) {
  const state = getPiChromeState();
  if (!element.__piChromeUid) element.__piChromeUid = "el-" + state.nextElementUid++;
  if (!(element.__piChromeUid in state.elements)) state.rememberedCount++;
  state.elements[element.__piChromeUid] = element;
  evictRememberedElements(state);
  return element.__piChromeUid;
}

function rememberUidSequence(uid) {
  const n = Number(String(uid).replace(/^el-/, ""));
  return Number.isFinite(n) ? n : 0;
}

function recordEvictedUid(state, uid) {
  state.evictedUids.push(uid);
  if (state.evictedUids.length > 100) state.evictedUids.splice(0, state.evictedUids.length - 100);
}

// Cap the remembered-element map (elements-map): evict disconnected entries first, then the
// oldest uids, so a uid stays stable as long as its element is still live. Mirrors the policy in
// snapshot_injected.js and records dropped uids in state.evictedUids for summary surfacing.
function evictRememberedElements(state) {
  const MAX_REMEMBERED_ELEMENTS = 2000;
  if (state.rememberedCount <= MAX_REMEMBERED_ELEMENTS) return;
  const elements = state.elements;
  for (const uid of Object.keys(elements)) {
    const el = elements[uid];
    if (!el || !el.isConnected) {
      delete elements[uid];
      state.rememberedCount--;
      recordEvictedUid(state, uid);
    }
  }
  if (state.rememberedCount <= MAX_REMEMBERED_ELEMENTS) return;
  const byAge = Object.keys(elements).sort((a, b) => rememberUidSequence(a) - rememberUidSequence(b));
  const excess = state.rememberedCount - MAX_REMEMBERED_ELEMENTS;
  for (let i = 0; i < excess; i++) {
    const uid = byAge[i];
    if (uid) {
      delete elements[uid];
      state.rememberedCount--;
      recordEvictedUid(state, uid);
    }
  }
}

function elementBySelectorOrUid(selector, uid) {
  if (uid) {
    const element = getPiChromeState().elements[uid];
    if (!element || !element.isConnected) throw new Error(`No live element for uid: ${uid}. Take a fresh chrome_snapshot.`);
    return element;
  }
  if (selector) {
    const element = document.querySelector(selector);
    if (!element) throw new Error(`No element matches selector: ${selector}`);
    return element;
  }
  return null;
}

function isElementVisible(element) {
  if (!element || !element.getBoundingClientRect) return false;
  const style = getComputedStyle(element);
  if (style.visibility === "hidden" || style.display === "none") return false;
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return false;
  if (rect.bottom < 0 || rect.right < 0) return false;
  if (rect.top > innerHeight || rect.left > innerWidth) return false;
  return true;
}

function occluderAt(x, y, expected) {
  const top = document.elementFromPoint(x, y);
  if (!top || top === expected) return null;
  if (expected && expected.contains(top)) return null;
  if (top.contains(expected)) return null;
  return {
    tag: top.tagName.toLowerCase(),
    id: top.id || undefined,
    className: typeof top.className === "string" ? top.className : undefined,
  };
}

function pageHash() {
  // Cheap rolling hash used for `pageMutated` (pagehash-layout). The old version forced a full
  // document innerText pass (layout + text generation) before AND after every interaction; this
  // samples bounded textContent prefixes instead (no forced layout), plus current input values
  // and the descendant count, which together still catch text edits, value changes, and DOM
  // structure changes.
  const body = document.body || document.documentElement;
  if (!body) return 0;
  let h = 0;
  const feed = (s) => { for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; };
  feed((body.textContent || "").slice(0, 4000));
  const inputs = body.querySelectorAll("input,textarea,select");
  let valueBlob = "";
  for (let i = 0; i < inputs.length && valueBlob.length < 4000; i++) {
    const v = inputs[i].value;
    if (typeof v === "string") valueBlob += v + "\x00";
  }
  feed(valueBlob);
  h = (h * 31 + body.getElementsByTagName("*").length) | 0;
  return h;
}

function sleepPage(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function rand(min, max) {
  return min + Math.random() * (max - min);
}

function dispatchPointerLikeEvent(element, type, x, y, prevX, prevY, opts = {}) {
  const isPointer = type.startsWith("pointer");
  const Ctor = isPointer ? PointerEvent : MouseEvent;
  const isMove = type === "pointermove" || type === "mousemove";
  const isUpOrClick = type === "pointerup" || type === "mouseup" || type === "click";
  const init = {
    bubbles: true,
    cancelable: true,
    view: window,
    clientX: x,
    clientY: y,
    screenX: x + (window.screenX || 0),
    screenY: y + (window.screenY || 0),
    movementX: Number.isFinite(prevX) ? x - prevX : 0,
    movementY: Number.isFinite(prevY) ? y - prevY : 0,
    button: 0,
    buttons: isMove || isUpOrClick ? 0 : 1,
  };
  if (isPointer) {
    init.pointerType = "mouse";
    init.pointerId = 1;
    init.isPrimary = true;
    init.width = 1;
    init.height = 1;
    init.pressure = opts.pressure ?? (type === "pointerdown" ? 0.5 : 0);
    init.tangentialPressure = 0;
    init.tiltX = 0;
    init.tiltY = 0;
  }
  const ev = new Ctor(type, init);
  element.dispatchEvent(ev);
  return ev.defaultPrevented;
}

function pointerEventSequence(element, x, y, sequence) {
  let defaultPrevented = false;
  const state = getPiChromeState();
  const prevX = state.pointer?.x;
  const prevY = state.pointer?.y;
  for (const type of sequence) {
    defaultPrevented = dispatchPointerLikeEvent(element, type, x, y, prevX, prevY) || defaultPrevented;
  }
  state.pointer = { x, y, t: performance.now() };
  return defaultPrevented;
}

async function humanMoveTo(x, y, steps) {
  const state = getPiChromeState();
  const startX = Number.isFinite(state.pointer?.x) ? state.pointer.x : window.__piChromeHelpers.rand(12, Math.max(24, innerWidth - 12));
  const startY = Number.isFinite(state.pointer?.y) ? state.pointer.y : window.__piChromeHelpers.rand(12, Math.max(24, innerHeight - 12));
  const n = steps || Math.max(12, Math.min(42, Math.round(Math.hypot(x - startX, y - startY) / 18)));
  let prevX = startX, prevY = startY;
  let defaultPrevented = false;
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    const ease = t * t * (3 - 2 * t);
    const wobble = Math.sin(t * Math.PI) * 8;
    const px = startX + (x - startX) * ease + window.__piChromeHelpers.rand(-wobble, wobble);
    const py = startY + (y - startY) * ease + window.__piChromeHelpers.rand(-wobble, wobble);
    const el = document.elementFromPoint(px, py) || document.body || document.documentElement;
    defaultPrevented = dispatchPointerLikeEvent(el, "pointermove", px, py, prevX, prevY) || defaultPrevented;
    defaultPrevented = dispatchPointerLikeEvent(el, "mousemove", px, py, prevX, prevY) || defaultPrevented;
    prevX = px; prevY = py;
    await sleepPage(window.__piChromeHelpers.rand(4, 18));
  }
  state.pointer = { x, y, t: performance.now() };
  return defaultPrevented;
}

function humanClickPoint(point) {
  if (!point.rect) return { x: point.x, y: point.y };
  const rect = point.rect;
  const insetX = Math.min(rect.width * 0.35, Math.max(2, rect.width / 2 - 1));
  const insetY = Math.min(rect.height * 0.35, Math.max(2, rect.height / 2 - 1));
  return {
    x: rect.left + rect.width / 2 + window.__piChromeHelpers.rand(-insetX, insetX),
    y: rect.top + rect.height / 2 + window.__piChromeHelpers.rand(-insetY, insetY),
  };
}

function installPiChromeInstrumentation() {
  const state = window.__piChromeHelpers.getPiChromeState();
  if (state.instrumentationInstalled) return;
  state.instrumentationInstalled = true;
  const pushConsole = (level, args) => {
    state.console.push({
      id: state.console.length + 1,
      level,
      timestamp: Date.now(),
      url: location.href,
      args: Array.from(args).map((arg) => {
        try {
          // console-deep-clone: primitives pass through untouched; objects are serialized once
          // to a capped string (never parsed back / deep-cloned), so a console.log({huge}) on a
          // hot path cannot blow up memory or slow every call.
          if (typeof arg === "string") return arg.length > 8000 ? arg.slice(0, 8000) + "…[truncated]" : arg;
          if (typeof arg === "number" || typeof arg === "boolean" || arg === null || arg === undefined) return arg;
          if (arg instanceof Error) return { name: arg.name, message: arg.message, stack: arg.stack };
          const json = JSON.stringify(arg);
          if (json === undefined) return String(arg).slice(0, 8000);
          return json.length > 8000 ? json.slice(0, 8000) + "…[truncated]" : json;
        } catch {
          return String(arg).slice(0, 8000);
        }
      }),
    });
    if (state.console.length > 500) state.console.splice(0, state.console.length - 500);
  };
  for (const level of ["debug", "log", "info", "warn", "error"]){
    const original = console[level];
    if (typeof original !== "function" || original.__piChromeWrapped) continue;
    const wrapped = function(...args) {
      pushConsole(level, args);
      return original.apply(this, args);
    };
    wrapped.__piChromeWrapped = true;
    console[level] = wrapped;
  }
  window.addEventListener("error", (event) => pushConsole("pageerror", [event.message, event.filename + ":" + event.lineno + ":" + event.colno]));
  window.addEventListener("unhandledrejection", (event) => pushConsole("unhandledrejection", [event.reason]));

  const trimBody = (text) => typeof text === "string" && text.length > 200000 ? text.slice(0, 200000) + `\n[truncated ${text.length - 200000} chars]` : text;
  const record = (entry) => {
    state.network.push(entry);
    if (state.network.length > 1000) state.network.splice(0, state.network.length - 1000);
    return entry;
  };
  if (window.fetch && !window.fetch.__piChromeWrapped) {
    const originalFetch = window.fetch.bind(window);
    const wrappedFetch = async (...args) => {
      const id = "req-" + state.nextRequestId++;
      const startedAt = Date.now();
      const input = args[0];
      const init = args[1] || {};
      const url = typeof input === "string" ? input : input?.url;
      const method = (init.method || input?.method || "GET").toUpperCase();
      const entry = record({ id, type: "fetch", method, url: String(url || ""), startedAt, pageUrl: location.href, status: "pending" });
      try {
        const response = await originalFetch(...args);
        entry.status = response.status;
        entry.statusText = response.statusText;
        entry.ok = response.ok;
        entry.responseUrl = response.url;
        entry.durationMs = Date.now() - startedAt;
        entry.responseHeaders = Array.from(response.headers.entries());
        response.clone().text().then((text) => {
          entry.responseBody = trimBody(text);
          entry.responseBodyTruncated = typeof text === "string" && text.length > 200000;
        }).catch((error) => { entry.responseBodyError = error?.message || String(error); });
        return response;
      } catch (error) {
        entry.error = error?.message || String(error);
        entry.durationMs = Date.now() - startedAt;
        throw error;
      }
    };
    wrappedFetch.__piChromeWrapped = true;
    window.fetch = wrappedFetch;
  }
  if (window.XMLHttpRequest && !XMLHttpRequest.prototype.open.__piChromeWrapped) {
    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function(method, url, ...rest) {
      this.__piChromeRequest = { method: String(method || "GET").toUpperCase(), url: String(url || "") };
      return originalOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.open.__piChromeWrapped = true;
    XMLHttpRequest.prototype.send = function(body) {
      const id = "req-" + state.nextRequestId++;
      const startedAt = Date.now();
      const info = this.__piChromeRequest || {};
      const entry = record({ id, type: "xhr", method: info.method || "GET", url: info.url || "", startedAt, pageUrl: location.href, status: "pending" });
      this.addEventListener("loadend", () => {
        entry.status = this.status;
        entry.statusText = this.statusText;
        entry.responseUrl = this.responseURL;
        entry.durationMs = Date.now() - startedAt;
        try { entry.responseHeadersText = this.getAllResponseHeaders(); } catch {}
        try {
          if (typeof this.responseText === "string") {
            entry.responseBody = trimBody(this.responseText);
            entry.responseBodyTruncated = this.responseText.length > 200000;
          }
        } catch (error) { entry.responseBodyError = error?.message || String(error); }
      });
      this.addEventListener("error", () => { entry.error = "XMLHttpRequest error"; entry.durationMs = Date.now() - startedAt; });
      return originalSend.call(this, body);
    };
  }
}

// Early-capture version of installPiChromeInstrumentation, designed to be injected
// at document_start via webNavigation.onCommitted. Wraps console, fetch, and XHR
// before the page's own JavaScript runs, so page-load errors are captured.
// Sets __piChromeWrapped flags so the post-hoc installPiChromeInstrumentation()
// sees them and skips (idempotent).
// NOTE: This function is self-contained — it does NOT close over any outer scope
// because it gets serialized by chrome.scripting.executeScript({func: ...}).
function installEarlyCapture() {
  if (window.__piChromeEarlyCaptureInstalled) return;
  window.__piChromeEarlyCaptureInstalled = true;
  var state = window.__PI_CHROME_STATE__;
  if (!state) {
    state = {
      nextElementUid: 1,
      elements: {},
      console: [],
      network: [],
      nextRequestId: 1,
      instrumentationInstalled: false,
    };
    window.__PI_CHROME_STATE__ = state;
  }
  function pushConsole(level, args) {
    state.console.push({
      id: state.console.length + 1,
      level: level,
      timestamp: Date.now(),
      url: location.href,
      args: Array.from(args).map(function(arg) {
        try {
          // console-deep-clone: primitives pass through; objects serialize once to a capped
          // string instead of a full deep clone (same policy as installPiChromeInstrumentation).
          if (typeof arg === "string") return arg.length > 8000 ? arg.slice(0, 8000) + "…[truncated]" : arg;
          if (typeof arg === "number" || typeof arg === "boolean" || arg === null || arg === undefined) return arg;
          if (arg instanceof Error) return { name: arg.name, message: arg.message, stack: arg.stack };
          var json = JSON.stringify(arg);
          if (json === undefined) return String(arg).slice(0, 8000);
          return json.length > 8000 ? json.slice(0, 8000) + "…[truncated]" : json;
        } catch (e) {
          return String(arg).slice(0, 8000);
        }
      }),
    });
    if (state.console.length > 500) state.console.splice(0, state.console.length - 500);
  }
  for (var i = 0; i < 5; i++) {
    var levels = ["debug", "log", "info", "warn", "error"];
    var level = levels[i];
    var original = console[level];
    if (typeof original !== "function" || original.__piChromeWrapped) continue;
    var wrapped = function(lvl, orig) {
      return function() {
        pushConsole(lvl, arguments);
        return orig.apply(this, arguments);
      };
    }(level, original);
    wrapped.__piChromeWrapped = true;
    console[level] = wrapped;
  }
  window.addEventListener("error", function(event) {
    pushConsole("pageerror", [event.message, event.filename + ":" + event.lineno + ":" + event.colno]);
  });
  window.addEventListener("unhandledrejection", function(event) {
    pushConsole("unhandledrejection", [event.reason]);
  });
  var trimBody = function(text) {
    return typeof text === "string" && text.length > 200000 ? text.slice(0, 200000) + "\n[truncated " + (text.length - 200000) + " chars]" : text;
  };
  var record = function(entry) {
    state.network.push(entry);
    if (state.network.length > 1000) state.network.splice(0, state.network.length - 1000);
    return entry;
  };
  if (window.fetch && !window.fetch.__piChromeWrapped) {
    var originalFetch = window.fetch.bind(window);
    var wrappedFetch = async function() {
      var args = [];
      for (var k = 0; k < arguments.length; k++) args.push(arguments[k]);
      var id = "req-" + state.nextRequestId++;
      var startedAt = Date.now();
      var input = args[0];
      var init = args[1] || {};
      var url = typeof input === "string" ? input : (input ? input.url : "");
      var method = (init.method || (input ? input.method : null) || "GET").toUpperCase();
      var entry = record({ id: id, type: "fetch", method: method, url: String(url || ""), startedAt: startedAt, pageUrl: location.href, status: "pending" });
      try {
        var response = await originalFetch.apply(window, args);
        entry.status = response.status;
        entry.statusText = response.statusText;
        entry.ok = response.ok;
        entry.responseUrl = response.url;
        entry.durationMs = Date.now() - startedAt;
        entry.responseHeaders = Array.from(response.headers.entries());
        response.clone().text().then(function(text) {
          entry.responseBody = trimBody(text);
          entry.responseBodyTruncated = typeof text === "string" && text.length > 200000;
        }).catch(function(error) { entry.responseBodyError = error ? error.message : String(error); });
        return response;
      } catch (error) {
        entry.error = error ? error.message : String(error);
        entry.durationMs = Date.now() - startedAt;
        throw error;
      }
    };
    wrappedFetch.__piChromeWrapped = true;
    window.fetch = wrappedFetch;
  }
  if (window.XMLHttpRequest && !XMLHttpRequest.prototype.open.__piChromeWrapped) {
    var originalOpen = XMLHttpRequest.prototype.open;
    var originalSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function(method, url) {
      this.__piChromeRequest = { method: String(method || "GET").toUpperCase(), url: String(url || "") };
      return originalOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.open.__piChromeWrapped = true;
    XMLHttpRequest.prototype.send = function(body) {
      var id = "req-" + state.nextRequestId++;
      var startedAt = Date.now();
      var info = this.__piChromeRequest || {};
      var entry = record({ id: id, type: "xhr", method: info.method || "GET", url: info.url || "", startedAt: startedAt, pageUrl: location.href, status: "pending" });
      this.addEventListener("loadend", function() {
        entry.status = this.status;
        entry.statusText = this.statusText;
        entry.responseUrl = this.responseURL;
        entry.durationMs = Date.now() - startedAt;
        try { entry.responseHeadersText = this.getAllResponseHeaders(); } catch (e) {}
        try {
          if (typeof this.responseText === "string") {
            entry.responseBody = trimBody(this.responseText);
            entry.responseBodyTruncated = this.responseText.length > 200000;
          }
        } catch (error) { entry.responseBodyError = error ? error.message : String(error); }
      });
      this.addEventListener("error", function() { entry.error = "XMLHttpRequest error"; entry.durationMs = Date.now() - startedAt; });
      return originalSend.apply(this, arguments);
    };
  }
  state.instrumentationInstalled = true;
}

function probePage() {
  // Sanity probe used by /chrome-doctor. Returns evidence that MAIN-world execution works.
  return {
    arithmetic: 1 + 1,
    location: location.href,
    title: document.title,
    documentReady: document.readyState,
    userAgent: navigator.userAgent.slice(0, 200),
    webdriver: !!navigator.webdriver,
  };
}

// MAIN-world web-storage accessors (feat-storage), run via executeInTab in the resolved tab.
// Each returns location.origin so the SW reports which origin the entries belong to.
function piWebStorageList(store) {
  const s = store === "sessionStorage" ? window.sessionStorage : window.localStorage;
  const entries = [];
  for (let i = 0; i < s.length; i++) {
    const key = s.key(i);
    if (key === null) continue;
    entries.push({ key, value: s.getItem(key) });
  }
  return { origin: location.origin, entries };
}

function piWebStorageGet(store, key) {
  const s = store === "sessionStorage" ? window.sessionStorage : window.localStorage;
  const value = s.getItem(key);
  return { origin: location.origin, key, value, exists: value !== null };
}

function piWebStorageSet(store, key, value) {
  const s = store === "sessionStorage" ? window.sessionStorage : window.localStorage;
  s.setItem(key, String(value));
  return { origin: location.origin, key, ok: true };
}

function piWebStorageDelete(store, key) {
  const s = store === "sessionStorage" ? window.sessionStorage : window.localStorage;
  const existed = s.getItem(key) !== null;
  s.removeItem(key);
  return { origin: location.origin, key, ok: true, existed };
}

function piWebStorageClear(store) {
  const s = store === "sessionStorage" ? window.sessionStorage : window.localStorage;
  const cleared = s.length;
  s.clear();
  return { origin: location.origin, cleared };
}

function resolvePoint(selector, uid, x, y) {
  const element = elementBySelectorOrUid(selector, uid);
  if (element) {
    element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const rect = element.getBoundingClientRect();
    return { element, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, rect };
  }
  if (typeof x !== "number" || typeof y !== "number") throw new Error("Provide selector, uid, or x/y");
  return { element: document.elementFromPoint(x, y), x, y, rect: undefined };
}

async function clickPage(selector, uid, x, y) {
  installPiChromeInstrumentation();
  const before = pageHash();
  const point = resolvePoint(selector, uid, x, y);
  if (!point.element) throw new Error("No element at click point");
  const clickPoint = humanClickPoint(point);
  point.x = clickPoint.x;
  point.y = clickPoint.y;
  point.element = document.elementFromPoint(point.x, point.y) || point.element;
  const visible = isElementVisible(point.element);
  const occluded = occluderAt(point.x, point.y, point.element);
  let defaultPrevented = await humanMoveTo(point.x, point.y);
  const state = getPiChromeState();
  const prevX = state.pointer?.x;
  const prevY = state.pointer?.y;
  defaultPrevented = dispatchPointerLikeEvent(point.element, "pointerdown", point.x, point.y, prevX, prevY, { pressure: 0.5 }) || defaultPrevented;
  defaultPrevented = dispatchPointerLikeEvent(point.element, "mousedown", point.x, point.y, prevX, prevY) || defaultPrevented;
  if (typeof point.element.focus === "function" && /^(A|BUTTON|INPUT|TEXTAREA|SELECT|SUMMARY)$/.test(point.element.tagName)) {
    try { point.element.focus({ preventScroll: true }); } catch { try { point.element.focus(); } catch {} }
  }
  await sleepPage(window.__piChromeHelpers.rand(45, 140));
  defaultPrevented = dispatchPointerLikeEvent(point.element, "pointerup", point.x, point.y, prevX, prevY) || defaultPrevented;
  defaultPrevented = dispatchPointerLikeEvent(point.element, "mouseup", point.x, point.y, prevX, prevY) || defaultPrevented;
  defaultPrevented = dispatchPointerLikeEvent(point.element, "click", point.x, point.y, prevX, prevY) || defaultPrevented;
  state.pointer = { x: point.x, y: point.y, t: performance.now() };
  // Heuristic: if the clicked thing looks like a media play affordance and the page has paused
  // audio/video, the DOM-event click may not unlock autoplay. Surface a warning.
  let autoplayHint;
  const labelRaw = (point.element.getAttribute("aria-label") || point.element.textContent || "").trim();
  const label = labelRaw.toLowerCase();
  if (/^(play|start|begin|next|continue|unmute)/.test(label)) {
    const idleMedia = Array.from(document.querySelectorAll("audio,video")).some((m) => m.paused);
    if (idleMedia) autoplayHint = "This element looks like a media affordance and the page has paused media. DOM-event clicks do not satisfy user-activation gates; audio/video may not start.";
  }
  const pageMutated = pageHash() !== before;
  // Smart-auto retry hint: only set when DOM-event path produced no observable change AND the
  // element looks gated, OR the page just emitted a user-activation rejection. The dispatcher
  // uses this to decide whether to retry with Chrome input.
  let suggestChromeInput = false;
  let suggestReason;
  if (!pageMutated) {
    if (autoplayHint) { suggestChromeInput = true; suggestReason = "play/media affordance + idle media"; }
    else if (/copy(\s|$)|paste|share|download|fullscreen|sign in with|continue with|allow|enable/i.test(label)) {
      suggestChromeInput = true; suggestReason = `label '${labelRaw.slice(0, 40)}' looks gated`;
    } else {
      // Inspect recent console errors for activation-gate rejections.
      const recent = (state.console || []).slice(-8);
      const hit = recent.find((e) => /NotAllowedError|Document is not focused|requires transient activation|gesture is required/.test(
        (e.args || []).map((a) => typeof a === "string" ? a : (a && a.message) || JSON.stringify(a)).join(" ")
      ));
      if (hit) { suggestChromeInput = true; suggestReason = "recent console error indicates user-activation gate"; }
    }
  }
  return {
    x: point.x,
    y: point.y,
    selector,
    uid,
    tag: point.element.tagName,
    label: labelRaw.slice(0, 80) || undefined,
    input: "dom",
    defaultPrevented,
    elementVisible: visible,
    occludedBy: occluded || undefined,
    pageMutated,
    autoplayHint,
    suggestChromeInput: suggestChromeInput || undefined,
    suggestReason,
  };
}

async function hoverPage(selector, uid, x, y) {
  installPiChromeInstrumentation();
  const point = resolvePoint(selector, uid, x, y);
  if (!point.element) throw new Error("No element to hover");
  await humanMoveTo(point.x, point.y);
  const state = getPiChromeState();
  const prevX = state.pointer?.x, prevY = state.pointer?.y;
  let defaultPrevented = false;
  for (const type of ["pointerover", "mouseover", "pointerenter", "mouseenter"]) {
    defaultPrevented = dispatchPointerLikeEvent(point.element, type, point.x, point.y, prevX, prevY) || defaultPrevented;
  }
  // Small dwell so hover-intent handlers fire.
  await sleepPage(window.__piChromeHelpers.rand(80, 220));
  return { x: point.x, y: point.y, selector, uid, tag: point.element.tagName, defaultPrevented, input: "dom" };
}

async function dragPage(fromUid, fromSelector, fromX, fromY, toUid, toSelector, toX, toY, steps) {
  installPiChromeInstrumentation();
  const before = pageHash();
  const from = resolvePoint(fromSelector, fromUid, fromX, fromY);
  const to = resolvePoint(toSelector, toUid, toX, toY);
  if (!from.element) throw new Error("Drag source element not found");
  if (!to.element) throw new Error("Drag target element not found");
  // Move to source.
  await humanMoveTo(from.x, from.y);
  const state = getPiChromeState();
  let prevX = state.pointer?.x, prevY = state.pointer?.y;
  // Build a shared DataTransfer so HTML5 drag-and-drop handlers can populate / read it.
  const dt = new DataTransfer();
  const dragInit = (type, target, x, y) => {
    const ev = new DragEvent(type, {
      bubbles: true, cancelable: true, composed: true,
      clientX: x, clientY: y,
      screenX: x + (window.screenX || 0), screenY: y + (window.screenY || 0),
      button: 0, buttons: 1, view: window,
      dataTransfer: dt,
    });
    target.dispatchEvent(ev);
    return ev;
  };
  dispatchPointerLikeEvent(from.element, "pointerover", from.x, from.y, prevX, prevY);
  dispatchPointerLikeEvent(from.element, "pointerdown", from.x, from.y, prevX, prevY, { pressure: 0.5 });
  dispatchPointerLikeEvent(from.element, "mousedown", from.x, from.y, prevX, prevY);
  await sleepPage(window.__piChromeHelpers.rand(40, 110));
  dragInit("dragstart", from.element, from.x, from.y);
  dragInit("drag", from.element, from.x, from.y);
  let lastOver = from.element;
  const n = steps || 18;
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    const ease = t * t * (3 - 2 * t);
    const wobble = Math.sin(t * Math.PI) * 6;
    const x = from.x + (to.x - from.x) * ease + window.__piChromeHelpers.rand(-wobble, wobble);
    const y = from.y + (to.y - from.y) * ease + window.__piChromeHelpers.rand(-wobble, wobble);
    const overEl = document.elementFromPoint(x, y) || to.element;
    dispatchPointerLikeEvent(overEl, "pointermove", x, y, prevX, prevY);
    dispatchPointerLikeEvent(overEl, "mousemove", x, y, prevX, prevY);
    if (overEl !== lastOver) {
      dragInit("dragleave", lastOver, x, y);
      dragInit("dragenter", overEl, x, y);
      lastOver = overEl;
    }
    dragInit("dragover", overEl, x, y);
    dragInit("drag", from.element, x, y);
    prevX = x; prevY = y;
    await sleepPage(window.__piChromeHelpers.rand(8, 26));
  }
  dispatchPointerLikeEvent(to.element, "pointerover", to.x, to.y, prevX, prevY);
  dispatchPointerLikeEvent(to.element, "mouseover", to.x, to.y, prevX, prevY);
  dragInit("drop", to.element, to.x, to.y);
  dragInit("dragend", from.element, to.x, to.y);
  dispatchPointerLikeEvent(to.element, "pointerup", to.x, to.y, prevX, prevY);
  dispatchPointerLikeEvent(to.element, "mouseup", to.x, to.y, prevX, prevY);
  state.pointer = { x: to.x, y: to.y, t: performance.now() };
  return {
    from: { x: from.x, y: from.y },
    to: { x: to.x, y: to.y },
    steps: n,
    pageMutated: pageHash() !== before,
    note: "DOM-event drag with HTML5 DragEvent + shared DataTransfer.",
  };
}

async function scrollPage(selector, uid, deltaY, deltaX, steps) {
  installPiChromeInstrumentation();
  const before = pageHash();
  let target;
  if (selector || uid) {
    target = elementBySelectorOrUid(selector, uid);
  } else {
    target = document.scrollingElement || document.documentElement || document.body;
  }
  if (!target) throw new Error("No scroll target");
  const rect = target.getBoundingClientRect ? target.getBoundingClientRect() : { left: 0, top: 0, width: innerWidth, height: innerHeight };
  const cx = Math.max(0, Math.min(innerWidth - 1, rect.left + Math.min(rect.width, innerWidth) / 2));
  const cy = Math.max(0, Math.min(innerHeight - 1, rect.top + Math.min(rect.height, innerHeight) / 2));
  const n = Math.max(3, Math.min(40, steps || Math.max(3, Math.ceil(Math.abs(deltaY || 0) / 100))));
  // Front-loaded wheel deltas, momentum-style.
  const totalY = deltaY || 0;
  const totalX = deltaX || 0;
  const weights = [];
  for (let i = 1; i <= n; i++) weights.push(1 / i);
  const sumW = weights.reduce((a, b) => a + b, 0);
  let movedY = 0, movedX = 0;
  for (let i = 0; i < n; i++) {
    const dy = totalY * (weights[i] / sumW);
    const dx = totalX * (weights[i] / sumW);
    const ev = new WheelEvent("wheel", {
      bubbles: true, cancelable: true, composed: true, view: window,
      clientX: cx, clientY: cy,
      deltaX: dx, deltaY: dy, deltaMode: 0,
    });
    target.dispatchEvent(ev);
    if (!ev.defaultPrevented) {
      // Apply scroll ourselves; mirrors what the browser would do.
      if (target === document.scrollingElement || target === document.documentElement || target === document.body) {
        window.scrollBy({ left: dx, top: dy, behavior: "instant" });
      } else {
        target.scrollTop += dy;
        target.scrollLeft += dx;
      }
    }
    movedY += dy; movedX += dx;
    await sleepPage(window.__piChromeHelpers.rand(12, 28));
  }
  return {
    deltaX: movedX, deltaY: movedY, steps: n,
    scrollTop: target.scrollTop, scrollLeft: target.scrollLeft,
    pageMutated: pageHash() !== before,
    input: "dom",
  };
}

function uploadFiles(selector, uid, files) {
  installPiChromeInstrumentation();
  const element = elementBySelectorOrUid(selector, uid);
  if (!element || element.tagName !== "INPUT" || element.type !== "file") {
    throw new Error("Target must be <input type=file>");
  }
  const dt = new DataTransfer();
  for (const f of files) {
    const bytes = Uint8Array.from(atob(f.base64 || ""), (c) => c.charCodeAt(0));
    dt.items.add(new File([bytes], f.name, { type: f.type || "application/octet-stream" }));
  }
  element.files = dt.files;
  element.dispatchEvent(new Event("input", { bubbles: true }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
  return { uploaded: files.map((f) => ({ name: f.name, type: f.type, size: (f.base64 || "").length })) };
}

function dispatchInputEvents(element, data, inputType = "insertText") {
  element.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType, data }));
  element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType, data }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

function setNativeValue(element, value) {
  const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
  if (descriptor?.set) descriptor.set.call(element, value);
  else element.value = value;
}

function printableKeyCode(ch) {
  return ch.length === 1 ? usKeyLayoutForChar(ch).keyCode : 0;
}

function dispatchKeyEvent(element, type, key, mods = {}) {
  const SPECIAL = { Enter: 13, Tab: 9, Backspace: 8, Delete: 46, Escape: 27,
    ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, " ": 32, Shift: 16, Control: 17, Alt: 18, Meta: 91 };
  const code = key.length === 1 ? usKeyLayoutForChar(key).code : (key === " " ? "Space" : key);
  const keyCode = key.length === 1 ? printableKeyCode(key) : (SPECIAL[key] ?? 0);
  const ev = new KeyboardEvent(type, {
    key,
    code,
    keyCode,
    which: keyCode,
    charCode: type === "keypress" && key.length === 1 ? key.charCodeAt(0) : 0,
    shiftKey: !!mods.shiftKey,
    ctrlKey: !!mods.ctrlKey,
    altKey: !!mods.altKey,
    metaKey: !!mods.metaKey,
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
  });
  element.dispatchEvent(ev);
  return ev;
}

async function typeCharacter(element, ch) {
  const needShift = ch.length === 1 && (/^[A-Z]$/.test(ch) || "~!@#$%^&*()_+{}|:\"<>?".includes(ch));
  if (needShift) {
    dispatchKeyEvent(element, "keydown", "Shift", { shiftKey: true });
    await sleepPage(window.__piChromeHelpers.rand(8, 24));
  }
  const mods = { shiftKey: needShift };
  const down = dispatchKeyEvent(element, "keydown", ch, mods);
  if (down.defaultPrevented) {
    if (needShift) dispatchKeyEvent(element, "keyup", "Shift", { shiftKey: false });
    return { defaultPrevented: true };
  }
  if (ch.length === 1) dispatchKeyEvent(element, "keypress", ch, mods);

  if (element.isContentEditable) {
    // execCommand("insertText") fires its own beforeinput + input. Don't double-dispatch.
    document.execCommand("insertText", false, ch);
  } else if ("value" in element) {
    const start = element.selectionStart ?? element.value.length;
    const end = element.selectionEnd ?? element.value.length;
    const next = element.value.slice(0, start) + ch + element.value.slice(end);
    const before = new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertText", data: ch });
    element.dispatchEvent(before);
    if (!before.defaultPrevented) {
      setNativeValue(element, next);
      try { element.selectionStart = element.selectionEnd = start + ch.length; } catch {}
      element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: ch }));
    }
  } else {
    throw new Error("Focused element is not text-editable");
  }

  await sleepPage(window.__piChromeHelpers.rand(25, 95));
  dispatchKeyEvent(element, "keyup", ch, mods);
  if (needShift) {
    await sleepPage(window.__piChromeHelpers.rand(5, 18));
    dispatchKeyEvent(element, "keyup", "Shift", { shiftKey: false });
  }
  await sleepPage(window.__piChromeHelpers.rand(35, 140));
  return { defaultPrevented: false };
}

async function typeIntoPage(selector, uid, text, pressEnter) {
  installPiChromeInstrumentation();
  const before = pageHash();
  let element = elementBySelectorOrUid(selector, uid) || document.activeElement;
  if (!element) throw new Error(selector || uid ? `No element for ${selector || uid}` : "No active element");
  const initialValue = "value" in element ? element.value : (element.isContentEditable ? element.textContent : null);
  element.focus();
  if (!(element.isContentEditable || "value" in element)) throw new Error("Focused element is not text-editable");
  for (const ch of Array.from(text)) await window.__piChromeHelpers.typeCharacter(element, ch);
  if (pressEnter) await pressKeyInPage("Enter");
  const finalValue = "value" in element ? element.value : element.textContent;
  const valueMatches = "value" in element ? element.value.includes(text) : (element.textContent || "").includes(text);
  const pageMutated = pageHash() !== before;
  // Smart-auto retry hint when typing didn't land at all (e.g., editor blocks DOM-event input).
  let suggestChromeInput = false, suggestReason;
  if (text.length > 0 && initialValue === finalValue) {
    suggestChromeInput = true;
    suggestReason = "value did not change — editor likely rejects DOM-event input";
  }
  return {
    selector, uid, length: text.length, pressEnter,
    input: "dom",
    valueMatches,
    pageMutated,
    suggestChromeInput: suggestChromeInput || undefined,
    suggestReason,
  };
}

async function fillPage(selector, uid, text, submit) {
  installPiChromeInstrumentation();
  const before = pageHash();
  let element = elementBySelectorOrUid(selector, uid) || document.activeElement;
  if (!element) throw new Error(selector || uid ? `No element for ${selector || uid}` : "No active element");
  element.focus();
  if (element.isContentEditable) {
    element.textContent = "";
    document.execCommand("insertText", false, text);
  } else if ("value" in element) {
    setNativeValue(element, text);
    const length = String(text).length;
    try { element.selectionStart = element.selectionEnd = length; } catch {}
    dispatchInputEvents(element, text, "insertReplacementText");
  } else {
    throw new Error("Focused element is not text-editable");
  }
  if (submit) await pressKeyInPage("Enter");
  return {
    selector, uid, length: String(text).length, submit,
    input: "dom",
    valueMatches: "value" in element ? element.value === String(text) : undefined,
    pageMutated: pageHash() !== before,
  };
}

async function pressKeyInPage(key) {
  const normalized = normalizeKey(key);
  const target = document.activeElement || document.body;
  const before = pageHash();
  const down = dispatchKeyEvent(target, "keydown", normalized);
  if (normalized.length === 1) dispatchKeyEvent(target, "keypress", normalized);
  // Character insertion for printable keys when focus is in an editable.
  if (normalized.length === 1 && !down.defaultPrevented && (target.isContentEditable || ("value" in target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")))) {
    if (target.isContentEditable) {
      const bi = new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertText", data: normalized });
      target.dispatchEvent(bi);
      if (!bi.defaultPrevented) {
        document.execCommand("insertText", false, normalized);
        target.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: normalized }));
      }
    } else {
      const start = target.selectionStart ?? target.value.length;
      const end = target.selectionEnd ?? target.value.length;
      const bi = new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertText", data: normalized });
      target.dispatchEvent(bi);
      if (!bi.defaultPrevented) {
        setNativeValue(target, target.value.slice(0, start) + normalized + target.value.slice(end));
        try { target.selectionStart = target.selectionEnd = start + 1; } catch {}
        target.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: normalized }));
      }
    }
  } else if (normalized === "Backspace" && "value" in target) {
    const start = target.selectionStart ?? target.value.length;
    const end = target.selectionEnd ?? target.value.length;
    if (start > 0 || end > start) {
      const from = start === end ? start - 1 : start;
      const bi = new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "deleteContentBackward" });
      target.dispatchEvent(bi);
      if (!bi.defaultPrevented) {
        setNativeValue(target, target.value.slice(0, from) + target.value.slice(end));
        try { target.selectionStart = target.selectionEnd = from; } catch {}
        target.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
      }
    }
  }
  await sleepPage(window.__piChromeHelpers.rand(25, 95));
  const up = dispatchKeyEvent(target, "keyup", normalized);
  if (normalized === "Enter") {
    const form = target.closest?.("form");
    if (form) form.requestSubmit?.();
  }
  return {
    key: normalized,
    input: "dom",
    defaultPrevented: down.defaultPrevented || up.defaultPrevented,
    pageMutated: pageHash() !== before,
  };
}

function listConsoleMessages(clear) {
  window.__piChromeHelpers.installPiChromeInstrumentation();
  const state = window.__piChromeHelpers.getPiChromeState();
  const messages = state.console.slice();
  if (clear) state.console = [];
  return { messages, count: messages.length };
}

function listNetworkRequests(includePreservedRequests, clear) {
  window.__piChromeHelpers.installPiChromeInstrumentation();
  const state = window.__piChromeHelpers.getPiChromeState();
  const currentUrl = location.href;
  const requests = state.network
    .filter((request) => includePreservedRequests || request.pageUrl === currentUrl)
    .map(({ responseBody, ...summary }) => ({ ...summary, hasResponseBody: responseBody !== undefined }));
  if (clear) state.network = [];
  return {
    requests,
    count: requests.length,
    note: "In-page fetch/XHR capture. For document/static requests, enable chrome_network_capture (CDP Network domain) and read the returned cdpEntries.",
  };
}

function getNetworkRequest(requestId) {
  window.__piChromeHelpers.installPiChromeInstrumentation();
  const request = window.__piChromeHelpers.getPiChromeState().network.find((entry) => entry.id === requestId);
  if (!request) throw new Error(`No network request with id ${requestId}`);
  return request;
}

// =================== chrome_downloads (feat-downloads) ===================
// Browser-global download tracking: chrome.downloads.search + onChanged. The final `filename` is
// the resolved absolute filesystem path (Chrome rewrites it on auto-rename), which is what makes
// a 'click Export CSV' workflow observable to the agent.
function summarizeDownload(item) {
  return {
    id: item.id,
    finalPath: item.filename || null,
    url: item.url || null,
    state: item.state || "in_progress",
    mime: item.mime || null,
    bytesReceived: typeof item.bytesReceived === "number" ? item.bytesReceived : null,
    totalBytes: typeof item.totalBytes === "number" ? item.totalBytes : null,
    error: item.error || null,
    danger: item.danger || null,
    startedAt: item.startTime || null,
    endedAt: item.endTime || null,
    exists: typeof item.exists === "boolean" ? item.exists : null,
  };
}

function downloadsSearchQuery(params) {
  const query = {};
  if (params.id !== undefined) query.id = Number(params.id);
  if (params.filenameRegex) query.filenameRegex = params.filenameRegex;
  if (params.urlRegex) query.urlRegex = params.urlRegex;
  if (params.state) query.state = params.state;
  if (typeof params.limit === "number" && params.limit > 0) query.limit = params.limit;
  return query;
}

function downloadMatches(params, item, initialIds) {
  if (params.id !== undefined && item.id !== Number(params.id)) return false;
  if (params.filenameRegex) {
    try { if (!new RegExp(params.filenameRegex).test(item.filename || "")) return false; }
    catch { return false; }
  }
  if (params.urlRegex) {
    try { if (!new RegExp(params.urlRegex).test(item.url || "")) return false; }
    catch { return false; }
  }
  if (params.onlyNew === true && initialIds && initialIds.has(item.id)) return false;
  return true;
}

async function listDownloads(params) {
  const items = await chrome.downloads.search(downloadsSearchQuery(params));
  const limit = typeof params.limit === "number" && params.limit > 0 ? Math.min(params.limit, 200) : 50;
  const sorted = [...items].sort((a, b) => (b.startTime || "").localeCompare(a.startTime || ""));
  const active = sorted.filter((item) => item.state === "in_progress");
  return {
    downloads: sorted.slice(0, limit).map(summarizeDownload),
    count: items.length,
    inProgress: active.length,
  };
}

async function waitForDownload(params) {
  const timeoutMs = Math.min(Math.max(Number(params.timeoutMs) || DOWNLOAD_WAIT_DEFAULT_MS, 1000), DOWNLOAD_WAIT_MAX_MS);
  const started = Date.now();
  const initialIds = new Set((await chrome.downloads.search({}).catch(() => [])).map((item) => item.id));
  const settled = (item) => item.state === "complete" || item.state === "interrupted";
  // Suppress the download shelf for non-focus runs so a headless-ish session does not poke a
  // visible download bar; best-effort.
  if (params.foreground !== true) {
    try { await chrome.downloads.setShelfBehavior({ behavior: "suppress" }); } catch {}
  }
  return new Promise((resolve, reject) => {
    let finished = false;
    let timer = null;
    let poller = null;
    const cleanup = () => {
      clearTimeout(timer);
      clearInterval(poller);
      if (chrome.downloads.onChanged) chrome.downloads.onChanged.removeListener(check);
    };
    const check = async () => {
      if (finished) return;
      let items = [];
      try { items = await chrome.downloads.search({}); } catch { return; }
      const done = items.filter((item) => downloadMatches(params, item, initialIds) && settled(item));
      if (!done.length) return;
      finished = true;
      cleanup();
      resolve({
        downloads: done.map(summarizeDownload),
        elapsedMs: Date.now() - started,
        newDownload: done.some((item) => !initialIds.has(item.id)),
      });
    };
    timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(new Error(`downloads.wait timed out after ${timeoutMs}ms; no matching download settled`));
    }, timeoutMs);
    // Poll (keeps the MV3 worker alive during long waits) + onChanged for prompt completion.
    poller = setInterval(() => void check(), 500);
    if (chrome.downloads.onChanged) chrome.downloads.onChanged.addListener(check);
    void check();
  });
}

async function clearDownloads(params) {
  const items = await chrome.downloads.search(downloadsSearchQuery(params));
  let removed = 0;
  let removedFiles = 0;
  for (const item of items) {
    if (params.removeFiles === true) {
      try { await chrome.downloads.removeFile(item.id); removedFiles++; } catch {}
    }
    try { await chrome.downloads.erase(item.id); removed++; } catch {}
  }
  return { removed, removedFiles, matched: items.length };
}

// =================== chrome_dialog (feat-dialog) ===================
// Handles a JavaScript dialog (alert/confirm/prompt/beforeunload) surfaced by the Page domain of
// the attached debugger. The global onEvent listener records every dialog opening; this resolves
// the recorded entry when one already matches, otherwise arms a waiter for the next event.
async function handleDialogCommand(params) {
  const tab = await getTabByParams(params);
  if (params.foreground) await bringToFront(tab, params.focusWindow);
  await attachDebugger(tab.id);
  try { await cdp(tab.id, "Page.enable"); } catch {}
  const wantedType = params.type && params.type !== "any" ? String(params.type) : null;
  const timeoutMs = Math.min(Math.max(Number(params.timeoutMs) || 10000, 1000), 60000);
  const matches = (info) => info && info.tabId === tab.id && (!wantedType || info.dialogType === wantedType);

  const existing = Array.from(pendingDialogs.values()).find(matches);
  if (existing) {
    pendingDialogs.delete(tab.id);
    return handleDialogNow(tab.id, existing, params);
  }

  return new Promise((resolve, reject) => {
    let finished = false;
    let cleanup = () => {
      clearTimeout(timer);
      dialogWaiters.delete(tab.id);
      if (chrome.debugger.onEvent) chrome.debugger.onEvent.removeListener(listener);
    };
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(new Error(`chrome_dialog: no ${params.type || "any"} dialog appeared in tab ${tab.id} within ${timeoutMs}ms`));
    }, timeoutMs);
    const listener = (source, method, eventParams) => {
      if (source.tabId !== tab.id || method !== "Page.javascriptDialogOpening") return;
      const info = pendingDialogs.get(tab.id);
      if (!matches(info)) return;
      finished = true;
      pendingDialogs.delete(tab.id);
      cleanup();
      void handleDialogNow(tab.id, info, params).then(resolve, reject);
    };
    dialogWaiters.add(tab.id);
    // Re-check after arming in case a dialog opened between the first scan and listener install.
    const late = Array.from(pendingDialogs.values()).find(matches);
    if (late) {
      pendingDialogs.delete(tab.id);
      cleanup();
      void handleDialogNow(tab.id, late, params).then(resolve, reject);
      return;
    }
    if (chrome.debugger.onEvent) chrome.debugger.onEvent.addListener(listener);
    // Blind-handle fallback: if the dialog was already open when the debugger attached, Chrome may
    // not re-report it as an event. Probe once with Page.handleJavaScriptDialog after a short
    // grace; it errors harmlessly when no dialog is showing, and we keep waiting for events.
    const probeTimer = setTimeout(() => {
      if (finished) return;
      void cdp(tab.id, "Page.handleJavaScriptDialog", { accept: params.accept !== false, ...(params.promptText !== undefined && params.accept !== false ? { promptText: String(params.promptText) } : {}) })
        .then(() => {
          if (finished) return;
          finished = true;
          cleanup();
          resolve({
            handled: true,
            dialogType: params.type && params.type !== "any" ? params.type : "unknown",
            message: "(dialog already open when the debugger attached)",
            url: "",
            defaultPrompt: "",
            accept: params.accept !== false,
            promptText: params.promptText !== undefined ? String(params.promptText) : null,
            source: "blind-handle",
          });
        })
        .catch(() => { /* no dialog showing — keep waiting */ });
    }, 1500);
    const originalCleanup = cleanup;
    cleanup = () => {
      clearTimeout(probeTimer);
      originalCleanup();
    };
  });
}

async function handleDialogNow(tabId, info, params) {
  const accept = params.accept !== false; // default: accept (OK)
  const promptText = accept && params.promptText !== undefined ? String(params.promptText) : undefined;
  const commandParams = { accept };
  if (promptText !== undefined) commandParams.promptText = promptText;
  await cdp(tabId, "Page.handleJavaScriptDialog", commandParams);
  return {
    handled: true,
    dialogType: info.dialogType,
    message: info.message,
    url: info.url,
    defaultPrompt: info.defaultPrompt,
    accept,
    promptText: promptText ?? null,
  };
}

// =================== chrome_emulate (feat-emulate) ===================
// Device metrics / UA / touch emulation via CDP Emulation.* on the session automation tab.
// Emulation overrides live on the CDP target, so after `set` we register MODE_EMULATE (extends
// the attach keepalive + persists intent + re-applies on re-attach) and remember the state so
// `clear` (or a re-attach) can reset it. Extracted apply/clear helpers are the re-apply hooks.
//
// P0 extension (TOOL_CONTRACTS §5.6): locale / timezone / geolocation / idle overrides ride the
// same `page.emulate` wire kind and the same emulatedTabs record (as `env`), so `clear` resets
// the whole emulation surface. Media-feature emulation (chrome_emulate_media) is a sibling
// handler on the same kind, dispatched by `emulationScope:"media"` (host sets it).
async function chromeEmulate(params) {
  const tab = await getTabByParams(params);
  await attachDebugger(tab.id);
  if (params.emulationScope === "media") return chromeEmulateMedia(params, tab);
  if (params.action === "clear") {
    await clearEmulationOverrides(tab.id, params);
    await clearEnvOverrides(tab.id);
    const record = emulatedTabs.get(tab.id);
    if (record) delete record.env;
    if (record && !record.media && record.cpuThrottleRate === undefined) emulatedTabs.delete(tab.id);
    unregisterMode(tab.id, MODE_EMULATE);
    return { action: "clear", cleared: true };
  }
  const width = Math.max(200, Math.round(Number(params.width) || 1280));
  const height = Math.max(200, Math.round(Number(params.height) || 800));
  const deviceScaleFactor = Math.max(0.5, Number(params.deviceScaleFactor) || 1);
  const mobile = params.mobile === true;
  // Touch emulation is ON by default when setting metrics: the touch benchmark requires real
  // TouchEvents, which the renderer only synthesizes while touch emulation is enabled.
  const touch = params.touch !== false;
  const overrides = {
    width, height, deviceScaleFactor, mobile, touch,
    ua: params.ua ? String(params.ua) : null,
    platform: params.platform ? String(params.platform) : null,
    acceptLanguage: params.acceptLanguage ? String(params.acceptLanguage) : null,
  };
  const env = envOverridesFromParams(params);
  if (env) overrides.env = env;
  await applyEmulationOverrides(tab.id, overrides);
  const record = emulatedTabs.get(tab.id) || {};
  Object.assign(record, overrides);
  emulatedTabs.set(tab.id, record);
  registerMode(tab.id, MODE_EMULATE);
  return {
    action: "set", width, height, deviceScaleFactor, mobile, touch,
    ua: params.ua ? String(params.ua) : null,
    overrides: env || null,
  };
}

// Extract the env-override slice (locale/timezone/geolocation/idle) from page.emulate params,
// or null when none of the keys are present. Shared by chromeEmulate set and its re-apply path.
function envOverridesFromParams(params) {
  const env = {};
  if (params.locale !== undefined && params.locale !== null && params.locale !== "") env.locale = String(params.locale);
  if (params.timezoneId !== undefined && params.timezoneId !== null && params.timezoneId !== "") env.timezoneId = String(params.timezoneId);
  if (params.geolocation && typeof params.geolocation === "object") {
    const lat = Number(params.geolocation.latitude);
    const lon = Number(params.geolocation.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      env.geolocation = { latitude: lat, longitude: lon, accuracy: Number(params.geolocation.accuracy) || 0 };
    }
  }
  if (params.idle && typeof params.idle === "object") {
    if (typeof params.idle.isUserActive === "boolean" && typeof params.idle.isScreenUnlocked === "boolean") {
      env.idle = { isUserActive: params.idle.isUserActive, isScreenUnlocked: params.idle.isScreenUnlocked };
    }
  }
  return Object.keys(env).length ? env : null;
}

// Apply a full emulation override snapshot (used by chromeEmulate set AND the M0 re-apply hook).
// The snapshot may carry the media slice + env overrides; apply those too so a re-attach restores
// the entire emulation surface in one pass.
async function applyEmulationOverrides(tabId, o) {
  if (!o || typeof o !== "object") return;
  await cdp(tabId, "Emulation.setDeviceMetricsOverride", {
    width: o.width || 1280, height: o.height || 800,
    deviceScaleFactor: o.deviceScaleFactor || 1, mobile: o.mobile === true,
    screenWidth: o.width || 1280, screenHeight: o.height || 800,
    positionX: 0, positionY: 0,
  });
  if (o.ua) {
    await cdp(tabId, "Emulation.setUserAgentOverride", {
      userAgent: String(o.ua),
      ...(o.platform ? { platform: String(o.platform) } : {}),
      ...(o.acceptLanguage ? { acceptLanguage: String(o.acceptLanguage) } : {}),
    });
    await cdp(tabId, "Network.setUserAgentOverride", { userAgent: String(o.ua) }).catch(() => undefined);
  }
  await cdp(tabId, "Emulation.setTouchEmulationEnabled", { enabled: o.touch !== false, maxTouchPoints: o.touch !== false ? 5 : 1 });
  if (o.media && typeof o.media === "object") {
    await applyMediaOverrides(tabId, o.media, o.cpuThrottleRate);
  }
  if (o.env && typeof o.env === "object") {
    await applyEnvOverrides(tabId, o.env);
  }
}

// Reset emulation overrides. Preserves the legacy chromeEmulate clear semantics: a `ua` passed
// alongside clear re-applies a UA override after metrics are reset. Media/env overrides are NOT
// reset here — chrome_emulate_media has its own action=clear and env clears on chrome_emulate
// clear (they live on the same record).
async function clearEmulationOverrides(tabId, params) {
  await cdp(tabId, "Emulation.clearDeviceMetricsOverride").catch(() => undefined);
  await cdp(tabId, "Emulation.setTouchEmulationEnabled", { enabled: false }).catch(() => undefined);
  if (params && params.ua) {
    try {
      await cdp(tabId, "Emulation.setUserAgentOverride", { userAgent: String(params.ua) });
      await cdp(tabId, "Network.setUserAgentOverride", { userAgent: String(params.ua) }).catch(() => undefined);
    } catch {}
  }
}

// =================== chrome_emulate_media (P0, TOOL_CONTRACTS §5.5) ===================
// Media-feature emulation (prefers-color-scheme / reduced-motion / forced-colors / contrast /
// print / vision deficiency / auto-dark / focus) plus CPU throttling. Lives on the shared
// `page.emulate` wire kind (emulationScope:"media") and the shared emulatedTabs record; CDP
// Emulation.setCPUThrottlingRate is version-dependent so it degrades to a no-op when absent.
const MEDIA_FEATURE_KEYS = ["colorScheme", "reducedMotion", "forcedColors", "prefersContrast", "prefersReducedData"];
const VISION_DEFICIENCY_VALUES = new Set(["none", "achromatopsia", "blurredVision", "deuteranopia", "protanopia", "tritanopia"]);

async function chromeEmulateMedia(params, tab) {
  const tabId = tab.id;
  if (params.action === "clear") {
    await clearMediaOverrides(tabId);
    const record = emulatedTabs.get(tabId);
    if (record) {
      delete record.media;
      delete record.cpuThrottleRate;
      if (!record.width && !record.env) emulatedTabs.delete(tabId);
    }
    unregisterMode(tabId, MODE_MEDIA);
    return { action: "clear", media: {}, cpuThrottleRate: null, cleared: true };
  }
  const media = {};
  for (const key of MEDIA_FEATURE_KEYS) {
    if (params[key] !== undefined && params[key] !== null) media[key] = String(params[key]);
  }
  if (params.print === "emulate" || params.print === "no-override") media.print = String(params.print);
  if (params.visionDeficiency && VISION_DEFICIENCY_VALUES.has(String(params.visionDeficiency)) && String(params.visionDeficiency) !== "none") {
    media.visionDeficiency = String(params.visionDeficiency);
  }
  if (params.focusEmulation !== undefined) media.focusEmulation = params.focusEmulation === true;
  if (params.autoDarkMode !== undefined) media.autoDarkMode = params.autoDarkMode === true;
  const cpuThrottleRate = typeof params.cpuThrottleRate === "number" ? params.cpuThrottleRate : undefined;
  const record = emulatedTabs.get(tabId) || {};
  if (Object.keys(media).length) record.media = media;
  else delete record.media;
  if (cpuThrottleRate !== undefined) record.cpuThrottleRate = cpuThrottleRate;
  emulatedTabs.set(tabId, record);
  await applyMediaOverrides(tabId, media, cpuThrottleRate);
  registerMode(tabId, MODE_MEDIA);
  return { action: "set", media, cpuThrottleRate: cpuThrottleRate ?? null };
}

// Apply a media-feature snapshot (chrome_emulate_media set + MODE_MEDIA re-apply). Emulation.setEmulatedMedia
// always carries the full feature list, so clearing one key means re-sending the remaining set.
async function applyMediaOverrides(tabId, media, cpuThrottleRate) {
  if (!media || typeof media !== "object") media = {};
  const features = [];
  for (const key of MEDIA_FEATURE_KEYS) {
    if (media[key] && media[key] !== "no-preference") features.push({ name: key, value: String(media[key]) });
  }
  if (media.print === "emulate") features.push({ name: "print", value: "" });
  await cdp(tabId, "Emulation.setEmulatedMedia", { features }).catch(() => undefined);
  if (typeof media.autoDarkMode === "boolean") {
    await cdp(tabId, "Emulation.setAutoDarkModeOverride", { enabled: media.autoDarkMode }).catch(() => undefined);
  }
  if (typeof media.focusEmulation === "boolean") {
    await cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: media.focusEmulation }).catch(() => undefined);
  }
  if (media.visionDeficiency && VISION_DEFICIENCY_VALUES.has(String(media.visionDeficiency))) {
    await cdp(tabId, "Emulation.setEmulatedVisionDeficiency", { type: String(media.visionDeficiency) }).catch(() => undefined);
  }
  if (typeof cpuThrottleRate === "number" && cpuThrottleRate >= 1) {
    await cdp(tabId, "Emulation.setCPUThrottlingRate", { rate: cpuThrottleRate }).catch(() => undefined);
  }
}

async function clearMediaOverrides(tabId) {
  await cdp(tabId, "Emulation.setEmulatedMedia", { features: [] }).catch(() => undefined);
  await cdp(tabId, "Emulation.setAutoDarkModeOverride", { enabled: false }).catch(() => undefined);
  await cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: false }).catch(() => undefined);
  await cdp(tabId, "Emulation.setEmulatedVisionDeficiency", { type: "none" }).catch(() => undefined);
  await cdp(tabId, "Emulation.setCPUThrottlingRate", { rate: 1 }).catch(() => undefined);
}

// =================== env overrides (chrome_emulate P0 extension) ===================
// locale / timezone / geolocation / idle ride Emulation.* and die with the attach, so the SW
// stores them in the emulatedTabs record and re-applies them on re-attach (MODE_EMULATE).
// Emulation.setIdleOverride is version-dependent — degrade to a no-op when the target lacks it.
async function applyEnvOverrides(tabId, env) {
  if (!env || typeof env !== "object") return;
  if (typeof env.locale === "string" && env.locale) {
    await cdp(tabId, "Emulation.setLocaleOverride", { locale: env.locale }).catch(() => undefined);
  }
  if (typeof env.timezoneId === "string" && env.timezoneId) {
    await cdp(tabId, "Emulation.setTimezoneOverride", { timezoneId: env.timezoneId }).catch(() => undefined);
  }
  if (env.geolocation && typeof env.geolocation === "object") {
    await cdp(tabId, "Emulation.setGeolocationOverride", {
      latitude: Number(env.geolocation.latitude) || 0,
      longitude: Number(env.geolocation.longitude) || 0,
      accuracy: Number(env.geolocation.accuracy) || 0,
    }).catch(() => undefined);
  }
  if (env.idle && typeof env.idle === "object") {
    await cdp(tabId, "Emulation.setIdleOverride", {
      isUserActive: env.idle.isUserActive === true,
      isScreenUnlocked: env.idle.isScreenUnlocked === true,
    }).catch(() => undefined);
  }
}

async function clearEnvOverrides(tabId) {
  await cdp(tabId, "Emulation.setLocaleOverride", { locale: "" }).catch(() => undefined);
  await cdp(tabId, "Emulation.setTimezoneOverride", { timezoneId: "" }).catch(() => undefined);
  await cdp(tabId, "Emulation.clearGeolocationOverride", {}).catch(() => undefined);
  await cdp(tabId, "Emulation.clearIdleOverride", {}).catch(() => undefined);
}

// =================== chrome_storage (feat-storage) ===================
// Cookie / web-storage / IndexedDB read-write plus auth-state detection. Wire action
// "storage.op" carries kind (cookies|localStorage|sessionStorage|indexedDB) and action
// (get|set|delete|clear|summary). Every response includes a compact `summary` whose values are
// always redacted; only `get` returns the raw values (unless redact=true suppresses them).
async function chromeStorage(params) {
  const kind = String(params.kind || "cookies");
  const action = String(params.action || "get");
  if (kind === "cookies") return cookieStorage(action, params);
  if (kind === "localStorage" || kind === "sessionStorage") return webStorageOperation(kind, action, params);
  if (kind === "indexedDB") return indexedDBOperation(action, params);
  throw new Error(`chrome_storage: unknown kind '${kind}' (use cookies, localStorage, sessionStorage, or indexedDB)`);
}

// Cookies are browser-global (no tab resolution), so cookie ops never create or touch a tab.
async function cookieStorage(action, params) {
  if (!chrome.cookies) throw new Error("chrome_storage: chrome.cookies API unavailable; reload the extension after granting the cookies permission");
  const filter = {};
  if (params.url !== undefined) filter.url = String(params.url);
  if (params.domain !== undefined) filter.domain = String(params.domain);
  if (params.name !== undefined) filter.name = String(params.name);
  const all = await chrome.cookies.getAll(filter);
  const cookieRecord = (c) => ({
    name: c.name, value: c.value, domain: c.domain, path: c.path,
    secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite,
    session: c.session, expirationDate: c.expirationDate, storeId: c.storeId,
  });
  if (action === "get") {
    const cookies = all.map(cookieRecord);
    return { kind: "cookies", action, cookies, summary: cookieAuthSummary(all) };
  }
  if (action === "summary") {
    return { kind: "cookies", action, summary: cookieAuthSummary(all) };
  }
  if (action === "set") {
    if (params.name === undefined) throw new Error("chrome_storage cookies set requires name");
    if (params.value === undefined) throw new Error("chrome_storage cookies set requires value");
    let url = params.url !== undefined ? String(params.url) : null;
    if (!url && params.domain !== undefined) url = `https://${String(params.domain).replace(/^\./, "")}/`;
    if (!url) throw new Error("chrome_storage cookies set requires url (or domain)");
    const details = {
      url,
      name: String(params.name),
      value: String(params.value),
      path: params.path !== undefined ? String(params.path) : "/",
      secure: params.secure === true,
      httpOnly: params.httpOnly === true,
      sameSite: ["no_restriction", "lax", "strict", "unspecified"].includes(params.sameSite) ? params.sameSite : "unspecified",
    };
    if (params.domain !== undefined) details.domain = String(params.domain).replace(/^\./, "");
    if (params.expirationDate !== undefined) details.expirationDate = Number(params.expirationDate);
    const c = await chrome.cookies.set(details);
    if (!c) throw new Error("chrome_storage cookies set was rejected by Chrome");
    return { kind: "cookies", action, ok: true, cookie: cookieRecord(c) };
  }
  if (action === "delete") {
    if (params.name === undefined) throw new Error("chrome_storage cookies delete requires name");
    let url = params.url !== undefined ? String(params.url) : null;
    if (!url && params.domain !== undefined) url = `https://${String(params.domain).replace(/^\./, "")}/`;
    if (!url) throw new Error("chrome_storage cookies delete requires url (or domain)");
    const removed = await chrome.cookies.remove({ url, name: String(params.name) });
    return { kind: "cookies", action, ok: true, removed: removed !== null, name: String(params.name) };
  }
  if (action === "clear") {
    // chrome.cookies.remove matches on URL scheme: secure cookies only remove over https, so
    // try both schemes for non-secure cookies (feat-storage clear-all).
    let removed = 0;
    for (const c of all) {
      const host = c.domain.replace(/^\./, "");
      try { const r = await chrome.cookies.remove({ url: `https://${host}${c.path}`, name: c.name }); if (r !== null) removed++; } catch {}
      if (!c.secure) {
        try { const r = await chrome.cookies.remove({ url: `http://${host}${c.path}`, name: c.name }); if (r !== null) removed++; } catch {}
      }
    }
    return { kind: "cookies", action, ok: true, removed, matched: all.length, summary: cookieAuthSummary(all) };
  }
  throw new Error(`chrome_storage cookies: unsupported action ${action}`);
}

// Compact auth-state summary: origin list with cookie counts and cookie NAMES only — values are
// never included here (feat-storage redaction). A domain with session cookies reads as logged-in.
function cookieAuthSummary(cookies) {
  const byOrigin = new Map();
  for (const c of cookies) {
    const origin = c.domain || "(no domain)";
    let bucket = byOrigin.get(origin);
    if (!bucket) { bucket = { origin, cookieCount: 0, sessionCookieCount: 0, names: [] }; byOrigin.set(origin, bucket); }
    bucket.cookieCount++;
    if (c.session) bucket.sessionCookieCount++;
    if (bucket.names.length < 20) bucket.names.push(c.name);
  }
  return Array.from(byOrigin.values()).map((b) => ({
    origin: b.origin,
    cookieCount: b.cookieCount,
    sessionCookieCount: b.sessionCookieCount,
    loggedIn: b.sessionCookieCount > 0,
    cookieNames: b.names,
    namesTruncated: b.cookieCount > b.names.length,
  }));
}

async function webStorageOperation(kind, action, params) {
  const store = kind === "sessionStorage" ? "sessionStorage" : "localStorage";
  const key = params.key !== undefined ? String(params.key) : params.name !== undefined ? String(params.name) : undefined;
  const redact = params.redact === true;
  const redactEntry = (e) => ({ key: e.key, value: "[redacted]" });
  if (action === "get") {
    if (key !== undefined) {
      const value = await executeInTab(params, piWebStorageGet, [store, key]);
      const entry = redact ? redactEntry(value) : { key: value.key, value: value.value };
      return {
        kind, action, origin: value.origin, entry,
        summary: { origin: value.origin, keyCount: 1, keys: [value.key] },
      };
    }
    const list = await executeInTab(params, piWebStorageList, [store]);
    const entries = redact ? list.entries.map(redactEntry) : list.entries;
    return {
      kind, action, origin: list.origin, entryCount: entries.length, entries,
      summary: { origin: list.origin, keyCount: entries.length, keys: list.entries.map((e) => e.key) },
    };
  }
  if (action === "set") {
    if (key === undefined) throw new Error(`chrome_storage ${kind} set requires key`);
    if (params.value === undefined) throw new Error(`chrome_storage ${kind} set requires value`);
    const out = await executeInTab(params, piWebStorageSet, [store, key, params.value]);
    return { kind, action, ok: true, origin: out.origin, key, summary: { origin: out.origin, keyCount: 1, keys: [key] } };
  }
  if (action === "delete") {
    if (key === undefined) throw new Error(`chrome_storage ${kind} delete requires key`);
    const out = await executeInTab(params, piWebStorageDelete, [store, key]);
    return { kind, action, ok: true, origin: out.origin, key, existed: out.existed, summary: { origin: out.origin, keyCount: 1, keys: [key] } };
  }
  if (action === "clear") {
    const out = await executeInTab(params, piWebStorageClear, [store]);
    return { kind, action, ok: true, origin: out.origin, cleared: out.cleared, summary: { origin: out.origin, keyCount: 0, keys: [] } };
  }
  if (action === "summary") {
    const list = await executeInTab(params, piWebStorageList, [store]);
    return { kind, action, summary: { origin: list.origin, keyCount: list.entries.length, keys: list.entries.map((e) => e.key) } };
  }
  throw new Error(`chrome_storage ${kind}: unsupported action ${action}`);
}

// IndexedDB via CDP IndexedDB.enable / requestDatabaseNames / requestDatabase / requestData,
// plus deleteDatabase for clear. Per-record set/delete is intentionally not exposed — CDP
// writes through object stores are not ergonomic; page.evaluate with a real transaction is.
//
// P0 extension (TOOL_CONTRACTS §5.14, chrome_indexeddb_query): adds query / count / clearStore /
// deleteEntries / metadata actions with keyRange + indexName + offset support on the existing
// `storage.op` wire kind — no new plumbing.
async function indexedDBOperation(action, params) {
  const tab = await getTabByParams(params);
  if (params.foreground) await bringToFront(tab, params.focusWindow);
  await attachDebugger(tab.id);
  const originRes = await cdpEval(tab.id, "location.origin");
  if (originRes.exceptionDetails) {
    throw new Error(`chrome_storage IndexedDB: cannot read page origin: ${cdpExceptionText(originRes.exceptionDetails) || "unknown error"}`);
  }
  const securityOrigin = originRes.result?.value ? String(originRes.result.value) : String(tab.url || "");
  if (!securityOrigin) throw new Error("chrome_storage IndexedDB: could not determine the tab origin");
  await cdp(tab.id, "IndexedDB.enable").catch(() => undefined);
  const requireStore = () => {
    if (params.database === undefined || params.objectStore === undefined) {
      throw new Error("chrome_indexeddb_query requires database and objectStore for this action");
    }
    return { databaseName: String(params.database), objectStoreName: String(params.objectStore) };
  };
  const idbSummary = (extra = {}) => ({
    origin: securityOrigin,
    databases: [String(params.database ?? "")],
    objectStore: params.objectStore !== undefined ? String(params.objectStore) : undefined,
    ...extra,
  });
  if (action === "summary" || (action === "get" && params.database === undefined)) {
    const namesRes = await cdp(tab.id, "IndexedDB.requestDatabaseNames", { securityOrigin });
    const databaseNames = Array.isArray(namesRes?.databaseNames) ? namesRes.databaseNames : [];
    return { kind: "indexedDB", action, origin: securityOrigin, databases: databaseNames.map((name) => ({ name })), summary: { origin: securityOrigin, databases: databaseNames } };
  }
  if (action === "get") {
    const databaseName = String(params.database);
    const dbRes = await cdp(tab.id, "IndexedDB.requestDatabase", { securityOrigin, databaseName });
    const db = dbRes?.databaseWithObjectStores;
    const stores = Array.isArray(db?.objectStores) ? db.objectStores.map((s) => ({
      name: s.name, keyPath: s.keyPath ?? null, autoIncrement: s.autoIncrement === true,
      indexCount: Array.isArray(s.indexes) ? s.indexes.length : 0,
      indexes: Array.isArray(s.indexes) ? s.indexes.map((ix) => ({ name: ix.name, keyPath: ix.keyPath ?? null, unique: ix.unique === true, multiEntry: ix.multiEntry === true })) : [],
    })) : [];
    if (params.objectStore === undefined) {
      return { kind: "indexedDB", action, origin: securityOrigin, database: databaseName, stores, summary: { origin: securityOrigin, databases: [databaseName] } };
    }
    const objectStoreName = String(params.objectStore);
    const pageSize = Math.max(1, Math.min(200, Number(params.limit) || 50));
    const dataRes = await cdp(tab.id, "IndexedDB.requestData", {
      securityOrigin, databaseName, objectStoreName, indexName: "", skipCount: 0, pageSize,
    });
    const rawEntries = Array.isArray(dataRes?.objectStoreDataEntries) ? dataRes.objectStoreDataEntries : [];
    const entries = rawEntries.map((e) => ({
      key: cdpRemoteValue(e?.key), primaryKey: cdpRemoteValue(e?.primaryKey), value: cdpRemoteValue(e?.value),
    }));
    return { kind: "indexedDB", action, origin: securityOrigin, database: databaseName, objectStore: objectStoreName, entryCount: entries.length, entries, summary: { origin: securityOrigin, databases: [databaseName], objectStore: objectStoreName, entryCount: entries.length } };
  }
  if (action === "query") {
    const { databaseName, objectStoreName } = requireStore();
    const indexName = params.indexName !== undefined ? String(params.indexName) : "";
    const keyRange = buildIdbKeyRange(params.keyRange);
    const pageSize = Math.max(1, Math.min(200, Number(params.limit) || 100));
    const skipCount = Math.max(0, Number(params.offset) || 0);
    const dataRes = await cdp(tab.id, "IndexedDB.requestData", {
      securityOrigin, databaseName, objectStoreName, indexName, skipCount, pageSize, keyRange,
    });
    const rawEntries = Array.isArray(dataRes?.objectStoreDataEntries) ? dataRes.objectStoreDataEntries : [];
    let entries = rawEntries.map((e) => ({
      key: cdpRemoteValue(e?.key), primaryKey: cdpRemoteValue(e?.primaryKey), value: cdpRemoteValue(e?.value),
    }));
    if (params.filter && typeof params.filter === "object" && params.filter.keyPath !== undefined) {
      entries = entries.filter((e) => matchesIdbFilter(e.value, params.filter));
    }
    return {
      kind: "indexedDB", action, origin: securityOrigin, database: databaseName, objectStore: objectStoreName,
      ...(indexName ? { indexName } : {}),
      ...(keyRange ? { keyRange } : {}),
      entryCount: entries.length, hasMore: dataRes?.hasMore === true, entries,
      summary: idbSummary({ entryCount: entries.length, indexName: indexName || undefined }),
    };
  }
  if (action === "count") {
    const { databaseName, objectStoreName } = requireStore();
    const keyRange = buildIdbKeyRange(params.keyRange);
    const hasFilter = params.filter && typeof params.filter === "object" && params.filter.keyPath !== undefined;
    // No range/index/filter: the object store metadata already carries the exact count.
    if (!keyRange && params.indexName === undefined && !hasFilter) {
      const metaRes = await cdp(tab.id, "IndexedDB.getMetadata", { securityOrigin, databaseName, objectStoreName });
      const entryCount = typeof metaRes?.entriesCount === "number" ? metaRes.entriesCount : 0;
      return { kind: "indexedDB", action, origin: securityOrigin, database: databaseName, objectStore: objectStoreName, entryCount, summary: idbSummary({ entryCount }) };
    }
    // Range/index/filter counts page through requestData (bounded — IndexedDB cap risk #11).
    let entryCount = 0;
    let skipCount = 0;
    const pageSize = 200;
    const MAX_COUNT_SCAN = 20000;
    for (;;) {
      const dataRes = await cdp(tab.id, "IndexedDB.requestData", {
        securityOrigin, databaseName, objectStoreName,
        indexName: params.indexName !== undefined ? String(params.indexName) : "",
        skipCount, pageSize, keyRange,
      });
      const rawEntries = Array.isArray(dataRes?.objectStoreDataEntries) ? dataRes.objectStoreDataEntries : [];
      for (const e of rawEntries) {
        if (!hasFilter || matchesIdbFilter(cdpRemoteValue(e?.value), params.filter)) entryCount++;
      }
      skipCount += rawEntries.length;
      if (!dataRes?.hasMore || rawEntries.length === 0 || skipCount >= MAX_COUNT_SCAN) break;
    }
    return { kind: "indexedDB", action, origin: securityOrigin, database: databaseName, objectStore: objectStoreName, entryCount, summary: idbSummary({ entryCount }) };
  }
  if (action === "clearStore") {
    const { databaseName, objectStoreName } = requireStore();
    await cdp(tab.id, "IndexedDB.clearObjectStore", { securityOrigin, databaseName, objectStoreName });
    return { kind: "indexedDB", action, ok: true, origin: securityOrigin, database: databaseName, objectStore: objectStoreName, cleared: true, summary: idbSummary() };
  }
  if (action === "deleteEntries") {
    const { databaseName, objectStoreName } = requireStore();
    // filter {keyPath, value} doubles as a keyRange when no explicit range is given.
    const keyRange = buildIdbKeyRange(params.keyRange) || idbFilterAsKeyRange(params.filter);
    if (!keyRange) throw new Error("chrome_indexeddb_query deleteEntries requires keyRange (or filter with keyPath/value)");
    await cdp(tab.id, "IndexedDB.deleteObjectStoreEntries", { securityOrigin, databaseName, objectStoreName, keyRange });
    return { kind: "indexedDB", action, ok: true, origin: securityOrigin, database: databaseName, objectStore: objectStoreName, keyRange, deleted: true, summary: idbSummary() };
  }
  if (action === "metadata") {
    const { databaseName, objectStoreName } = requireStore();
    const metaRes = await cdp(tab.id, "IndexedDB.getMetadata", { securityOrigin, databaseName, objectStoreName });
    return {
      kind: "indexedDB", action, origin: securityOrigin, database: databaseName, objectStore: objectStoreName,
      metadata: { entriesCount: typeof metaRes?.entriesCount === "number" ? metaRes.entriesCount : 0, keyGeneratorValue: metaRes?.keyGeneratorValue ?? null },
      summary: idbSummary({ entryCount: typeof metaRes?.entriesCount === "number" ? metaRes.entriesCount : 0 }),
    };
  }
  if (action === "clear") {
    if (params.database === undefined) throw new Error("chrome_storage IndexedDB clear requires database (deletes the whole database)");
    const databaseName = String(params.database);
    await cdp(tab.id, "IndexedDB.deleteDatabase", { securityOrigin, databaseName });
    return { kind: "indexedDB", action, ok: true, origin: securityOrigin, deletedDatabase: databaseName };
  }
  if (action === "set" || action === "delete") {
    throw new Error("chrome_storage IndexedDB does not support per-record set/delete via CDP; use chrome_evaluate with an IndexedDB transaction to modify records");
  }
  throw new Error(`chrome_storage IndexedDB: unsupported action ${action}`);
}

// Build the CDP IndexedDB.KeyRange shape ({ lower?, upper?, lowerOpen?, upperOpen? }) from a
// host-side { lower, upper, lowerOpen, upperOpen } object. Compound keys (arrays) round-trip as
// JSON — CDP accepts array keys directly. Returns undefined when no bounds are given.
function buildIdbKeyRange(keyRange) {
  if (!keyRange || typeof keyRange !== "object") return undefined;
  const range = {};
  if (keyRange.lower !== undefined && keyRange.lower !== null) range.lower = keyRange.lower;
  if (keyRange.upper !== undefined && keyRange.upper !== null) range.upper = keyRange.upper;
  if (keyRange.lowerOpen !== undefined) range.lowerOpen = keyRange.lowerOpen === true;
  if (keyRange.upperOpen !== undefined) range.upperOpen = keyRange.upperOpen === true;
  return Object.keys(range).length ? range : undefined;
}

// A { keyPath, value } filter approximates a single-key equality range: lower=upper=value.
function idbFilterAsKeyRange(filter) {
  if (!filter || typeof filter !== "object" || filter.keyPath === undefined || filter.value === undefined) return null;
  const keyPath = String(filter.keyPath);
  if (keyPath.includes(".") || keyPath === "value") return null; // only direct store keys map to a range
  return { lower: filter.value, upper: filter.value };
}

// Client-side record filter (query/count): matches when the record value's dotted keyPath equals
// filter.value. Primitive values (string/number/boolean) compare exactly; object values compare
// by JSON serialization (CDP previews are lossy for nested objects — documented in the tool).
function matchesIdbFilter(value, filter) {
  if (!filter || filter.keyPath === undefined) return true;
  const keyPath = String(filter.keyPath);
  let actual = value;
  if (keyPath && keyPath !== "value") {
    for (const part of keyPath.split(".")) {
      if (actual === null || actual === undefined) return false;
      actual = actual[part];
    }
  }
  const expected = filter.value;
  if (actual === expected) return true;
  try {
    return JSON.stringify(actual) === JSON.stringify(expected);
  } catch {
    return false;
  }
}

// Convert a CDP RemoteObject into a JSON-safe value for IndexedDB reads: primitives carry
// `.value`; objects come back as a bounded preview summary instead of raw descriptors.
function cdpRemoteValue(obj) {
  if (!obj || typeof obj !== "object") return obj ?? null;
  if (obj.value !== undefined) return obj.value;
  if (obj.preview && typeof obj.preview === "object") {
    const props = Array.isArray(obj.preview.properties) ? obj.preview.properties : [];
    const parts = props.slice(0, 8).map((p) => `${p.name}:${p.value !== undefined ? p.value : p.type || "?"}`);
    if (props.length > 8 || obj.preview.overflow) parts.push("…");
    return `[${obj.preview.type || obj.type || "object"}${parts.length ? " " + parts.join(", ") : ""}]`;
  }
  return obj.description ?? obj.type ?? null;
}

// =================== chrome_perf_metrics (feat-perf-metrics) ===================
// One-shot CDP Performance metrics from the attached tab. Performance.enable restarts metric
// collection, then getMetrics snapshots counters (task duration, JS heap, layout/node counts).
// Cheap by design: no persistent-attach change, no tracing (a later chrome_trace stages that).
async function chromePerfMetrics(params) {
  const tab = await getTabByParams(params);
  if (params.foreground) await bringToFront(tab, params.focusWindow);
  // Paused-page rail (M0): Performance.getMetrics needs the renderer, which a Debugger.paused
  // page freezes — auto-resume first.
  const pauseNote = await ensurePageUsable(tab.id, "perf metrics");
  await attachDebugger(tab.id);
  await cdp(tab.id, "Performance.enable").catch(() => undefined);
  const res = await cdp(tab.id, "Performance.getMetrics");
  const metrics = Array.isArray(res?.metrics)
    ? res.metrics.map((m) => ({ name: m.name, value: m.value }))
    : [];
  const result = { metrics, tab: await formatTab(tab) };
  if (pauseNote) result.pausedAutoResumed = pauseNote;
  return result;
}

function normalizeKey(key) {
  const table = {
    enter: "Enter",
    escape: "Escape",
    tab: "Tab",
    backspace: "Backspace",
    delete: "Delete",
    arrowup: "ArrowUp",
    arrowdown: "ArrowDown",
    arrowleft: "ArrowLeft",
    arrowright: "ArrowRight",
  };
  return table[String(key).toLowerCase()] || key;
}
