// auth-auto.test.mjs — resolveAutoAuthorize (real shipped commands.ts via node type stripping).
// Covers: env truthy/falsey forms, settings true/string/absent, env-overrides-settings,
// garbage values read as disabled, and the explicit-off-wins rule.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripTypeScriptTypes } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const commandsPath = path.resolve(__dirname, "../../extensions/chrome-profile-bridge/commands.ts");
const src = fs.readFileSync(commandsPath, "utf8");
const js = stripTypeScriptTypes(src, { mode: "strip" });
const mod = await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));

const { resolveAutoAuthorize, decideAutoAuth } = mod;

let failures = 0;
let passes = 0;
function ok(cond, msg) {
  if (cond) { passes += 1; } else { failures += 1; console.error(`FAIL: ${msg}`); }
}

// env truthy
ok(resolveAutoAuthorize("1").enabled === true && resolveAutoAuthorize("1").source === "env", "env 1 enables");
ok(resolveAutoAuthorize("true").enabled === true, "env true enables");
ok(resolveAutoAuthorize("yes").enabled === true, "env yes enables");
ok(resolveAutoAuthorize("on").enabled === true, "env on enables");
ok(resolveAutoAuthorize(" ON ").enabled === true, "env case+space tolerant");

// env falsey
ok(resolveAutoAuthorize("0").enabled === false, "env 0 disables");
ok(resolveAutoAuthorize("off").enabled === false, "env off disables");
ok(resolveAutoAuthorize("false").enabled === false, "env false disables");
ok(resolveAutoAuthorize("no").enabled === false, "env no disables");

// env override beats settings
ok(resolveAutoAuthorize("0", true).enabled === false, "env off overrides settings on");
ok(resolveAutoAuthorize("1", false).enabled === true, "env on overrides settings off");

// settings
ok(resolveAutoAuthorize(undefined, true).enabled === true && resolveAutoAuthorize(undefined, true).source === "settings", "settings true enables");
ok(resolveAutoAuthorize(undefined, "true").enabled === true, "settings string true enables");
ok(resolveAutoAuthorize(undefined, "on").enabled === true, "settings string on enables");
ok(resolveAutoAuthorize(undefined, false).enabled === false, "settings false disables");
ok(resolveAutoAuthorize(undefined, undefined).enabled === false, "settings absent disables");
ok(resolveAutoAuthorize(undefined, null).enabled === false, "settings null disables");
ok(resolveAutoAuthorize(undefined, "garbage").enabled === false, "settings garbage disables");
ok(resolveAutoAuthorize(undefined, 1).enabled === false, "settings numeric 1 is not true (strict)");

// env absent entirely
ok(resolveAutoAuthorize(undefined, undefined).source === "none", "absent reads as none");


// --- decideAutoAuth
const d1 = decideAutoAuth("on", undefined, false);
ok(d1?.action === "enable" && d1.effectiveNow === false, "on: enable, effective follows settings");
const d2 = decideAutoAuth("off", undefined, true);
ok(d2?.action === "disable" && d2.effectiveNow === true, "off: disable, effective still on until next session");
const d3 = decideAutoAuth("toggle", undefined, true);
ok(d3?.action === "disable", "toggle on->off");
const d4 = decideAutoAuth("toggle", undefined, false);
ok(d4?.action === "enable", "toggle off->on");
const d5 = decideAutoAuth("status", "1", false);
ok(d5?.effectiveNow === true && d5.envOverridden === true && d5.argLabel === "on", "status with env override reports effective+env");
const d6 = decideAutoAuth("", undefined, true);
ok(d6?.argLabel === "on" && d6.effectiveNow === true, "bare autoauth reads as status");
ok(decideAutoAuth("banana", undefined, undefined) === undefined, "garbage arg rejected");
ok(decideAutoAuth("enable", undefined, true) === undefined, "enable is not a valid verb (on/off/toggle/status only)");

console.log(`auth-auto: ${passes} passed, ${failures} failed`);
if (failures > 0) process.exitCode = 1;