import { spawn } from 'node:child_process'
import { dirname } from 'node:path'

/** Launch the same signed application without the background-only argument.
 * On macOS, LaunchServices gives the GUI its own application coalition instead
 * of inheriting the headless LaunchAgent's process scheduling. */
export function launchGui(isPackaged = false, platform = process.platform, executable = process.execPath): void {
  const bundle = dirname(dirname(dirname(executable)))
  const viaLaunchServices = isPackaged && platform === 'darwin' && bundle.endsWith('.app')
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  try {
    const child = spawn(
      viaLaunchServices ? '/usr/bin/open' : executable,
      viaLaunchServices ? ['-n', '-g', '-a', bundle] : [],
      { detached: true, stdio: 'ignore', env },
    )
    child.on('error', () => {})
    child.unref()
  } catch { /* A later Finder open can retry. */ }
}

/** LaunchServices may promote an accessory app when opening it. Undo that
 * promotion both now and after the activation event has been processed. */
export function forwardBackgroundActivation(
  app: { isPackaged?: boolean; setActivationPolicy(policy: 'accessory'): void; dock?: { hide(): void } },
  open: () => void = () => launchGui(app.isPackaged === true),
): void {
  const hide = () => {
    try { app.setActivationPolicy('accessory') } catch { /* retry on the next tick */ }
    try { app.dock?.hide() } catch { /* the GUI can still open */ }
  }
  hide()
  open()
  setImmediate(hide).unref()
}

export function focusOrCreateWindow(
  windows: Array<{ isMinimized(): boolean; restore(): void; focus(): void }>,
  create: () => unknown,
): void {
  const [win] = windows
  if (!win) { create(); return }
  if (win.isMinimized()) win.restore()
  win.focus()
}
