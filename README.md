# Desktop control

A DSH Host plugin that lets the agent observe and operate this machine's X11
desktop with the real mouse and keyboard. It registers model tools that talk
to a small persistent Python helper (python-xlib), using ImageMagick and
Pillow for screen capture.

## Install

Install this directory as a DSH bundle (for example through the Plugin Manager
`install_bundle` action with the absolute path of this directory), then restart
DSH so the plugin row activates and the `desktop_*` tools appear.

## Tools

| Tool | Purpose |
| --- | --- |
| `desktop_screenshot` | Capture the X11 desktop (all monitors, one monitor, or a crop region in root coordinates) and return it as an image when the calling model route accepts images, with monitor and pointer info. Saves JPEG by default, downscaled to `maxWidth` 1280 and quality 80 to cut latency and token cost; pass `maxWidth: 0, format: "png"` for full fidelity. Take a screenshot before acting so coordinates come from what is on screen. |
| `desktop_windows` | List top-level windows (WM client list), with id, title, class, geometry, mapped and active state; topmost first when the window manager exposes a stacking list, otherwise mapping order. |
| `desktop_focus_window` | Focus and raise a window by `windowId` or title substring (first match in the `desktop_windows` order). Requires input to be enabled. |
| `desktop_move` | Move the pointer to absolute root coordinates. |
| `desktop_click` | Move to `(x, y)` and click left/middle/right up to 3 times. |
| `desktop_drag` | Press at `(fromX, fromY)`, drag to `(toX, toY)` and release. |
| `desktop_scroll` | Scroll up/down/left/right 1–50 notches, optionally moving to `(x, y)`. |
| `desktop_type` | Type text into the focused window (up to 2000 characters and a 120-second typing budget, roughly 720 characters at the default speed, including Unicode via temporary keycode remapping). |
| `desktop_key` | Press a key combo such as `ctrl+c`, `alt+tab` or `Return`. |
| `desktop_wait_for` | Wait locally until a window title contains a case-insensitive substring, a matching window becomes active, and/or the screen (or a crop region) stops changing for `stableMs`. Returns a short text summary only, no image and no OCR. Conditions are ANDed; default timeout 10 s, poll 200 ms; `stableMs + pollMs` must not exceed `timeoutMs`. On timeout the result names the unmet conditions. Works even when `input` is false. |
| `desktop_sequence` | Run 1–50 actions in one tool call, in order, without returning to the model between steps: `move`, `click`, `drag`, `scroll`, `type`, `key`, `wait` (ms), `waitFor` (same fields as `desktop_wait_for`), `focus`, `clipboard`. Action parameters are validated upfront; execution stops at the first runtime failure or unmet `waitFor`, reports the 1-based failing action, and earlier actions may already be applied. Total estimated time must fit 300 s. |
| `desktop_clipboard_set` | Put plain text on the X11 `CLIPBOARD` so the focused app can paste with `desktop_key "ctrl+v"` or a sequence. Replaces the current clipboard; a detached background helper serves the text for up to 10 minutes or until the clipboard changes. The call returns after the helper confirms it owns the selection, so an immediate paste in a sequence works. Requires input to be enabled. |

Coordinates are root-window pixels; the screenshot text reports the root size,
the monitor layout, the captured region offset and the scale factor between
the saved/attached image and root pixels, so image coordinates can be mapped
back to root coordinates.

## Requirements

- A running X11 session (`DISPLAY`). Wayland is not supported.
- `python3` with `python-xlib`.
- ImageMagick's `import` binary for screen capture (screenshots and screen
  stability hashing).
- `Pillow` for monitor/crop handling, resizing, JPEG encoding and screen
  hashing.
- `xrandr` for monitor enumeration (falls back to a single screen).

The helper connects to the local X11 socket, including the abstract socket
fallback for sandboxed environments, and uses `XWarpPointer` plus XTEST for
absolute pointer movement, button events and key events. While the plugin is
active, one helper process stays resident per plugin instance (lazily started
on the first tool call); it caches the Xlib display connection and restarts
automatically after an unexpected error. Screenshots/pixels are captured with
ImageMagick, which is much faster than transferring full screens over python-xlib.

## Configuration

The bundle patch configures the row with an empty object; each option has a
default:

| Option | Default | Meaning |
| --- | --- | --- |
| `python` | `python3` | Python executable that runs the helper. |
| `display` | `""` | X11 display name; empty uses `$DISPLAY` or `:0`. |
| `input` | `true` | When `false`, mouse, keyboard, focus, clipboard and input actions in `desktop_sequence` refuse to run; screenshots, window listing and `desktop_wait_for` still work. |
| `outputDir` | `$DSH_HOME/desktop-control/shots` | Directory for saved screenshots; relative paths resolve under `$DSH_HOME` or `~/.dsh`. |

## Data and safety

- Screenshots are saved as JPEG/PNG files under `outputDir` and, when the active
  model route accepts images, attached to the tool result and sent to the model
  provider. Window titles and geometry are sent as text in tool results.
- `desktop_wait_for` captures and hashes downscaled screen crops locally; it
  returns only generated hashes and window titles/geometry, not images.
- `desktop_clipboard_set` overwrites the user's clipboard and keeps a
  background helper process alive to serve the text for up to 10 minutes; the
  tool fails if the helper cannot acquire the selection.
- Actions drive the user's real pointer, keyboard and focused window. A wrong
  coordinate or focus target can change user data; take a screenshot first.
- `desktop_sequence` validates action parameters upfront but executes actions
  one by one; runtime errors (such as a missing focus target) in the middle
  leave the earlier actions applied.
- Only X11 is supported; keyboard text relies on the X keymap and temporarily
  remaps an unused keycode for characters not present in the layout.
- Window listing uses `_NET_CLIENT_LIST_STACKING` / `_NET_CLIENT_LIST` and
  `_NET_ACTIVE_WINDOW`, so it depends on an EWMH-compliant window manager;
  ordering is stacking order only when the stacking list is available.
- Focus is requested through `_NET_ACTIVE_WINDOW`; a window manager may refuse
  or delay activation, which the tool result reports.
- `desktop_wait_for` does not perform OCR; use `desktop_screenshot` to inspect
  text or appearance.

## Development checks

The plugin is pure Host code (no client bundle). `helper/x11.py` can be tested
standalone by piping a single JSON command:

```sh
echo '{"command":"info"}' | python3 helper/x11.py
echo '{"command":"screenshot","out":"/tmp/shot.png"}' | python3 helper/x11.py
printf '%s\n' '{"id":1,"command":"info"}' | python3 helper/x11.py --daemon
```

The daemon mode reads one JSON object per line and replies with one JSON line
carrying the same `id`.
