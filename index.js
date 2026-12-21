/**
 * DSH desktop-control plugin: observe the X11 desktop and drive the real
 * mouse and keyboard through XTEST / XWarpPointer.
 * @module @local/dsh-plugin-desktop-control
 */

import { spawn } from 'node:child_process'
import { mkdir, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import { HarnessError } from '@deepseek-ai/dsh-error'

const pluginDir = path.dirname(fileURLToPath(import.meta.url))
const helperPath = path.join(pluginDir, 'helper', 'x11.py')

export const name = 'desktop-control'
export const inject = ['tools']

/** Plugin configuration accepted in the DSH bundle patch. */
export const Config = z.object({
  python: z.string().default('python3'),
  display: z.string().default(''),
  input: z.boolean().default(true),
  outputDir: z.string().default(''),
})

class DesktopError extends HarnessError {}

const IMAGE_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attachmentId: { type: 'string', required: true },
    mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], required: true },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    name: { type: 'string' },
    originalDimensions: {
      type: 'object',
      additionalProperties: false,
      properties: {
        width: { type: 'integer', required: true },
        height: { type: 'integer', required: true },
      },
    },
  },
}

const MONITOR_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    index: { type: 'integer', required: true },
    name: { type: 'string', required: true },
    x: { type: 'integer', required: true },
    y: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    primary: { type: 'boolean', required: true },
  },
}

const WINDOW_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    title: { type: 'string', required: true },
    class: { type: 'string', required: true },
    x: { type: 'integer', required: true },
    y: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    mapped: { type: 'boolean', required: true },
    active: { type: 'boolean', required: true },
  },
}

const WAIT_FOR_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    satisfied: { type: 'boolean', required: true },
    elapsedMs: { type: 'integer', required: true },
    checks: { type: 'integer', required: true },
    hash: { type: 'string' },
    matchedWindow: WINDOW_VALUE_SCHEMA,
    activeTitle: { type: 'string' },
    unmet: { type: 'array', items: { type: 'string' } },
  },
}

const SEQUENCE_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    actions: { type: 'integer', required: true },
    results: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
  },
}

const SEQUENCE_ACTION_PARAMETER = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', required: true, enum: ['move', 'click', 'drag', 'scroll', 'type', 'key', 'wait', 'waitFor', 'focus', 'clipboard'], description: 'Action kind. Required fields by kind: move/click → x,y; drag → fromX,fromY,toX,toY; scroll → direction (x,y optional, together); type → text; key → keys; wait → ms; waitFor → at least one of windowTitle, activeTitle, stableMs; focus → windowId or title; clipboard → text.' },
    x: { type: 'integer', description: 'Required root-window x for move and click; optional pointer x for scroll (with y).' },
    y: { type: 'integer', description: 'Required root-window y for move and click; optional pointer y for scroll (with x).' },
    button: { type: 'string', enum: ['left', 'middle', 'right'], description: 'Mouse button for click/drag; defaults to left.' },
    count: { type: 'integer', description: 'Click count 1 to 3 for click; defaults to 1.' },
    fromX: { type: 'integer', description: 'Required root-window start x for drag.' },
    fromY: { type: 'integer', description: 'Required root-window start y for drag.' },
    toX: { type: 'integer', description: 'Required root-window end x for drag.' },
    toY: { type: 'integer', description: 'Required root-window end y for drag.' },
    durationMs: { type: 'integer', description: 'Drag duration in milliseconds, 0 to 10000; defaults to 500.' },
    direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Required scroll wheel direction.' },
    amount: { type: 'integer', description: 'Scroll wheel notches, 1 to 50; defaults to 1.' },
    text: { type: 'string', description: 'Required for type and clipboard. type accepts up to 2000 characters and must fit a 120-second typing budget; clipboard accepts up to 100000 characters.' },
    delayMs: { type: 'integer', description: 'Delay between typed characters in milliseconds, 0 to 1000; defaults to 12.' },
    keys: { type: 'string', description: 'Required key combination for key, for example "ctrl+c" or "Return".' },
    ms: { type: 'integer', description: 'Required wait duration in milliseconds for wait, 1 to 30000.' },
    windowTitle: { type: 'string', description: 'waitFor: wait until a mapped window title contains this case-insensitive substring.' },
    activeTitle: { type: 'string', description: 'waitFor: wait until the active window title contains this case-insensitive substring.' },
    stableMs: { type: 'integer', description: 'waitFor: wait until the screen stops changing for this many milliseconds, 1 to 30000.' },
    cropX: { type: 'integer', description: 'waitFor: optional region x for stability checks; provide all four crop fields.' },
    cropY: { type: 'integer', description: 'waitFor: optional region y for stability checks; provide all four crop fields.' },
    cropWidth: { type: 'integer', description: 'waitFor: optional region width for stability checks; provide all four crop fields.' },
    cropHeight: { type: 'integer', description: 'waitFor: optional region height for stability checks; provide all four crop fields.' },
    timeoutMs: { type: 'integer', description: 'waitFor: maximum wait in milliseconds, 100 to 60000; defaults to 10000.' },
    pollMs: { type: 'integer', description: 'waitFor: polling interval in milliseconds, 50 to 2000; defaults to 200.' },
    windowId: { type: 'string', description: 'focus: required unless title is given; window id such as "0x4600003".' },
    title: { type: 'string', description: 'focus: required unless windowId is given; case-insensitive window title substring.' },
  },
}

function resolveSettings(config) {
  const cfg = config && typeof config === 'object' ? config : {}
  const python = typeof cfg.python === 'string' && cfg.python.trim() !== '' ? cfg.python.trim() : 'python3'
  const display = typeof cfg.display === 'string' ? cfg.display.trim() : ''
  const input = cfg.input !== false
  const dshHome = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME
    : path.join(os.homedir(), '.dsh')
  const rawOut = typeof cfg.outputDir === 'string' ? cfg.outputDir.trim() : ''
  const outputDir = rawOut === ''
    ? path.join(dshHome, 'desktop-control', 'shots')
    : path.isAbsolute(rawOut)
      ? rawOut
      : path.resolve(dshHome, rawOut)
  return { python, display, input, outputDir }
}

function createHelperClient(settings, helperPath) {
  let child = null
  let buffer = ''
  let stderr = ''
  let nextId = 1
  let disposed = false
  const pending = new Map()

  const cleanupEntry = entry => {
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    if (entry.signal !== undefined && entry.onAbort !== undefined) {
      entry.signal.removeEventListener('abort', entry.onAbort)
    }
  }

  const rejectAll = error => {
    const entries = [...pending.values()]
    pending.clear()
    for (const entry of entries) {
      cleanupEntry(entry)
      entry.reject(error)
    }
  }

  const kill = error => {
    const target = child
    child = null
    buffer = ''
    stderr = ''
    if (target !== null) {
      try { target.kill('SIGKILL') } catch { /* ignore */ }
    }
    if (error !== undefined) rejectAll(error)
  }

  const ensureChild = () => {
    if (child !== null) return child
    const proc = spawn(settings.python, [helperPath, '--daemon'], { stdio: ['pipe', 'pipe', 'pipe'] })
    child = proc
    proc.stdout.setEncoding('utf8')
    proc.stderr.setEncoding('utf8')
    proc.stdout.on('data', chunk => {
      if (child !== proc) return
      buffer += chunk
      let newline
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (line === '') continue
        let parsed
        try { parsed = JSON.parse(line) } catch { continue }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
        const entry = pending.get(parsed.id)
        if (entry === undefined) continue
        pending.delete(parsed.id)
        cleanupEntry(entry)
        if (parsed.ok === true) entry.resolve(parsed)
        else if (typeof parsed.error === 'string') entry.reject(new DesktopError(parsed.error, 'DESKTOP_HELPER_ERROR'))
        else entry.reject(new DesktopError('Desktop helper returned an invalid response.', 'DESKTOP_HELPER_FAILED'))
      }
    })
    proc.stderr.on('data', chunk => {
      if (child === proc) stderr = (stderr + chunk).slice(-4000)
    })
    proc.stdin.on('error', () => { /* child may exit before reading */ })
    proc.on('error', error => {
      if (child !== proc) return
      kill(new DesktopError(`Failed to start desktop helper (${settings.python}): ${error.message}`, 'DESKTOP_HELPER_SPAWN'))
    })
    proc.on('close', code => {
      if (child !== proc) return
      const detail = (stderr.trim() !== '' ? stderr.trim() : 'no output').slice(0, 800)
      kill(new DesktopError(`Desktop helper exited unexpectedly (exit ${code ?? 'unknown'}): ${detail}`, 'DESKTOP_HELPER_FAILED'))
    })
    return proc
  }

  const request = (payload, signal, timeoutMs) => {
    if (disposed) {
      return Promise.reject(new DesktopError('The desktop-control plugin is no longer active.', 'DESKTOP_HELPER_FAILED'))
    }
    if (signal !== undefined && signal.aborted) {
      return Promise.reject(new DesktopError('Desktop action was cancelled.', 'DESKTOP_ABORTED'))
    }
    let proc
    try {
      proc = ensureChild()
    } catch (error) {
      return Promise.reject(new DesktopError(`Failed to start desktop helper (${settings.python}): ${error.message}`, 'DESKTOP_HELPER_SPAWN'))
    }
    const id = nextId++
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: undefined, signal, onAbort: undefined }
      if (timeoutMs !== undefined && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (!pending.has(id)) return
          kill(new DesktopError(`Desktop helper timed out after ${timeoutMs}ms.`, 'DESKTOP_TIMEOUT'))
        }, timeoutMs)
      }
      if (signal !== undefined) {
        entry.onAbort = () => {
          if (!pending.has(id)) return
          kill(new DesktopError('Desktop action was cancelled.', 'DESKTOP_ABORTED'))
        }
        signal.addEventListener('abort', entry.onAbort, { once: true })
      }
      pending.set(id, entry)
      try {
        proc.stdin.write(JSON.stringify({ ...payload, id }) + '\n')
      } catch {
        if (pending.has(id)) {
          kill(new DesktopError('Failed to send input to the desktop helper.', 'DESKTOP_HELPER_FAILED'))
        }
      }
    })
  }

  const dispose = () => {
    disposed = true
    kill(new DesktopError('The desktop-control plugin is no longer active.', 'DESKTOP_HELPER_FAILED'))
  }

  return { request, dispose }
}

function withDisplay(settings, payload) {
  return settings.display === '' ? payload : { ...payload, display: settings.display }
}

function requireInput(settings) {
  if (!settings.input) {
    throw new DesktopError(
      'Desktop input is disabled by the desktop-control plugin configuration (input: false). Enable input to use mouse, keyboard, focus and clipboard tools.',
      'DESKTOP_INPUT_DISABLED',
    )
  }
}

async function tryAttachImage(ctx, exec, filePath) {
  try {
    const llm = ctx.get('llm')
    const attachments = ctx.get('attachments')
    if (llm === undefined || attachments === undefined) return { status: 'unavailable' }
    const routed = exec.agent?.session.requestHeader()?.config
    const provider = routed?.provider ?? exec.agent?.options.provider
    const model = routed?.model ?? exec.agent?.options.model
    if (provider === undefined || model === undefined) return { status: 'unavailable' }
    const active = await llm.resolveModelInfo(provider, model, exec.signal)
    if (active?.inputModalities === undefined || !active.inputModalities.includes('image')) return { status: 'unavailable' }
    const data = await readFile(filePath)
    const ext = path.extname(filePath).toLowerCase()
    const mediaType = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png'
    const ref = await attachments.saveImage({
      data: new Uint8Array(data),
      mediaType,
      name: path.basename(filePath),
    })
    const image = {
      attachmentId: ref.attachmentId,
      mediaType: ref.mediaType,
      bytes: ref.bytes,
      width: ref.width,
      height: ref.height,
    }
    if (ref.name !== undefined) image.name = ref.name
    if (ref.originalDimensions !== undefined) {
      image.originalDimensions = {
        width: ref.originalDimensions.width,
        height: ref.originalDimensions.height,
      }
    }
    return { status: 'attached', image }
  } catch {
    if (exec.signal?.aborted) {
      throw new DesktopError('Desktop action was cancelled.', 'DESKTOP_ABORTED')
    }
    return { status: 'failed' }
  }
}

function formatMonitors(monitors) {
  return monitors
    .map(m => `${m.index}: ${m.name} ${m.width}x${m.height} at (${m.x},${m.y})${m.primary ? ' primary' : ''}`)
    .join('; ')
}

function renderScreenshot(_args, value) {
  const lines = []
  const whole = value.x === 0 && value.y === 0 && value.width === value.rootWidth && value.height === value.rootHeight
  lines.push(`Screenshot saved to ${value.path} (${value.imageWidth}x${value.imageHeight} px).`)
  if (whole) {
    lines.push(`The capture covers the whole desktop (${value.rootWidth}x${value.rootHeight} root pixels).`)
  } else {
    lines.push(`The capture covers root region x=${value.x}, y=${value.y}, ${value.width}x${value.height} root pixels.`)
  }
  const finalW = value.image !== undefined ? value.image.width : value.imageWidth
  const finalH = value.image !== undefined ? value.image.height : value.imageHeight
  if (finalW !== value.width || finalH !== value.height) {
    const fx = (value.width / finalW).toFixed(2)
    const fy = (value.height / finalH).toFixed(2)
    const what = value.image !== undefined ? 'The attached image' : 'The saved image'
    lines.push(`${what} is ${finalW}x${finalH} px; multiply image pixel coordinates by ${fx} (x) and ${fy} (y), then add the region offset (${value.x}, ${value.y}) to get root coordinates for the desktop tools.`)
  } else {
    lines.push(`Image pixels match root pixels in this capture; add the region offset (${value.x}, ${value.y}) to image coordinates for the desktop tools.`)
  }
  lines.push(`Pointer: (${value.pointer.x}, ${value.pointer.y}).`)
  lines.push(`Monitors: ${formatMonitors(value.monitors)}.`)
  if (value.imageStatus === 'unavailable') {
    lines.push('The image was not attached to this result because the calling model route does not accept images or no attachment service is available; the saved image is at the path above.')
  } else if (value.imageStatus === 'failed') {
    lines.push('The image could not be attached to this result because attachment storage failed; the saved image is at the path above.')
  }
  const blocks = [{ type: 'text', text: lines.join('\n') }]
  if (value.image !== undefined) {
    blocks.push({ type: 'image', attachment: value.image })
  }
  return blocks
}

function renderWindows(_args, value) {
  if (value.windows.length === 0) {
    return [{ type: 'text', text: 'No top-level windows were found in the window manager client list.' }]
  }
  const lines = value.windows.map(w =>
    `${w.active ? '*' : ' '} ${w.id}${w.mapped ? '' : ' [unmapped]'} "${w.title}" (${w.class}) at (${w.x},${w.y}) ${w.width}x${w.height}`,
  )
  const shown = value.windows.length < value.total ? `, showing first ${value.windows.length}` : ''
  const head = `Windows in client-list order (topmost first when the window manager exposes a stacking list; * = active) — ${value.total} total${value.active === undefined ? '' : `, active ${value.active}`}${shown}:`
  return [{ type: 'text', text: [head, ...lines].join('\n') }]
}

function renderFocus(_args, value) {
  const w = value.window
  const confirmed = w.active ? 'active=true' : 'active=false (the window manager has not confirmed activation)'
  return [{
    type: 'text',
    text: `Requested focus on ${w.id} "${w.title}" (${w.class}) at (${w.x},${w.y}) ${w.width}x${w.height}; mapped=${w.mapped}, ${confirmed}.`,
  }]
}

function formatWindow(w) {
  return `${w.id} "${w.title}" (${w.class}) at (${w.x},${w.y}) ${w.width}x${w.height}${w.mapped ? '' : ' [unmapped]'}${w.active ? ' [active]' : ''}`
}

function renderWaitFor(_args, value) {
  const lines = []
  lines.push(value.satisfied
    ? `Wait condition met after ${value.elapsedMs}ms (${value.checks} checks).`
    : `Wait condition was NOT met within ${value.elapsedMs}ms (${value.checks} checks).`)
  if (value.unmet !== undefined && value.unmet.length > 0) {
    lines.push(`Unmet conditions: ${value.unmet.join(', ')}.`)
  }
  if (value.matchedWindow !== undefined) lines.push(`Matched window: ${formatWindow(value.matchedWindow)}.`)
  if (value.activeTitle !== undefined) lines.push(`Active window title: "${value.activeTitle}".`)
  if (value.hash !== undefined) lines.push(`Screen hash: ${value.hash}.`)
  return [{ type: 'text', text: lines.join('\n') }]
}

function formatSequenceResult(r) {
  switch (r.action) {
    case 'move': return `Pointer moved to (${r.x}, ${r.y})`
    case 'click': return `Clicked ${r.button} x${r.count} at (${r.x}, ${r.y})`
    case 'drag': return `Dragged ${r.button} from (${r.fromX}, ${r.fromY}) to (${r.toX}, ${r.toY})`
    case 'scroll': return `Scrolled ${r.direction} x${r.amount}; pointer at (${r.x}, ${r.y})`
    case 'type': return `Typed ${r.characters} characters`
    case 'key': return `Pressed ${r.keys}`
    case 'wait': return `Waited ${r.ms}ms`
    case 'waitFor': {
      let text = `Wait condition met after ${r.elapsedMs}ms (${r.checks} checks)`
      if (r.matchedWindow !== undefined) text += `; matched ${formatWindow(r.matchedWindow)}`
      if (r.activeTitle !== undefined) text += `; active window "${r.activeTitle}"`
      return text
    }
    case 'focus': return `Requested focus on ${formatWindow(r.window)}`
    case 'clipboard': return `Copied ${r.characters} characters to the clipboard`
    default: return r.action
  }
}

function renderSequence(_args, value) {
  const lines = [`Completed ${value.actions} sequenced action(s).`]
  for (const r of value.results) {
    lines.push(`${r.index}. ${formatSequenceResult(r)}`)
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal !== undefined && signal.aborted) {
      reject(new DesktopError('Desktop action was cancelled.', 'DESKTOP_ABORTED'))
      return
    }
    const timer = setTimeout(() => {
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      resolve()
    }, Math.max(0, ms))
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DesktopError('Desktop action was cancelled.', 'DESKTOP_ABORTED'))
    }
    if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
  })
}

function normalizeWaitFor(args, prefix) {
  const errors = []
  const out = { timeoutMs: 10000, pollMs: 200, stableMs: 0 }
  if (args.windowTitle !== undefined) {
    if (typeof args.windowTitle !== 'string' || args.windowTitle.trim() === '') errors.push(`${prefix}windowTitle must be a non-empty string`)
    else out.windowTitle = args.windowTitle.trim()
  }
  if (args.activeTitle !== undefined) {
    if (typeof args.activeTitle !== 'string' || args.activeTitle.trim() === '') errors.push(`${prefix}activeTitle must be a non-empty string`)
    else out.activeTitle = args.activeTitle.trim()
  }
  if (args.stableMs !== undefined) {
    if (!Number.isInteger(args.stableMs) || args.stableMs < 1 || args.stableMs > 30000) errors.push(`${prefix}stableMs must be an integer between 1 and 30000`)
    else out.stableMs = args.stableMs
  }
  const cropKeys = ['cropX', 'cropY', 'cropWidth', 'cropHeight']
  const cropGiven = cropKeys.filter(key => args[key] !== undefined)
  if (cropGiven.length > 0) {
    if (cropGiven.length !== cropKeys.length) {
      errors.push(`${prefix}provide all of cropX, cropY, cropWidth and cropHeight, or none`)
    } else if (cropKeys.some(key => !Number.isInteger(args[key]))) {
      errors.push(`${prefix}cropX, cropY, cropWidth and cropHeight must be integers`)
    } else if (args.cropWidth <= 0 || args.cropHeight <= 0) {
      errors.push(`${prefix}cropWidth and cropHeight must be positive`)
    } else if (out.stableMs === 0) {
      errors.push(`${prefix}cropX/cropY/cropWidth/cropHeight require stableMs`)
    } else {
      out.crop = { x: args.cropX, y: args.cropY, width: args.cropWidth, height: args.cropHeight }
    }
  }
  if (args.timeoutMs !== undefined) {
    if (!Number.isInteger(args.timeoutMs) || args.timeoutMs < 100 || args.timeoutMs > 60000) errors.push(`${prefix}timeoutMs must be an integer between 100 and 60000`)
    else out.timeoutMs = args.timeoutMs
  }
  if (args.pollMs !== undefined) {
    if (!Number.isInteger(args.pollMs) || args.pollMs < 50 || args.pollMs > 2000) errors.push(`${prefix}pollMs must be an integer between 50 and 2000`)
    else out.pollMs = args.pollMs
  }
  if (out.stableMs > 0 && out.stableMs + out.pollMs > out.timeoutMs) {
    errors.push(`${prefix}stableMs plus pollMs must not exceed timeoutMs (${out.timeoutMs}); increase timeoutMs or lower stableMs/pollMs`)
  }
  if (out.windowTitle === undefined && out.activeTitle === undefined && out.stableMs === 0) {
    errors.push(`${prefix}provide at least one condition: windowTitle, activeTitle or stableMs`)
  }
  if (errors.length > 0) throw new ToolArgsError(errors)
  return out
}

/**
 * Register the desktop-control tools for this DSH composition.
 * @param ctx - Cordis context providing the tool registry.
 * @param config - Validated plugin configuration.
 */
export function apply(ctx, config) {
  const settings = resolveSettings(config)
  const helper = createHelperClient(settings, helperPath)
  const call = (payload, signal, timeoutMs) => helper.request(withDisplay(settings, payload), signal, timeoutMs)
  ctx.effect(() => () => helper.dispose(), 'desktop-control helper')

  const waitCondition = async (opts, signal) => {
    const start = Date.now()
    const needWindows = opts.windowTitle !== undefined || opts.activeTitle !== undefined
    const needHash = opts.stableMs > 0
    let checks = 0
    let lastHash
    let stableStart = 0
    let hash
    while (true) {
      if (signal !== undefined && signal.aborted) {
        throw new DesktopError('Desktop action was cancelled.', 'DESKTOP_ABORTED')
      }
      checks += 1
      let matchedWindow
      let activeTitle
      let windowOk = true
      let activeOk = true
      if (needWindows) {
        const result = await call({ command: 'windows', all: true }, signal, 5000)
        const activeWin = result.windows.find(w => w.active)
        if (activeWin !== undefined) activeTitle = activeWin.title
        if (opts.windowTitle !== undefined) {
          const needle = opts.windowTitle.toLowerCase()
          matchedWindow = result.windows.find(w => w.mapped && w.title.toLowerCase().includes(needle))
          if (matchedWindow === undefined) windowOk = false
        }
        if (opts.activeTitle !== undefined) {
          const needle = opts.activeTitle.toLowerCase()
          if (activeWin === undefined || !activeWin.title.toLowerCase().includes(needle)) activeOk = false
        }
      }
      let stableOk = true
      if (needHash) {
        const payload = { command: 'hash' }
        if (opts.crop !== undefined) {
          payload.cropX = opts.crop.x
          payload.cropY = opts.crop.y
          payload.cropWidth = opts.crop.width
          payload.cropHeight = opts.crop.height
        }
        const result = await call(payload, signal, 10000)
        hash = result.hash
        const now = Date.now()
        if (lastHash === result.hash) {
          stableOk = now - stableStart >= opts.stableMs
        } else {
          lastHash = result.hash
          stableStart = now
          stableOk = false
        }
      }
      const elapsedMs = Date.now() - start
      const base = {
        elapsedMs,
        checks,
        ...(hash !== undefined ? { hash } : {}),
        ...(matchedWindow !== undefined ? { matchedWindow } : {}),
        ...(activeTitle !== undefined ? { activeTitle } : {}),
      }
      if (windowOk && activeOk && stableOk) {
        return { satisfied: true, ...base }
      }
      if (elapsedMs >= opts.timeoutMs) {
        const unmet = []
        if (!windowOk) unmet.push('windowTitle')
        if (!activeOk) unmet.push('activeTitle')
        if (!stableOk) unmet.push('stableMs')
        return { satisfied: false, ...base, ...(unmet.length > 0 ? { unmet } : {}) }
      }
      await sleepAbortable(Math.min(opts.pollMs, Math.max(0, opts.timeoutMs - elapsedMs)), signal)
    }
  }

  ctx.tools.register(defineTool({
    name: 'desktop_screenshot',
    description: 'Capture the current X11 desktop as an image and return it (when the calling model route accepts images) with monitor and pointer information. Use this before clicking or typing so coordinates come from what is actually on screen. Captures the whole virtual desktop by default; pass monitor, or a crop region in root coordinates, to capture part of the screen. Captures are saved as JPEG or PNG under the plugin output directory and sent to the active model provider. The saved image is downscaled to maxWidth (default 1280) and JPEG-encoded by default to reduce latency and token cost; pass maxWidth 0 and format png for full-fidelity text. Coordinates returned in the text are root-window pixels for the other desktop_* tools. Requires X11 with python3 + python-xlib, ImageMagick import and Pillow on the machine running DSH.',
    parameters: {
      monitor: { type: 'integer', description: 'Optional xrandr monitor index (0-based) to capture only that monitor; omit to capture the whole desktop; cannot be combined with a crop region.' },
      cropX: { type: 'integer', description: 'Optional root-window x of the region to capture; provide all four crop fields together.' },
      cropY: { type: 'integer', description: 'Optional root-window y of the region to capture; provide all four crop fields together.' },
      cropWidth: { type: 'integer', description: 'Optional width of the region to capture; provide all four crop fields together.' },
      cropHeight: { type: 'integer', description: 'Optional height of the region to capture; provide all four crop fields together.' },
      maxWidth: { type: 'integer', description: 'Maximum saved image width in pixels; 0 disables resizing; defaults to 1280.' },
      format: { type: 'string', enum: ['jpeg', 'png'], description: 'Saved image format; defaults to jpeg.' },
      quality: { type: 'integer', description: 'JPEG quality from 1 to 95; defaults to 80.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          width: { type: 'integer', required: true },
          height: { type: 'integer', required: true },
          imageWidth: { type: 'integer', required: true },
          imageHeight: { type: 'integer', required: true },
          x: { type: 'integer', required: true },
          y: { type: 'integer', required: true },
          rootWidth: { type: 'integer', required: true },
          rootHeight: { type: 'integer', required: true },
          monitors: { type: 'array', required: true, items: MONITOR_VALUE_SCHEMA },
          pointer: {
            type: 'object',
            required: true,
            additionalProperties: false,
            properties: {
              x: { type: 'integer', required: true },
              y: { type: 'integer', required: true },
            },
          },
          image: IMAGE_VALUE_SCHEMA,
          imageStatus: { type: 'string', required: true, enum: ['attached', 'unavailable', 'failed'] },
        },
      },
      render: renderScreenshot,
    },
    isConcurrencySafe: () => true,
    timeoutMs: 30000,
    async execute(args, exec) {
      const errors = []
      if (args.monitor !== undefined && (!Number.isInteger(args.monitor) || args.monitor < 0)) {
        errors.push('monitor must be a non-negative integer')
      }
      const cropKeys = ['cropX', 'cropY', 'cropWidth', 'cropHeight']
      const cropGiven = cropKeys.filter(key => args[key] !== undefined)
      if (cropGiven.length > 0) {
        if (cropGiven.length !== cropKeys.length) {
          errors.push('provide all of cropX, cropY, cropWidth and cropHeight, or none')
        } else if (cropKeys.some(key => !Number.isInteger(args[key]))) {
          errors.push('cropX, cropY, cropWidth and cropHeight must be integers')
        } else if (args.cropWidth <= 0 || args.cropHeight <= 0) {
          errors.push('cropWidth and cropHeight must be positive')
        }
        if (args.monitor !== undefined) {
          errors.push('provide either monitor or a crop region, not both')
        }
      }
      const maxWidth = args.maxWidth ?? 1280
      if (!Number.isInteger(maxWidth) || maxWidth < 0 || maxWidth > 8192) {
        errors.push('maxWidth must be an integer between 0 and 8192')
      }
      const format = args.format ?? 'jpeg'
      const quality = args.quality ?? 80
      if (!Number.isInteger(quality) || quality < 1 || quality > 95) {
        errors.push('quality must be an integer between 1 and 95')
      }
      if (errors.length > 0) throw new ToolArgsError(errors)
      await mkdir(settings.outputDir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const ext = format === 'png' ? '.png' : '.jpg'
      const outPath = path.join(settings.outputDir, `shot-${stamp}-${Math.random().toString(36).slice(2, 8)}${ext}`)
      const payload = { command: 'screenshot', out: outPath, format, maxWidth, quality }
      if (args.monitor !== undefined) payload.monitor = args.monitor
      if (cropGiven.length === cropKeys.length) {
        payload.cropX = args.cropX
        payload.cropY = args.cropY
        payload.cropWidth = args.cropWidth
        payload.cropHeight = args.cropHeight
      }
      const result = await call(payload, exec.signal, 25000)
      const attachment = await tryAttachImage(ctx, exec, result.path)
      return {
        path: result.path,
        width: result.width,
        height: result.height,
        imageWidth: result.imageWidth,
        imageHeight: result.imageHeight,
        x: result.x,
        y: result.y,
        rootWidth: result.rootWidth,
        rootHeight: result.rootHeight,
        monitors: result.monitors,
        pointer: result.pointer,
        imageStatus: attachment.status,
        ...(attachment.image === undefined ? {} : { image: attachment.image }),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'desktop_windows',
    description: 'List top-level X11 windows from the window manager client list with window id, title, class, position, size, mapped state and focus state. Order is topmost first when the window manager exposes a stacking list (_NET_CLIENT_LIST_STACKING), otherwise mapping order. Up to 100 windows are returned. Use it to find a window for desktop_focus_window.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          active: { type: 'string' },
          windows: { type: 'array', required: true, items: WINDOW_VALUE_SCHEMA },
          total: { type: 'integer', required: true },
        },
      },
      render: renderWindows,
    },
    isConcurrencySafe: () => true,
    timeoutMs: 15000,
    async execute(_args, exec) {
      const result = await call({ command: 'windows' }, exec.signal, 10000)
      return {
        ...(result.active === undefined ? {} : { active: result.active }),
        windows: result.windows,
        total: result.total,
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'desktop_focus_window',
    description: 'Focus and raise an X11 window by windowId (from desktop_windows) or by a case-insensitive title substring. Prefer windowId when titles are ambiguous; with title, the first matching window in the desktop_windows list is focused (topmost when stacking order is available). This changes which window receives keyboard input and requires desktop input to be enabled.',
    parameters: {
      windowId: { type: 'string', description: 'Window id such as "0x4600003" from desktop_windows.' },
      title: { type: 'string', description: 'Case-insensitive substring of the target window title.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          window: { ...WINDOW_VALUE_SCHEMA, required: true },
        },
      },
      render: renderFocus,
    },
    timeoutMs: 15000,
    async execute(args, exec) {
      requireInput(settings)
      const windowId = args.windowId?.trim() ?? ''
      const title = args.title?.trim() ?? ''
      if (windowId === '' && title === '') {
        throw new ToolArgsError(['provide windowId or title to focus a window'])
      }
      const payload = { command: 'focus' }
      if (windowId !== '') payload.windowId = windowId
      else payload.title = title
      const result = await call(payload, exec.signal, 10000)
      return { window: result.window }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'desktop_move',
    description: 'Move the real X11 mouse pointer to absolute root-window coordinates (x, y), clamped to the desktop bounds. Coordinates come from desktop_screenshot and affect the physical pointer on the user desktop.',
    parameters: {
      x: { type: 'integer', required: true, description: 'Root-window x coordinate in pixels.' },
      y: { type: 'integer', required: true, description: 'Root-window y coordinate in pixels.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          x: { type: 'integer', required: true },
          y: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Pointer moved to (${value.x}, ${value.y}).` }],
    },
    timeoutMs: 15000,
    async execute(args, exec) {
      requireInput(settings)
      const result = await call({ command: 'move', x: args.x, y: args.y }, exec.signal, 10000)
      return { x: result.x, y: result.y }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'desktop_click',
    description: 'Move the real X11 mouse pointer to (x, y) and click the specified button (left, middle or right) up to 3 times. This dispatches real input to whatever is under the pointer on the user desktop.',
    parameters: {
      x: { type: 'integer', required: true, description: 'Root-window x coordinate in pixels.' },
      y: { type: 'integer', required: true, description: 'Root-window y coordinate in pixels.' },
      button: { type: 'string', enum: ['left', 'middle', 'right'], description: 'Mouse button; defaults to left.' },
      count: { type: 'integer', description: 'Number of clicks, 1 to 3; defaults to 1.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          x: { type: 'integer', required: true },
          y: { type: 'integer', required: true },
          button: { type: 'string', required: true, enum: ['left', 'middle', 'right'] },
          count: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `Clicked ${value.button} x${value.count} at (${value.x}, ${value.y}).`,
      }],
    },
    timeoutMs: 15000,
    async execute(args, exec) {
      requireInput(settings)
      const button = args.button ?? 'left'
      const count = args.count ?? 1
      if (!Number.isInteger(count) || count < 1 || count > 3) {
        throw new ToolArgsError(['count must be an integer between 1 and 3'])
      }
      const result = await call({
        command: 'click', x: args.x, y: args.y, button, count,
      }, exec.signal, 10000)
      return { x: result.x, y: result.y, button: result.button, count: result.count }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'desktop_drag',
    description: 'Press a mouse button at (fromX, fromY), move the real X11 pointer to (toX, toY) over durationMs, then release. Coordinates are absolute root-window pixels. This performs a real drag on the user desktop.',
    parameters: {
      fromX: { type: 'integer', required: true, description: 'Root-window starting x coordinate in pixels.' },
      fromY: { type: 'integer', required: true, description: 'Root-window starting y coordinate in pixels.' },
      toX: { type: 'integer', required: true, description: 'Root-window ending x coordinate in pixels.' },
      toY: { type: 'integer', required: true, description: 'Root-window ending y coordinate in pixels.' },
      button: { type: 'string', enum: ['left', 'middle', 'right'], description: 'Mouse button; defaults to left.' },
      durationMs: { type: 'integer', description: 'Drag duration in milliseconds, 0 to 10000; defaults to 500.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          fromX: { type: 'integer', required: true },
          fromY: { type: 'integer', required: true },
          toX: { type: 'integer', required: true },
          toY: { type: 'integer', required: true },
          button: { type: 'string', required: true, enum: ['left', 'middle', 'right'] },
          x: { type: 'integer', required: true },
          y: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `Dragged ${value.button} from (${value.fromX}, ${value.fromY}) to (${value.toX}, ${value.toY}); pointer now at (${value.x}, ${value.y}).`,
      }],
    },
    timeoutMs: 20000,
    async execute(args, exec) {
      requireInput(settings)
      const button = args.button ?? 'left'
      const durationMs = args.durationMs ?? 500
      if (!Number.isInteger(durationMs) || durationMs < 0 || durationMs > 10000) {
        throw new ToolArgsError(['durationMs must be an integer between 0 and 10000'])
      }
      const result = await call({
        command: 'drag',
        fromX: args.fromX,
        fromY: args.fromY,
        toX: args.toX,
        toY: args.toY,
        button,
        durationMs,
      }, exec.signal, 15000)
      return {
        fromX: result.fromX,
        fromY: result.fromY,
        toX: result.toX,
        toY: result.toY,
        button: result.button,
        x: result.x,
        y: result.y,
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'desktop_scroll',
    description: 'Scroll the real X11 mouse wheel (buttons 4-7) up, down, left or right by amount notches, optionally moving the pointer to (x, y) first. This dispatches real input at the current pointer position.',
    parameters: {
      direction: { type: 'string', required: true, enum: ['up', 'down', 'left', 'right'], description: 'Scroll direction.' },
      amount: { type: 'integer', description: 'Number of notches, 1 to 50; defaults to 1.' },
      x: { type: 'integer', description: 'Optional root-window x coordinate to move the pointer to before scrolling.' },
      y: { type: 'integer', description: 'Optional root-window y coordinate to move the pointer to before scrolling; provide together with x.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          direction: { type: 'string', required: true, enum: ['up', 'down', 'left', 'right'] },
          amount: { type: 'integer', required: true },
          x: { type: 'integer', required: true },
          y: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `Scrolled ${value.direction} x${value.amount}; pointer at (${value.x}, ${value.y}).`,
      }],
    },
    timeoutMs: 15000,
    async execute(args, exec) {
      requireInput(settings)
      const amount = args.amount ?? 1
      if (!Number.isInteger(amount) || amount < 1 || amount > 50) {
        throw new ToolArgsError(['amount must be an integer between 1 and 50'])
      }
      if ((args.x === undefined) !== (args.y === undefined)) {
        throw new ToolArgsError(['provide both x and y, or neither'])
      }
      const payload = { command: 'scroll', direction: args.direction, amount }
      if (args.x !== undefined && args.y !== undefined) {
        payload.x = args.x
        payload.y = args.y
      }
      const result = await call(payload, exec.signal, 10000)
      return { direction: result.direction, amount: result.amount, x: result.x, y: result.y }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'desktop_type',
    description: 'Type text as real X11 keyboard input into the currently focused window, so focus the target window with desktop_focus_window or desktop_click first. Supports newline and tab; characters missing from the current keyboard layout are sent by temporarily remapping an unused keycode. Each call must fit a 120-second typing budget; split longer text into multiple calls. This affects the user desktop.',
    parameters: {
      text: { type: 'string', required: true, description: 'Text to type; at most 2000 characters, and the estimated typing time must fit within 120 seconds (roughly 780 characters at delayMs=0, or 720 at the default 12 ms).' },
      delayMs: { type: 'integer', description: 'Delay between characters in milliseconds, 0 to 1000; defaults to 12.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          characters: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Typed ${value.characters} characters.` }],
    },
    timeoutMs: 150000,
    async execute(args, exec) {
      requireInput(settings)
      if (args.text.length === 0) {
        throw new ToolArgsError(['text must be a non-empty string'])
      }
      if (args.text.length > 2000) {
        throw new ToolArgsError(['text must be at most 2000 characters'])
      }
      const delayMs = args.delayMs ?? 12
      if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 1000) {
        throw new ToolArgsError(['delayMs must be an integer between 0 and 1000'])
      }
      const estimatedMs = args.text.length * (delayMs + 150) + 2000
      if (estimatedMs > 120000) {
        throw new ToolArgsError(['estimated typing time for this text and delayMs exceeds the 120-second budget; split the text into shorter calls or lower delayMs'])
      }
      const payload = { command: 'type', text: args.text, delayMs }
      const result = await call(payload, exec.signal, Math.min(135000, estimatedMs + 10000))
      return { characters: result.characters }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'desktop_key',
    description: 'Press a keyboard combination as real X11 input in the currently focused window, for example "ctrl+c", "alt+tab", "Return", "F5" or "ctrl+shift+t". Modifiers: ctrl, shift, alt, super (win/meta/cmd aliases). Use "plus" for the + key itself. This affects the user desktop.',
    parameters: {
      keys: { type: 'string', required: true, description: 'Key combination such as "ctrl+c", "alt+tab", "Return" or "ctrl+shift+t".' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          keys: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Pressed ${value.keys}.` }],
    },
    timeoutMs: 15000,
    async execute(args, exec) {
      requireInput(settings)
      const keys = args.keys.trim()
      if (keys === '') {
        throw new ToolArgsError(['keys must be a non-empty key combination'])
      }
      const result = await call({ command: 'key', keys }, exec.signal, 10000)
      return { keys: result.keys }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'desktop_wait_for',
    description: 'Wait locally until a desktop condition holds, polling the X11 window list and/or a cheap downscaled screen hash; this avoids extra model turns while an action finishes. Conditions are combined with AND: windowTitle (a mapped window title contains the substring, case-insensitive), activeTitle (the active window title contains the substring), and stableMs (the screen, or the optional crop region, stops changing for that many milliseconds). Returns a short text summary and never returns an image. No OCR is performed. Defaults: timeoutMs 10000, pollMs 200. Allowed even when input is false.',
    parameters: {
      windowTitle: { type: 'string', description: 'Wait until a mapped window title contains this case-insensitive substring.' },
      activeTitle: { type: 'string', description: 'Wait until the active window title contains this case-insensitive substring.' },
      stableMs: { type: 'integer', description: 'Wait until the screen stops changing for this many milliseconds (1 to 30000).' },
      cropX: { type: 'integer', description: 'Optional root-window x of the region whose stability is observed; provide all four crop fields; requires stableMs.' },
      cropY: { type: 'integer', description: 'Optional root-window y of the region whose stability is observed; provide all four crop fields; requires stableMs.' },
      cropWidth: { type: 'integer', description: 'Optional width of the region whose stability is observed; provide all four crop fields; requires stableMs.' },
      cropHeight: { type: 'integer', description: 'Optional height of the region whose stability is observed; provide all four crop fields; requires stableMs.' },
      timeoutMs: { type: 'integer', description: 'Maximum wait in milliseconds, 100 to 60000; defaults to 10000.' },
      pollMs: { type: 'integer', description: 'Polling interval in milliseconds, 50 to 2000; defaults to 200.' },
    },
    output: {
      schema: WAIT_FOR_VALUE_SCHEMA,
      render: renderWaitFor,
    },
    isConcurrencySafe: () => true,
    timeoutMs: 65000,
    async execute(args, exec) {
      const opts = normalizeWaitFor(args, '')
      return waitCondition(opts, exec.signal)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'desktop_clipboard_set',
    description: 'Put plain text on the X11 CLIPBOARD selection so the focused application can paste it with desktop_key "ctrl+v" or a desktop_sequence. This replaces the current clipboard contents. The text is served by a detached background helper process for up to 10 minutes, or until another clipboard write or the user copies something else. Requires desktop input to be enabled (input: false disables it).',
    parameters: {
      text: { type: 'string', required: true, description: 'Text to place on the clipboard; at most 100000 characters.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          characters: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Copied ${value.characters} characters to the X11 clipboard. Paste with desktop_key "ctrl+v".` }],
    },
    timeoutMs: 15000,
    async execute(args, exec) {
      requireInput(settings)
      if (typeof args.text !== 'string' || args.text.length === 0) {
        throw new ToolArgsError(['text must be a non-empty string'])
      }
      if (args.text.length > 100000) {
        throw new ToolArgsError(['text must be at most 100000 characters'])
      }
      const result = await call({ command: 'clipboard', text: args.text }, exec.signal, 10000)
      return { characters: result.characters }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'desktop_sequence',
    description: 'Run a list of desktop actions in one tool call, in order, without returning to the model between actions. Actions: move (x,y), click (x,y,button,count), drag (fromX,fromY,toX,toY,button,durationMs), scroll (direction,amount,x?,y?), type (text,delayMs), key (keys), wait (ms), waitFor (windowTitle/activeTitle/stableMs/crop*/timeoutMs/pollMs), focus (windowId or title), clipboard (text). Action parameters are validated before any input is sent, but runtime errors (for example a missing focus target or a failed clipboard helper) stop the sequence at the failing action and earlier actions may already have taken effect. Execution stops on the first failure or unmet waitFor and reports which action failed (1-based position). Total estimated time must stay within 300 seconds. Use waitFor after actions that open a window or load content instead of taking a screenshot just to check. Mouse, keyboard, focus and clipboard actions require desktop input enabled (input: false disables move/click/drag/scroll/type/key/focus/clipboard; wait and waitFor still work). Runs real input on the user desktop.',
    parameters: {
      actions: { type: 'array', required: true, items: SEQUENCE_ACTION_PARAMETER, description: 'Actions to run in order; 1 to 50 actions.' },
    },
    output: {
      schema: SEQUENCE_VALUE_SCHEMA,
      render: renderSequence,
    },
    timeoutMs: 330000,
    async execute(args, exec) {
      const actions = args.actions
      if (!Array.isArray(actions) || actions.length === 0 || actions.length > 50) {
        throw new ToolArgsError(['actions must contain 1 to 50 action objects'])
      }
      const errors = []
      const normalized = []
      let estimatedMs = 0
      let needsInput = false
      for (let i = 0; i < actions.length; i += 1) {
        const a = actions[i]
        const p = `actions[${i}].`
        if (a === null || typeof a !== 'object' || Array.isArray(a)) {
          errors.push(`${p}must be an object`)
          continue
        }
        const before = errors.length
        switch (a.action) {
          case 'move': {
            if (!Number.isInteger(a.x) || !Number.isInteger(a.y)) errors.push(`${p}x and y must be integers`)
            else normalized.push({ kind: 'move', x: a.x, y: a.y })
            estimatedMs += 500
            needsInput = true
            break
          }
          case 'click': {
            const button = a.button ?? 'left'
            const count = a.count ?? 1
            if (!['left', 'middle', 'right'].includes(button)) errors.push(`${p}button must be "left", "middle" or "right"`)
            if (!Number.isInteger(count) || count < 1 || count > 3) errors.push(`${p}count must be an integer between 1 and 3`)
            if (!Number.isInteger(a.x) || !Number.isInteger(a.y)) errors.push(`${p}x and y must be integers`)
            if (errors.length === before) normalized.push({ kind: 'click', x: a.x, y: a.y, button, count })
            estimatedMs += 700
            needsInput = true
            break
          }
          case 'drag': {
            const button = a.button ?? 'left'
            const durationMs = a.durationMs ?? 500
            if (!['left', 'middle', 'right'].includes(button)) errors.push(`${p}button must be "left", "middle" or "right"`)
            if (!Number.isInteger(durationMs) || durationMs < 0 || durationMs > 10000) errors.push(`${p}durationMs must be an integer between 0 and 10000`)
            if (['fromX', 'fromY', 'toX', 'toY'].some(key => !Number.isInteger(a[key]))) errors.push(`${p}fromX, fromY, toX and toY must be integers`)
            if (errors.length === before) normalized.push({ kind: 'drag', fromX: a.fromX, fromY: a.fromY, toX: a.toX, toY: a.toY, button, durationMs })
            estimatedMs += (Number.isInteger(durationMs) && durationMs >= 0 ? durationMs : 0) + 500
            needsInput = true
            break
          }
          case 'scroll': {
            const direction = a.direction
            const amount = a.amount ?? 1
            const hasX = a.x !== undefined
            const hasY = a.y !== undefined
            if (!['up', 'down', 'left', 'right'].includes(direction)) errors.push(`${p}direction must be "up", "down", "left" or "right"`)
            if (!Number.isInteger(amount) || amount < 1 || amount > 50) errors.push(`${p}amount must be an integer between 1 and 50`)
            if (hasX !== hasY) errors.push(`${p}provide both x and y, or neither`)
            else if (hasX && (!Number.isInteger(a.x) || !Number.isInteger(a.y))) errors.push(`${p}x and y must be integers`)
            if (errors.length === before) {
              const action = { kind: 'scroll', direction, amount }
              if (hasX) { action.x = a.x; action.y = a.y }
              normalized.push(action)
            }
            estimatedMs += 300
            needsInput = true
            break
          }
          case 'type': {
            const text = a.text
            const delayMs = a.delayMs ?? 12
            if (typeof text !== 'string' || text.length === 0) errors.push(`${p}text must be a non-empty string`)
            else if (text.length > 2000) errors.push(`${p}text must be at most 2000 characters`)
            if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 1000) errors.push(`${p}delayMs must be an integer between 0 and 1000`)
            let est = 0
            if (typeof text === 'string' && text.length > 0 && Number.isInteger(delayMs) && delayMs >= 0) {
              est = text.length * (delayMs + 150) + 2000
              if (est > 120000) errors.push(`${p}estimated typing time for this text and delayMs exceeds the 120-second budget; split the text into shorter actions or lower delayMs`)
            }
            if (errors.length === before) normalized.push({ kind: 'type', text, delayMs })
            estimatedMs += est
            needsInput = true
            break
          }
          case 'key': {
            const keys = typeof a.keys === 'string' ? a.keys.trim() : ''
            if (keys === '') errors.push(`${p}keys must be a non-empty key combination`)
            if (errors.length === before) normalized.push({ kind: 'key', keys })
            estimatedMs += 300
            needsInput = true
            break
          }
          case 'wait': {
            if (!Number.isInteger(a.ms) || a.ms < 1 || a.ms > 30000) errors.push(`${p}ms must be an integer between 1 and 30000`)
            else normalized.push({ kind: 'wait', ms: a.ms })
            estimatedMs += Number.isInteger(a.ms) && a.ms >= 0 ? a.ms : 0
            break
          }
          case 'waitFor': {
            try {
              const wait = normalizeWaitFor(a, p)
              normalized.push({ kind: 'waitFor', wait })
              estimatedMs += wait.timeoutMs
            } catch (error) {
              if (error instanceof ToolArgsError) errors.push(...error.violations)
              else throw error
            }
            break
          }
          case 'focus': {
            const windowId = typeof a.windowId === 'string' && a.windowId.trim() !== '' ? a.windowId.trim() : undefined
            const title = typeof a.title === 'string' && a.title.trim() !== '' ? a.title.trim() : undefined
            if (windowId === undefined && title === undefined) errors.push(`${p}provide windowId or title to focus`)
            if (errors.length === before) {
              const action = { kind: 'focus' }
              if (windowId !== undefined) action.windowId = windowId
              if (title !== undefined) action.title = title
              normalized.push(action)
            }
            estimatedMs += 300
            needsInput = true
            break
          }
          case 'clipboard': {
            const text = a.text
            if (typeof text !== 'string' || text.length === 0) errors.push(`${p}text must be a non-empty string`)
            else if (text.length > 100000) errors.push(`${p}text must be at most 100000 characters`)
            if (errors.length === before) normalized.push({ kind: 'clipboard', text })
            estimatedMs += 300
            needsInput = true
            break
          }
          default:
            errors.push(`${p}action must be one of move, click, drag, scroll, type, key, wait, waitFor, focus, clipboard`)
        }
      }
      if (estimatedMs > 300000) errors.push('estimated sequence time exceeds the 300-second budget; split the actions into shorter desktop_sequence calls')
      if (errors.length > 0) throw new ToolArgsError(errors)
      if (needsInput) requireInput(settings)
      const results = []
      for (let i = 0; i < normalized.length; i += 1) {
        const action = normalized[i]
        try {
          let summary
          switch (action.kind) {
            case 'move': {
              const r = await call({ command: 'move', x: action.x, y: action.y }, exec.signal, 10000)
              summary = { action: 'move', x: r.x, y: r.y }
              break
            }
            case 'click': {
              const r = await call({ command: 'click', x: action.x, y: action.y, button: action.button, count: action.count }, exec.signal, 10000)
              summary = { action: 'click', x: r.x, y: r.y, button: r.button, count: r.count }
              break
            }
            case 'drag': {
              const r = await call({ command: 'drag', fromX: action.fromX, fromY: action.fromY, toX: action.toX, toY: action.toY, button: action.button, durationMs: action.durationMs }, exec.signal, 15000)
              summary = { action: 'drag', fromX: r.fromX, fromY: r.fromY, toX: r.toX, toY: r.toY, button: r.button, x: r.x, y: r.y }
              break
            }
            case 'scroll': {
              const payload = { command: 'scroll', direction: action.direction, amount: action.amount }
              if (action.x !== undefined) { payload.x = action.x; payload.y = action.y }
              const r = await call(payload, exec.signal, 10000)
              summary = { action: 'scroll', direction: r.direction, amount: r.amount, x: r.x, y: r.y }
              break
            }
            case 'type': {
              const estimated = action.text.length * (action.delayMs + 150) + 2000
              const r = await call({ command: 'type', text: action.text, delayMs: action.delayMs }, exec.signal, Math.min(135000, estimated + 10000))
              summary = { action: 'type', characters: r.characters }
              break
            }
            case 'key': {
              const r = await call({ command: 'key', keys: action.keys }, exec.signal, 10000)
              summary = { action: 'key', keys: r.keys }
              break
            }
            case 'wait': {
              await sleepAbortable(action.ms, exec.signal)
              summary = { action: 'wait', ms: action.ms }
              break
            }
            case 'waitFor': {
              const wait = await waitCondition(action.wait, exec.signal)
              if (!wait.satisfied) {
                throw new DesktopError(`desktop_sequence timed out waiting for condition at action ${i + 1} after ${wait.elapsedMs}ms.`, 'DESKTOP_WAIT_TIMEOUT')
              }
              summary = {
                action: 'waitFor',
                satisfied: wait.satisfied,
                elapsedMs: wait.elapsedMs,
                checks: wait.checks,
                ...(wait.hash !== undefined ? { hash: wait.hash } : {}),
                ...(wait.matchedWindow !== undefined ? { matchedWindow: wait.matchedWindow } : {}),
                ...(wait.activeTitle !== undefined ? { activeTitle: wait.activeTitle } : {}),
              }
              break
            }
            case 'focus': {
              const payload = { command: 'focus' }
              if (action.windowId !== undefined) payload.windowId = action.windowId
              if (action.title !== undefined) payload.title = action.title
              const r = await call(payload, exec.signal, 10000)
              summary = { action: 'focus', window: r.window }
              break
            }
            case 'clipboard': {
              const r = await call({ command: 'clipboard', text: action.text }, exec.signal, 10000)
              summary = { action: 'clipboard', characters: r.characters }
              break
            }
          }
          summary.index = i + 1
          results.push(summary)
        } catch (error) {
          if (error instanceof DesktopError && (error.code === 'DESKTOP_ABORTED' || error.code === 'DESKTOP_TIMEOUT')) throw error
          if (error instanceof DesktopError) {
            throw new DesktopError(`Sequence stopped at action ${i + 1} (${action.kind}): ${error.message}`, error.code || 'DESKTOP_SEQUENCE_FAILED')
          }
          throw error
        }
      }
      return { actions: normalized.length, results }
    },
  }))
}
