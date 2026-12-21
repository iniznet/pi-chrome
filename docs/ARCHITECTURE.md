# pi-chrome architecture

`pi-chrome` connects Pi to your existing Chrome profile through a local-only bridge and an unpacked Chrome extension.

```text
  +----------------------+                       +--------------------------+
  |  Pi agent (terminal) |  -- 127.0.0.1:17318 ->|  Chrome extension        |
  |  chrome_* tools      |                       |  (your real profile)     |
  +-----------+----------+                       +-------------+------------+
              |  same machine                                  |
              v                                                v
   Other Pi sessions                          Tabs you already have open
   share same bridge                          (GitHub, Linear, Stripe, etc.)
```

## Components

- **Pi extension** — exposes `chrome_*` tools and `/chrome` commands inside Pi.
- **Loopback bridge** — listens on `127.0.0.1:17318`; no external network bind by default.
- **Chrome companion extension** — loaded unpacked into your real Chrome profile.
- **Chrome debugger / CDP** — drives input, screenshots, network/console observation, and evaluation.

## Session model

Multiple Pi sessions can use same Chrome companion extension. First session opens local bridge; later sessions detect it and pipe commands through.

Each Pi session owns its own automation target:

- First chrome action without explicit target opens dedicated automation window.
- If separate window cannot be created, pi-chrome falls back to dedicated tab.
- Target survives `/reload` and Chrome service-worker restarts.
- Ownership is tracked by id and mirrored to `chrome.storage.session`.
- Cleanup closes only calling session's own target, never user tabs/windows or other sessions' targets.

To point pi-chrome at an existing tab, pass `targetId`, `urlIncludes`, or `titleIncludes`.

## Tab management guards

`chrome_tab` management actions are guarded:

- `activate`, `close`, `group`, and `ungroup` without explicit target act on session automation tab if it exists.
- If no automation tab exists, operation errors instead of touching your active tab.

## Background mode

By default, chrome calls run in background so Chrome does not steal focus. Activation and OS focus are separate: a background call may activate its own tab inside the Pi window, and only an explicit per-call `background: false` moves the OS foreground (pi-trackers#117). Captures go through the attached debugger, so a screenshot never needs a focused window.

```text
/chrome background on       # background mode
/chrome background off      # watch mode: activate tabs, still never take the OS foreground
```

Per-call `background: false` brings Chrome forward for that action. Per-call `background: true` forces background.

## Authorization

Bridge connection alone is not enough. Chrome control stays locked until current Pi session runs:

```text
/chrome authorize
```

Authorization expires after configured duration, on `/chrome revoke`, or when Pi exits.

Auto-authorize is opt-in and off by default: `piChrome.autoAuthorize: true` in settings.json
(or `PI_CHROME_AUTO_AUTHORIZE=1`) grants each new session at startup; `PI_CHROME_AUTO_AUTHORIZE=0`
overrides settings. `/chrome autoauth on|off|toggle|status` writes the setting and applies it to
the current session.

## Extension management from the bridge

`chrome_extension` lists installed extensions and reloads an unpacked one from disk. The
companion reloads **itself** with `chrome.runtime.reload()`, which needs no permission — the
reload runs after the result is posted, so the caller's next call re-attaches. Reloading **another**
unpacked extension uses `chrome.management.setEnabled(id, false)` then `(id, true)`, which
needs the `management` permission; this build does not request it, so the tool returns the
manual chrome://extensions steps instead. **Loading** a new unpacked directory is impossible from
an extension: Chrome exposes `developerPrivate` only to the chrome://extensions page.

Chrome refuses extension automation on `chrome://`, `chrome-extension://` and `devtools://`
tabs, so `chrome_navigate` refuses those destinations before creating a tab, while tab
management (`chrome_tab` close/group/activate) still works on an already-open protected tab.

## Unpacked extension choice

`pi-chrome` ships browser extension source as an unpacked folder on purpose:

- easy to inspect before loading
- no Web Store release delay
- MIT-licensed source in repo
- `/chrome doctor` can compare loaded extension version against installed package

Loaded extension has broad tab/scripting permissions inside profile where it is installed. Install only from trusted package source.
