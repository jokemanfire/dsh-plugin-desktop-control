#!/usr/bin/env python3
"""X11 desktop control helper for the DSH desktop-control plugin.

Default mode reads a single JSON object from stdin and writes a single JSON
result line to stdout.  ``--daemon`` reads newline-delimited JSON requests and
keeps its X11 display connection open.  ``--clipboard-serve`` is an internal
background mode that owns the CLIPBOARD selection.  All pointer coordinates are
absolute root-window pixels.  Requires python3 with python-xlib and (for
screenshots) ImageMagick's ``import`` binary plus Pillow for monitor cropping,
region capture, resizing and image encoding.
"""

import fcntl
import hashlib
import json
import os
import re
import select
import socket
import subprocess
import sys
import tempfile
import time
import traceback

import Xlib
from Xlib import X, XK, display as xdisplay
from Xlib.protocol import event as xevent
from Xlib.support import unix_connect

MONITOR_RE = re.compile(r'^\s*(\d+):\s+(\S+)\s+(\d+)/\d+x(\d+)/\d+\+(-?\d+)\+(-?\d+)')

BUTTONS = {'left': 1, 'middle': 2, 'right': 3}
SCROLL_BUTTONS = {'up': 4, 'down': 5, 'left': 6, 'right': 7}
MODIFIER_NAMES = {
    'ctrl': 'Control_L', 'control': 'Control_L',
    'shift': 'Shift_L',
    'alt': 'Alt_L', 'option': 'Alt_L',
    'super': 'Super_L', 'win': 'Super_L', 'meta': 'Super_L',
    'cmd': 'Super_L', 'command': 'Super_L',
}
KEY_ALIASES = {
    'enter': 'Return', 'return': 'Return',
    'esc': 'Escape', 'escape': 'Escape',
    'tab': 'Tab', 'space': 'space', 'spacebar': 'space',
    'backspace': 'BackSpace', 'bksp': 'BackSpace',
    'del': 'Delete', 'delete': 'Delete', 'ins': 'Insert', 'insert': 'Insert',
    'up': 'Up', 'down': 'Down', 'left': 'Left', 'right': 'Right',
    'home': 'Home', 'end': 'End',
    'pageup': 'Prior', 'pgup': 'Prior', 'page_up': 'Prior',
    'pagedown': 'Next', 'pgdn': 'Next', 'page_down': 'Next',
    'plus': 'plus', 'minus': 'minus', 'comma': 'comma',
    'period': 'period', 'dot': 'period',
    'slash': 'slash', 'backslash': 'backslash',
    'semicolon': 'semicolon', 'apostrophe': 'apostrophe', 'quote': 'apostrophe',
    'grave': 'grave', 'bracketleft': 'bracketleft', 'bracketright': 'bracketright',
    'equal': 'equal', 'print': 'Print', 'printscreen': 'Print', 'sysrq': 'Print',
    'menu': 'Menu', 'contextmenu': 'Menu',
    'capslock': 'Caps_Lock', 'numlock': 'Num_Lock', 'scrolllock': 'Scroll_Lock',
    'pause': 'Pause', 'break': 'Break',
    'ctrl': 'Control_L', 'control': 'Control_L',
    'shift': 'Shift_L',
    'alt': 'Alt_L', 'option': 'Alt_L',
    'super': 'Super_L', 'win': 'Super_L', 'meta': 'Super_L',
    'cmd': 'Super_L', 'command': 'Super_L',
}
SPECIAL_CHARS = {'\n': 'Return', '\t': 'Tab'}


def _patch_unix_socket():
    """Allow connecting to the abstract X11 socket when /tmp/.X11-unix is hidden."""
    if getattr(unix_connect, '_dsh_desktop_patched', False):
        return
    original = unix_connect.get_socket

    def patched_get_socket(dname, host, dno):
        try:
            return original(dname, host, dno)
        except Exception:
            if host:
                raise
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.settimeout(5)
            try:
                s.connect('\0/tmp/.X11-unix/X%d' % dno)
            except Exception:
                s.close()
                raise
            s.settimeout(None)
            fcntl.fcntl(s.fileno(), fcntl.F_SETFD, fcntl.FD_CLOEXEC)
            return s

    unix_connect._dsh_desktop_patched = True
    unix_connect.get_socket = patched_get_socket


_DAEMON_MODE = False
_DISPLAYS = {}


def connect_display(display_name):
    _patch_unix_socket()
    if _DAEMON_MODE:
        cached = _DISPLAYS.get(display_name)
        if cached is not None:
            return cached
    xauth = os.environ.get('XAUTHORITY')
    if xauth and not os.path.exists(xauth):
        os.environ.pop('XAUTHORITY', None)
        xauth = None
    try:
        d = xdisplay.Display(display_name)
    except Exception:
        if xauth:
            os.environ.pop('XAUTHORITY', None)
            try:
                d = xdisplay.Display(display_name)
            except Exception:
                pass
            else:
                if _DAEMON_MODE:
                    _DISPLAYS[display_name] = d
                return d
        raise
    if _DAEMON_MODE:
        _DISPLAYS[display_name] = d
    return d


def display_name(params):
    return params.get('display') or os.environ.get('DISPLAY') or ':0'


def pointer_pos(d):
    p = d.screen().root.query_pointer()
    return int(p.root_x), int(p.root_y)


def root_size(d):
    geo = d.screen().root.get_geometry()
    return int(geo.width), int(geo.height)


def clamp_point(d, x, y):
    rw, rh = root_size(d)
    x = int(x)
    y = int(y)
    if x < 0:
        x = 0
    if y < 0:
        y = 0
    if x > rw - 1:
        x = rw - 1
    if y > rh - 1:
        y = rh - 1
    return x, y


def move_pointer(d, x, y):
    x, y = clamp_point(d, x, y)
    d.screen().root.warp_pointer(x, y)
    d.sync()
    return x, y


def list_monitors(display):
    env = os.environ.copy()
    env['DISPLAY'] = display
    try:
        proc = subprocess.run(
            ['xrandr', '--listmonitors'],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, timeout=10,
        )
    except Exception:
        return []
    if proc.returncode != 0:
        return []
    monitors = []
    text = proc.stdout.decode('utf-8', 'replace')
    for line in text.splitlines():
        m = MONITOR_RE.match(line)
        if not m:
            continue
        token = m.group(2)
        monitors.append({
            'index': int(m.group(1)),
            'name': token.replace('*', '').replace('+', ''),
            'x': int(m.group(5)),
            'y': int(m.group(6)),
            'width': int(m.group(3)),
            'height': int(m.group(4)),
            'primary': '*' in token,
        })
    return monitors


def run_import(display, out):
    env = os.environ.copy()
    env['DISPLAY'] = display
    last_err = ''
    for attempt in range(2):
        try:
            proc = subprocess.run(
                ['import', '-display', display, '-window', 'root', out],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
                timeout=20,
            )
        except Exception as exc:
            last_err = '%s: %s' % (type(exc).__name__, exc)
            if attempt == 0:
                env.pop('XAUTHORITY', None)
                continue
            raise RuntimeError('screenshot failed: ' + last_err)
        if proc.returncode == 0 and os.path.isfile(out) and os.path.getsize(out) > 0:
            return
        last_err = proc.stderr.decode('utf-8', 'replace').strip() or ('exit code %d' % proc.returncode)
        if attempt == 0:
            env.pop('XAUTHORITY', None)
    raise RuntimeError('screenshot failed: ' + last_err)


def cmd_info(params):
    display = display_name(params)
    d = connect_display(display)
    rw, rh = root_size(d)
    px, py = pointer_pos(d)
    monitors = list_monitors(display) or [
        {'index': 0, 'name': 'screen', 'x': 0, 'y': 0, 'width': rw, 'height': rh, 'primary': True}
    ]
    return {
        'ok': True,
        'display': display,
        'rootWidth': rw,
        'rootHeight': rh,
        'pointer': {'x': px, 'y': py},
        'monitors': monitors,
    }


def resolve_region(params, rw, rh, monitors):
    has_monitor = params.get('monitor') is not None
    crop_keys = ('cropX', 'cropY', 'cropWidth', 'cropHeight')
    given = [k for k in crop_keys if params.get(k) is not None]
    if has_monitor and given:
        raise ValueError('specify either monitor or a crop region, not both')
    if given:
        if len(given) != len(crop_keys):
            raise ValueError('crop region requires all of cropX, cropY, cropWidth, cropHeight')
        x = int(params['cropX'])
        y = int(params['cropY'])
        w = int(params['cropWidth'])
        h = int(params['cropHeight'])
        if w <= 0 or h <= 0:
            raise ValueError('cropWidth and cropHeight must be positive')
        x0 = max(0, x)
        y0 = max(0, y)
        x1 = min(rw, x + w)
        y1 = min(rh, y + h)
        if x1 <= x0 or y1 <= y0:
            raise ValueError('crop region is outside the captured desktop bounds')
        return {'x': x0, 'y': y0, 'width': x1 - x0, 'height': y1 - y0}
    if has_monitor:
        idx = int(params['monitor'])
        found = None
        for m in monitors:
            if m['index'] == idx:
                found = m
                break
        if found is None:
            raise ValueError(
                'monitor index %s not found; available monitors: %s'
                % (params['monitor'], ', '.join(str(m['index']) for m in monitors))
            )
        x0 = max(0, found['x'])
        y0 = max(0, found['y'])
        x1 = min(rw, found['x'] + found['width'])
        y1 = min(rh, found['y'] + found['height'])
        if x1 <= x0 or y1 <= y0:
            raise ValueError('monitor region is outside the captured desktop bounds')
        return {'x': x0, 'y': y0, 'width': x1 - x0, 'height': y1 - y0}
    return None


def cmd_screenshot(params):
    display = display_name(params)
    out = params.get('out')
    if not isinstance(out, str) or not out:
        raise ValueError('screenshot requires an output path')
    out_abs = os.path.abspath(out)
    out_dir = os.path.dirname(out_abs)
    if out_dir and not os.path.isdir(out_dir):
        os.makedirs(out_dir)

    d = connect_display(display)
    rw, rh = root_size(d)
    monitors = list_monitors(display) or [
        {'index': 0, 'name': 'screen', 'x': 0, 'y': 0, 'width': rw, 'height': rh, 'primary': True}
    ]
    region = resolve_region(params, rw, rh, monitors)

    fmt = str(params.get('format') or 'png').lower()
    if fmt in ('jpg', 'jpeg'):
        fmt = 'jpeg'
    if fmt not in ('png', 'jpeg'):
        raise ValueError("format must be 'png' or 'jpeg'")
    max_width = int(params.get('maxWidth') if params.get('maxWidth') is not None else 0)
    if max_width < 0:
        raise ValueError('maxWidth must be 0 (no resize) or a positive integer')
    quality = int(params.get('quality') if params.get('quality') is not None else 80)
    if quality < 1 or quality > 95:
        raise ValueError('quality must be an integer between 1 and 95')

    fd, full_tmp = tempfile.mkstemp(prefix='.capture-', suffix='.png', dir=out_dir or None)
    os.close(fd)
    try:
        run_import(display, full_tmp)
        if region is None:
            reg_x, reg_y, reg_w, reg_h = 0, 0, rw, rh
        else:
            reg_x, reg_y = region['x'], region['y']
            reg_w, reg_h = region['width'], region['height']
        need_pil = region is not None or max_width > 0 or fmt != 'png'
        if not need_pil:
            os.replace(full_tmp, out_abs)
            saved_w, saved_h = reg_w, reg_h
        else:
            from PIL import Image
            im = Image.open(full_tmp)
            try:
                if region is not None:
                    im = im.crop((reg_x, reg_y, reg_x + reg_w, reg_y + reg_h))
                if max_width > 0 and im.width > max_width:
                    new_h = max(1, int(round(im.height * float(max_width) / float(im.width))))
                    im = im.resize((max_width, new_h), Image.LANCZOS)
                if fmt == 'jpeg':
                    if im.mode != 'RGB':
                        im = im.convert('RGB')
                    im.save(out_abs, 'JPEG', quality=quality)
                else:
                    im.save(out_abs, 'PNG')
                saved_w, saved_h = im.width, im.height
            finally:
                try:
                    im.close()
                except Exception:
                    pass
    finally:
        if os.path.exists(full_tmp):
            try:
                os.remove(full_tmp)
            except OSError:
                pass

    px, py = pointer_pos(d)
    return {
        'ok': True,
        'path': out_abs,
        'width': reg_w,
        'height': reg_h,
        'imageWidth': saved_w,
        'imageHeight': saved_h,
        'x': reg_x,
        'y': reg_y,
        'rootWidth': rw,
        'rootHeight': rh,
        'monitors': monitors,
        'pointer': {'x': px, 'y': py},
        'format': fmt,
    }


def cmd_hash(params):
    display = display_name(params)
    d = connect_display(display)
    rw, rh = root_size(d)
    monitors = list_monitors(display) or [
        {'index': 0, 'name': 'screen', 'x': 0, 'y': 0, 'width': rw, 'height': rh, 'primary': True}
    ]
    region = resolve_region(params, rw, rh, monitors)
    fd, tmp = tempfile.mkstemp(prefix='dsh-hash-', suffix='.png')
    os.close(fd)
    try:
        run_import(display, tmp)
        from PIL import Image
        im = Image.open(tmp)
        try:
            if region is not None:
                im = im.crop((region['x'], region['y'], region['x'] + region['width'], region['y'] + region['height']))
            im = im.convert('L')
            im.thumbnail((64, 64), Image.BILINEAR)
            digest = hashlib.sha1(im.tobytes()).hexdigest()
        finally:
            try:
                im.close()
            except Exception:
                pass
        if region is None:
            reg_x, reg_y, reg_w, reg_h = 0, 0, rw, rh
        else:
            reg_x, reg_y = region['x'], region['y']
            reg_w, reg_h = region['width'], region['height']
        return {
            'ok': True,
            'hash': digest,
            'x': reg_x,
            'y': reg_y,
            'width': reg_w,
            'height': reg_h,
        }
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def serve_clipboard(text_path, display, ready_fd=None):
    ready_written = False

    def notify_ready(payload):
        nonlocal ready_written
        if ready_fd is None or ready_written:
            return
        ready_written = True
        try:
            os.write(ready_fd, payload)
        except Exception:
            pass
        try:
            os.close(ready_fd)
        except Exception:
            pass

    try:
        try:
            with open(text_path, 'r', encoding='utf-8') as handle:
                text = handle.read()
        finally:
            try:
                os.remove(text_path)
            except OSError:
                pass
        d = connect_display(display)
        root = d.screen().root
        win = root.create_window(0, 0, 1, 1, 0, 0, X.CopyFromParent, X.CopyFromParent)
        d.sync()
        clipboard = d.intern_atom('CLIPBOARD')
        targets = d.intern_atom('TARGETS')
        utf8 = d.intern_atom('UTF8_STRING')
        text_atom = d.intern_atom('TEXT')
        string = d.intern_atom('STRING')
        atom = d.intern_atom('ATOM')
        win.set_selection_owner(clipboard, X.CurrentTime)
        d.flush()
        owner = d.get_selection_owner(clipboard)
        owner_id = getattr(owner, 'id', owner)
        if owner_id in (None, 0):
            raise RuntimeError('could not acquire the CLIPBOARD selection')
        notify_ready(b'ok\n')
    except Exception as exc:
        notify_ready(('err:' + (str(exc).strip() or 'clipboard helper failed to start') + '\n').encode('utf-8', 'replace'))
        raise
    deadline = time.time() + 600.0
    while time.time() < deadline:
        while d.pending_events():
            ev = d.next_event()
            if ev.type == X.SelectionClear:
                return
            if ev.type != X.SelectionRequest:
                continue
            requestor = ev.requestor
            prop = ev.property if ev.property not in (0, X.NONE) else ev.target
            ok = True
            try:
                if ev.target == targets:
                    requestor.change_property(prop, atom, 32, [targets, utf8, string, text_atom])
                elif ev.target in (utf8, text_atom):
                    requestor.change_property(prop, utf8, 8, text.encode('utf-8'))
                elif ev.target == string:
                    requestor.change_property(prop, string, 8, text.encode('latin-1', 'replace'))
                else:
                    ok = False
            except Exception:
                ok = False
            d.sync()
            note = xevent.SelectionNotify(
                time=ev.time,
                requestor=requestor,
                selection=ev.selection,
                target=ev.target,
                property=prop if ok else X.NONE,
            )
            try:
                requestor.send_event(note, event_mask=0)
                d.flush()
            except Exception:
                pass
        try:
            select.select([d.fileno()], [], [], 1.0)
        except Exception:
            time.sleep(0.2)


def cmd_clipboard(params):
    text = params.get('text')
    if not isinstance(text, str) or text == '':
        raise ValueError('clipboard requires non-empty text')
    if len(text) > 100000:
        raise ValueError('clipboard text must be at most 100000 characters')
    fd, path = tempfile.mkstemp(prefix='dsh-clipboard-', suffix='.txt')
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            handle.write(text)
    except Exception:
        try:
            os.close(fd)
        except Exception:
            pass
        try:
            os.remove(path)
        except OSError:
            pass
        raise
    exe = sys.executable or 'python3'
    read_fd, write_fd = os.pipe()
    proc = None
    try:
        proc = subprocess.Popen(
            [exe, os.path.abspath(__file__), '--clipboard-serve', path, display_name(params), str(write_fd)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            close_fds=True,
            pass_fds=(write_fd,),
            start_new_session=True,
        )
    except Exception:
        try:
            os.close(read_fd)
        except OSError:
            pass
        try:
            os.close(write_fd)
        except OSError:
            pass
        try:
            os.remove(path)
        except OSError:
            pass
        raise
    os.close(write_fd)
    try:
        ready = b''
        deadline = time.time() + 5.0
        while b'\n' not in ready:
            remaining = deadline - time.time()
            if remaining <= 0:
                raise RuntimeError('clipboard helper did not become ready within 5 seconds')
            readable, _, _ = select.select([read_fd], [], [], remaining)
            if not readable:
                continue
            chunk = os.read(read_fd, 4096)
            if not chunk:
                break
            ready += chunk
        message = ready.decode('utf-8', 'replace').strip()
        if message != 'ok':
            if message.startswith('err:'):
                raise RuntimeError(message[4:].strip() or 'clipboard helper failed to start')
            raise RuntimeError('clipboard helper exited before acquiring the CLIPBOARD selection')
    except Exception:
        try:
            if proc is not None:
                proc.kill()
        except Exception:
            pass
        try:
            os.remove(path)
        except OSError:
            pass
        raise
    finally:
        try:
            os.close(read_fd)
        except OSError:
            pass
    return {'ok': True, 'characters': len(text), 'ttlSeconds': 600}


def cmd_move(params):
    d = connect_display(display_name(params))
    x, y = move_pointer(d, params['x'], params['y'])
    time.sleep(0.02)
    px, py = pointer_pos(d)
    return {'ok': True, 'x': px, 'y': py}


def fake_button(d, number, press):
    d.xtest_fake_input(X.ButtonPress if press else X.ButtonRelease, number)
    d.sync()


def cmd_click(params):
    d = connect_display(display_name(params))
    button = params.get('button', 'left')
    if button not in BUTTONS:
        raise ValueError('unknown button %r; expected left, middle or right' % button)
    count = int(params.get('count', 1))
    if count < 1 or count > 3:
        raise ValueError('click count must be between 1 and 3')
    move_pointer(d, params['x'], params['y'])
    time.sleep(0.03)
    number = BUTTONS[button]
    for i in range(count):
        fake_button(d, number, True)
        time.sleep(0.02)
        fake_button(d, number, False)
        if i + 1 < count:
            time.sleep(0.08)
    time.sleep(0.02)
    px, py = pointer_pos(d)
    return {'ok': True, 'x': px, 'y': py, 'button': button, 'count': count}


def cmd_drag(params):
    d = connect_display(display_name(params))
    button = params.get('button', 'left')
    if button not in BUTTONS:
        raise ValueError('unknown button %r; expected left, middle or right' % button)
    duration_ms = int(params.get('durationMs', 500))
    if duration_ms < 0:
        duration_ms = 0
    if duration_ms > 10000:
        duration_ms = 10000
    fx, fy = clamp_point(d, params['fromX'], params['fromY'])
    tx, ty = clamp_point(d, params['toX'], params['toY'])
    move_pointer(d, fx, fy)
    time.sleep(0.05)
    number = BUTTONS[button]
    fake_button(d, number, True)
    time.sleep(0.05)
    try:
        steps = max(2, min(80, int(duration_ms / 16)))
        for i in range(1, steps + 1):
            nx = fx + (tx - fx) * i / steps
            ny = fy + (ty - fy) * i / steps
            d.screen().root.warp_pointer(int(round(nx)), int(round(ny)))
            d.sync()
            if duration_ms > 0:
                time.sleep(duration_ms / 1000.0 / steps)
    finally:
        fake_button(d, number, False)
    time.sleep(0.03)
    px, py = pointer_pos(d)
    return {'ok': True, 'fromX': fx, 'fromY': fy, 'toX': tx, 'toY': ty, 'button': button, 'x': px, 'y': py}


def cmd_scroll(params):
    d = connect_display(display_name(params))
    direction = params.get('direction', 'down')
    if direction not in SCROLL_BUTTONS:
        raise ValueError('unknown scroll direction %r; expected up, down, left or right' % direction)
    amount = int(params.get('amount', 1))
    if amount < 1 or amount > 50:
        raise ValueError('scroll amount must be between 1 and 50')
    if params.get('x') is not None and params.get('y') is not None:
        move_pointer(d, params['x'], params['y'])
        time.sleep(0.02)
    number = SCROLL_BUTTONS[direction]
    for _ in range(amount):
        fake_button(d, number, True)
        time.sleep(0.01)
        fake_button(d, number, False)
        time.sleep(0.02)
    px, py = pointer_pos(d)
    return {'ok': True, 'direction': direction, 'amount': amount, 'x': px, 'y': py}


def modifier_keycode(d, keysym_name):
    ks = XK.string_to_keysym(keysym_name)
    if ks == 0:
        raise ValueError('unknown modifier keysym %r' % keysym_name)
    kc = d.keysym_to_keycode(ks)
    if kc == 0:
        raise ValueError('modifier %r is not available in the current keymap' % keysym_name)
    return int(kc)


def lookup_keysym(token):
    if len(token) == 1:
        ks = XK.string_to_keysym(token)
        if ks == 0:
            # Latin-1 keysyms use the codepoint itself; other Unicode keysyms
            # carry the 0x01000000 prefix.
            cp = ord(token)
            ks = cp if cp <= 0xFF else 0x01000000 + cp
        return int(ks)
    low = token.lower()
    if low in KEY_ALIASES:
        name = KEY_ALIASES[low]
    elif re.match(r'^f([1-9]|1[0-2])$', low):
        name = 'F' + low[1:]
    else:
        name = token
    ks = XK.string_to_keysym(name)
    if ks == 0:
        ks = XK.string_to_keysym(name[0].upper() + name[1:])
    if ks == 0:
        raise ValueError('unknown key name %r' % token)
    return int(ks)


def describe_keysym(d, ks):
    kc = int(d.keysym_to_keycode(ks))
    shift = False
    if kc:
        row = list(d.get_keyboard_mapping(kc, 1)[0])
        try:
            idx = row.index(ks)
        except ValueError:
            idx = -1
        if idx == 0:
            pass
        elif idx == 1:
            shift = True
        else:
            kc = 0
    return kc, shift, kc == 0


def find_free_keycode(d):
    first = int(d.display.info.min_keycode)
    last = int(d.display.info.max_keycode)
    mapping = d.get_keyboard_mapping(first, last - first + 1)
    width = len(mapping[0]) if mapping else 1
    for offset, row in enumerate(mapping):
        if all(int(v) == 0 for v in row):
            return first + offset, width
    raise ValueError('no unused X keycode is available for remapping this character')


def tap_keycode(d, kc):
    d.xtest_fake_input(X.KeyPress, kc)
    d.sync()
    time.sleep(0.012)
    d.xtest_fake_input(X.KeyRelease, kc)
    d.sync()


def press_keysym_event(d, ks):
    kc, shift, remap = describe_keysym(d, ks)
    if remap:
        free_kc, width = find_free_keycode(d)
        orig = list(d.get_keyboard_mapping(free_kc, 1)[0])
        d.change_keyboard_mapping(free_kc, [[ks] * width])
        d.sync()
        time.sleep(0.05)
        try:
            tap_keycode(d, free_kc)
        finally:
            time.sleep(0.02)
            d.change_keyboard_mapping(free_kc, [orig])
            d.sync()
        return
    if shift:
        shift_kc = modifier_keycode(d, 'Shift_L')
        d.xtest_fake_input(X.KeyPress, shift_kc)
        d.sync()
        time.sleep(0.01)
        try:
            tap_keycode(d, kc)
        finally:
            d.xtest_fake_input(X.KeyRelease, shift_kc)
            d.sync()
    else:
        tap_keycode(d, kc)


def cmd_type(params):
    d = connect_display(display_name(params))
    text = params.get('text')
    if not isinstance(text, str) or text == '':
        raise ValueError('text must be a non-empty string')
    delay_ms = int(params.get('delayMs', 12))
    if delay_ms < 0:
        delay_ms = 0
    if delay_ms > 1000:
        delay_ms = 1000
    for i, ch in enumerate(text):
        if ch == '\r':
            if i + 1 < len(text) and text[i + 1] == '\n':
                continue
            ch = '\n'
        if ch in SPECIAL_CHARS:
            press_keysym_event(d, lookup_keysym(SPECIAL_CHARS[ch]))
        else:
            cp = ord(ch)
            if cp < 32:
                raise ValueError('unsupported control character U+%04X' % cp)
            press_keysym_event(d, lookup_keysym(ch))
        if delay_ms > 0:
            time.sleep(delay_ms / 1000.0)
    return {'ok': True, 'characters': len(text)}


def cmd_key(params):
    d = connect_display(display_name(params))
    keys = params.get('keys')
    if not isinstance(keys, str) or not keys.strip():
        raise ValueError('keys must be a non-empty key combo such as "ctrl+s"')
    combo = keys.strip()
    if combo == '+':
        parts = ['plus']
    else:
        parts = [p.strip() for p in combo.split('+')]
        if any(p == '' for p in parts):
            raise ValueError('invalid key combo %r: use "plus" for the + key' % combo)
    mods = parts[:-1]
    main = parts[-1]
    mod_kcs = []
    for m in mods:
        name = MODIFIER_NAMES.get(m.lower())
        if name is None:
            raise ValueError('unknown modifier %r in key combo (use ctrl, shift, alt, super)' % m)
        mod_kcs.append(modifier_keycode(d, name))
    ks = lookup_keysym(SPECIAL_CHARS.get(main, main))
    pressed = []
    try:
        for kc in mod_kcs:
            d.xtest_fake_input(X.KeyPress, kc)
            d.sync()
            pressed.append(kc)
        time.sleep(0.02)
        press_keysym_event(d, ks)
        d.sync()
    finally:
        for kc in reversed(pressed):
            d.xtest_fake_input(X.KeyRelease, kc)
            d.sync()
    return {'ok': True, 'keys': combo}


def window_title(d, w):
    try:
        prop = w.get_full_property(d.intern_atom('_NET_WM_NAME'), d.intern_atom('UTF8_STRING'))
        if prop is not None and prop.value is not None:
            raw = prop.value
            if isinstance(raw, str):
                return raw
            return bytes(raw).decode('utf-8', 'replace')
    except Exception:
        pass
    try:
        name = w.get_wm_name()
        if isinstance(name, bytes):
            return name.decode('utf-8', 'replace')
        if name:
            return str(name)
    except Exception:
        pass
    return ''


def window_class(w):
    try:
        cls = w.get_wm_class()
        if cls:
            parts = [p for p in cls if p]
            if parts:
                return parts[-1]
    except Exception:
        pass
    return ''


def active_window_id(d, root):
    try:
        prop = root.get_full_property(d.intern_atom('_NET_ACTIVE_WINDOW'), X.AnyPropertyType)
        if prop is not None and prop.value is not None and len(prop.value) >= 1:
            val = int(prop.value[0])
            if val:
                return val
    except Exception:
        pass
    return None


def client_window_ids(d, root):
    for prop_name in ('_NET_CLIENT_LIST_STACKING', '_NET_CLIENT_LIST'):
        try:
            prop = root.get_full_property(d.intern_atom(prop_name), X.AnyPropertyType)
        except Exception:
            continue
        if prop is not None and prop.value is not None:
            ids = [int(v) for v in prop.value]
            if ids:
                return ids
    return []


def window_info(d, root, wid, active_id):
    w = d.create_resource_object('window', wid)
    mapped = False
    try:
        attrs = w.get_attributes()
        mapped = attrs.map_state == X.IsViewable
    except Exception:
        pass
    title = ''
    cls = ''
    try:
        title = window_title(d, w)
    except Exception:
        pass
    try:
        cls = window_class(w)
    except Exception:
        pass
    x = y = width = height = 0
    try:
        geo = w.get_geometry()
        width, height = int(geo.width), int(geo.height)
    except Exception:
        pass
    try:
        t = root.translate_coords(w, 0, 0)
        x, y = int(t.x), int(t.y)
    except Exception:
        pass
    return {
        'id': hex(wid),
        'title': title,
        'class': cls,
        'x': x,
        'y': y,
        'width': width,
        'height': height,
        'mapped': mapped,
        'active': active_id == wid,
    }


def collect_windows(d, root):
    active = active_window_id(d, root)
    result = []
    seen = set()
    for wid in reversed(client_window_ids(d, root)):
        if wid in seen:
            continue
        seen.add(wid)
        try:
            info = window_info(d, root, wid, active)
        except Exception:
            continue
        if not info['title'] and not info['class']:
            continue
        result.append(info)
    return active, result


def cmd_windows(params):
    d = connect_display(display_name(params))
    root = d.screen().root
    active, windows = collect_windows(d, root)
    listed = windows if params.get('all') is True else windows[:100]
    result = {'ok': True, 'windows': listed, 'total': len(windows)}
    if active is not None:
        result['active'] = hex(active)
    return result


def cmd_focus(params):
    d = connect_display(display_name(params))
    root = d.screen().root
    wid = params.get('windowId')
    title = params.get('title')
    target = None
    if isinstance(wid, (int, float)) and not isinstance(wid, bool):
        target = int(wid)
    elif isinstance(wid, str) and wid.strip():
        try:
            target = int(wid.strip(), 0)
        except ValueError:
            raise ValueError('windowId must be an integer such as 0x4600003')
    elif isinstance(title, str) and title.strip():
        needle = title.strip().lower()
        _active, windows = collect_windows(d, root)
        for info in windows:
            if needle in info['title'].lower():
                target = int(info['id'], 16)
                break
        if target is None:
            raise ValueError('no window title contains %r' % title)
    else:
        raise ValueError('focus requires windowId or title')

    w = d.create_resource_object('window', target)
    try:
        w.get_attributes()
    except Exception:
        raise ValueError('window %s does not exist' % hex(target))
    msg = xevent.ClientMessage(
        window=target,
        client_type=d.intern_atom('_NET_ACTIVE_WINDOW'),
        data=(32, [1, X.CurrentTime, 0, 0, 0]),
    )
    root.send_event(msg, event_mask=X.SubstructureRedirectMask | X.SubstructureNotifyMask)
    d.sync()
    time.sleep(0.1)
    try:
        w.raise_window()
    except Exception:
        pass
    try:
        w.set_input_focus(X.RevertToParent, X.CurrentTime)
    except Exception:
        pass
    d.sync()
    time.sleep(0.15)
    active = active_window_id(d, root)
    info = window_info(d, root, target, active)
    return {'ok': True, 'window': info}


HANDLERS = {
    'info': cmd_info,
    'screenshot': cmd_screenshot,
    'hash': cmd_hash,
    'clipboard': cmd_clipboard,
    'move': cmd_move,
    'click': cmd_click,
    'drag': cmd_drag,
    'scroll': cmd_scroll,
    'type': cmd_type,
    'key': cmd_key,
    'windows': cmd_windows,
    'focus': cmd_focus,
}


def emit(obj, code=0):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + '\n')
    sys.stdout.flush()
    return code


def daemon_loop():
    global _DAEMON_MODE
    _DAEMON_MODE = True
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        rid = None
        try:
            params = json.loads(raw)
            if not isinstance(params, dict):
                raise ValueError('helper input must be a JSON object')
            rid = params.get('id')
            command = params.get('command')
            handler = HANDLERS.get(command)
            if handler is None:
                raise ValueError('unknown helper command %r' % (command,))
            result = handler(params)
            if not isinstance(result, dict):
                result = {'ok': True, 'value': result}
            result.setdefault('ok', True)
            if rid is not None:
                result['id'] = rid
            emit(result)
        except Exception as exc:
            traceback.print_exc(file=sys.stderr)
            _DISPLAYS.clear()
            message = str(exc).strip() or 'Desktop helper failed.'
            err = {'ok': False, 'error': message, 'code': 'DESKTOP_ERROR'}
            if rid is not None:
                err['id'] = rid
            emit(err)


def main():
    argv = sys.argv
    if len(argv) >= 2 and argv[1] == '--daemon':
        daemon_loop()
        return 0
    if len(argv) >= 2 and argv[1] == '--clipboard-serve':
        if len(argv) < 4:
            return 1
        try:
            ready_fd = int(argv[4]) if len(argv) >= 5 else None
            serve_clipboard(argv[2], argv[3], ready_fd)
            return 0
        except Exception:
            traceback.print_exc(file=sys.stderr)
            return 1
    try:
        raw = sys.stdin.read()
        params = json.loads(raw) if raw.strip() else {}
        if not isinstance(params, dict):
            raise ValueError('helper input must be a JSON object')
        command = params.get('command')
        handler = HANDLERS.get(command)
        if handler is None:
            raise ValueError('unknown helper command %r' % (command,))
        result = handler(params)
        if not isinstance(result, dict):
            result = {'ok': True, 'value': result}
        result.setdefault('ok', True)
        emit(result)
        return 0
    except Exception as exc:
        traceback.print_exc(file=sys.stderr)
        message = str(exc).strip() or 'Desktop helper failed.'
        emit({'ok': False, 'error': message, 'code': 'DESKTOP_ERROR'}, 1)
        return 1


if __name__ == '__main__':
    sys.exit(main())
