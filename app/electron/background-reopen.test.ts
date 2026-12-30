import { describe, expect, it, vi } from 'vitest'

const { spawn, child } = vi.hoisted(() => {
  const child = { on: vi.fn(), unref: vi.fn() }
  return { child, spawn: vi.fn(() => child) }
})
vi.mock('node:child_process', () => ({ spawn }))
import { focusOrCreateWindow, forwardBackgroundActivation, launchGui } from './background-reopen'

describe('background GUI reopen', () => {
  it('starts the same executable as a detached GUI without run-as-node or worker arguments', () => {
    const old = process.env.ELECTRON_RUN_AS_NODE
    process.env.ELECTRON_RUN_AS_NODE = '1'
    try {
      launchGui()
      const [file, args, options] = spawn.mock.calls.at(-1)! as unknown as [string, string[], { env: NodeJS.ProcessEnv; detached: boolean; stdio: string }]
      expect(file).toBe(process.execPath)
      expect(args).toEqual([])
      expect(options.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
      expect(options.detached).toBe(true)
      expect(options.stdio).toBe('ignore')
      expect(child.on).toHaveBeenCalledWith('error', expect.any(Function))
      expect(child.unref).toHaveBeenCalled()
    } finally {
      if (old === undefined) delete process.env.ELECTRON_RUN_AS_NODE
      else process.env.ELECTRON_RUN_AS_NODE = old
    }
  })
  it('opens the exact packaged macOS bundle through independent LaunchServices', () => {
    const executable = '/Applications/CodeBurn BigModel.app/Contents/MacOS/CodeBurn'
    launchGui(true, 'darwin', executable)
    const [file, args, options] = spawn.mock.calls.at(-1)! as unknown as [string, string[], { env: NodeJS.ProcessEnv; detached: boolean; stdio: string }]
    expect(file).toBe('/usr/bin/open')
    expect(args).toEqual(['-n', '-g', '-a', '/Applications/CodeBurn BigModel.app'])
    expect(options.detached).toBe(true)
    expect(options.stdio).toBe('ignore')
  })
  it('retains direct launch for development, non-macOS and an unexpected bundle path', () => {
    for (const [packaged, platform, executable] of [
      [false, 'darwin', '/Applications/Electron.app/Contents/MacOS/Electron'],
      [true, 'linux', '/opt/CodeBurn/CodeBurn'],
      [true, 'darwin', '/tmp/CodeBurn'],
    ] as const) {
      launchGui(packaged, platform, executable)
      const [file, args] = spawn.mock.calls.at(-1)! as unknown as [string, string[]]
      expect(file).toBe(executable)
      expect(args).toEqual([])
    }
  })
  it('allows a later independent retry if LaunchServices cannot spawn, without a direct GUI fallback', () => {
    const executable = '/Applications/CodeBurn.app/Contents/MacOS/CodeBurn'
    spawn.mockImplementationOnce(() => { throw new Error('unavailable') })
    const before = spawn.mock.calls.length
    expect(() => launchGui(true, 'darwin', executable)).not.toThrow()
    expect(spawn.mock.calls.length).toBe(before + 1)
    launchGui(true, 'darwin', executable)
    const [file, args] = spawn.mock.calls.at(-1)! as unknown as [string, string[]]
    expect(file).toBe('/usr/bin/open')
    expect(args).toEqual(['-n', '-g', '-a', '/Applications/CodeBurn.app'])
  })
  it('focuses the existing window, or creates one after it was closed', () => {
    const create = vi.fn()
    const win = { isMinimized: () => true, restore: vi.fn(), focus: vi.fn() }
    focusOrCreateWindow([win], create)
    expect(win.restore).toHaveBeenCalledOnce()
    expect(win.focus).toHaveBeenCalledOnce()
    expect(create).not.toHaveBeenCalled()
    focusOrCreateWindow([], create)
    expect(create).toHaveBeenCalledOnce()
  })
  it('reasserts accessory policy immediately and after activation before leaving the GUI open', () => {
    vi.useFakeTimers()
    try {
      const app = { setActivationPolicy: vi.fn(() => true), dock: { hide: vi.fn() } }
      const open = vi.fn()
      forwardBackgroundActivation(app, open)
      expect(app.setActivationPolicy).toHaveBeenCalledOnce()
      expect(app.setActivationPolicy).toHaveBeenCalledWith('accessory')
      expect(app.dock.hide).toHaveBeenCalledOnce()
      expect(open).toHaveBeenCalledOnce()
      vi.runAllTimers()
      expect(app.setActivationPolicy).toHaveBeenCalledTimes(2)
      expect(app.dock.hide).toHaveBeenCalledTimes(2)
    } finally { vi.useRealTimers() }
  })
})
