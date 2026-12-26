// Verify that a packaged CodeBurn BigModel .app actually contains the signed
// CodeBurnWidgets extension. A plain electron-builder output for this app has
// no PlugIns/CodeBurnWidgets.appex; installing it unregisters the extension and
// macOS removes already-placed desktop widgets. Keep this check in every
// BigModel packaging path and run it before replacing ~/Applications/CodeBurn.app.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

const target = process.argv[2] || 'release/mac-arm64/CodeBurn.app'
const application = path.resolve(target)
const hostInfo = path.join(application, 'Contents', 'Info.plist')
const extension = path.join(application, 'Contents', 'PlugIns', 'CodeBurnWidgets.appex')
const extensionInfo = path.join(extension, 'Contents', 'Info.plist')
const extensionExecutable = path.join(extension, 'Contents', 'MacOS', 'CodeBurnWidgets')

function fail(message) {
  console.error(`verify-widgets: ${message}`)
  process.exit(1)
}

function plist(file, key) {
  return execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print ' + key, file], { encoding: 'utf8' }).trim()
}

if (!existsSync(hostInfo)) fail(`missing app Info.plist: ${hostInfo}`)
if (!existsSync(extensionInfo) || !existsSync(extensionExecutable)) {
  fail(`missing embedded CodeBurnWidgets.appex in ${application}; build with "npm run package:bigmodel" or "npm run package:widgets" (never a raw electron-builder output)`)
}

const hostId = plist(hostInfo, 'CFBundleIdentifier')
if (hostId !== 'local.codeburn.bigmodel') fail(`unexpected host bundle id: ${hostId}`)
const extensionId = plist(extensionInfo, 'CFBundleIdentifier')
if (extensionId !== 'local.codeburn.bigmodel.widgets') fail(`unexpected widget bundle id: ${extensionId}`)
const hostBuild = plist(hostInfo, 'CFBundleVersion')
const extensionBuild = plist(extensionInfo, 'CFBundleVersion')
if (hostBuild !== extensionBuild) fail(`host build ${hostBuild} != widget build ${extensionBuild}`)
const hermesIcon = path.join(extension, 'Contents', 'Resources', 'provider-hermes.svg')
if (!existsSync(hermesIcon)) fail(`missing Hermes provider icon in widget extension: ${hermesIcon}`)

try {
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', application], { stdio: 'inherit' })
} catch {
  fail(`codesign verification failed for ${application}`)
}

console.log(`verify-widgets: ok ${application} (host ${hostId} build ${hostBuild}, widget ${extensionId} build ${extensionBuild})`)
