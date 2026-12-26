import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { inflateSync } from 'node:zlib'

const iconsDir = new URL('../../Sources/CodeBurnMenubar/Resources/ProviderIcons/', import.meta.url)
const hermesSvg = new URL('./provider-hermes.svg', iconsDir)
const project = new URL('../CodeBurnWidgets.xcodeproj/project.pbxproj', import.meta.url)
const widgetSource = new URL('../CodeBurnWidgets.swift', import.meta.url)

test('Hermes provider SVG matches the bundled vector contract and is in the widget resources phase', async () => {
  const svg = await readFile(hermesSvg, 'utf8')
  const root = svg.match(/<svg\b[^>]*>/s)?.[0] ?? ''
  assert.match(root, /\bwidth="100"/)
  assert.match(root, /\bheight="100"/)
  const viewBox = root.match(/\bviewBox="([^"]+)"/)?.[1]?.trim().split(/\s+/).map(Number)
  assert.ok(viewBox && viewBox.length === 4 && viewBox[0] === 0 && viewBox[1] === 0)
  assert.equal(viewBox[2], viewBox[3], 'provider icons must stay square')
  assert.equal((svg.match(/<path\b/g) ?? []).length, 1, 'Hermes mark is the official single-path portrait')
  assert.doesNotMatch(svg, /<script\b/i)
  assert.doesNotMatch(svg, /<image\b/i)
  assert.doesNotMatch(svg, /\b(?:xlink:)?href="(?!#)/i, 'no external references in a bundled vector')

  const pbx = await readFile(project, 'utf8')
  const buildFile = pbx.match(
    /([A-Z0-9]+) \/\* provider-hermes\.svg in Resources \*\/ = \{ isa = PBXBuildFile; fileRef = ([A-Z0-9]+); \};/,
  )
  assert.ok(buildFile, 'provider-hermes.svg must have a PBXBuildFile entry')
  const [, buildId, fileRefId] = buildFile
  const fileRef = pbx.match(new RegExp(`${fileRefId} /\\* provider-hermes\\.svg \\*/ = \\{[\\s\\S]*?\\};`))?.[0] ?? ''
  assert.match(fileRef, /lastKnownFileType = image\.svg;/)
  assert.match(fileRef, /path = "\.\.\/Sources\/CodeBurnMenubar\/Resources\/ProviderIcons\/provider-hermes\.svg";/)
  const resourcesPhase = pbx.match(/\/\* Resources \*\/ = \{[\s\S]*?files = \(([^)]*)\);/)?.[1] ?? ''
  assert.ok(resourcesPhase.split(',').map(part => part.trim()).includes(buildId), 'Hermes icon must be copied into the widget bundle')

  const widget = await readFile(widgetSource, 'utf8')
  assert.equal((widget.match(/quotaLogo\("provider-" \+ (?:row|agent)\.id\.rawValue/g) ?? []).length, 2)
  assert.match(widget, /var fallbackSymbol: String \{\s*self == \.hermes \? "bird" : "terminal"/)
})

test('render-icons renders Hermes as a decodable PNG with transparent corners', { skip: process.platform !== 'darwin' }, async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'codeburn-render-icons-'))
  try {
    const output = execFileSync('/usr/bin/xcrun', [
      'swift', '-module-cache-path', join(temporary, 'cache'),
      new URL('../../../ios/scriptable/render-icons.swift', import.meta.url).pathname,
      iconsDir.pathname,
    ], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
    const icons = JSON.parse(output)
    assert.deepEqual(Object.keys(icons).sort(), ['antigravity', 'claude', 'codex', 'gemini', 'hermes', 'opencode', 'zcode'])
    for (const name of Object.keys(icons)) {
      assert.match(icons[name], /^[A-Za-z0-9+/]+=*$/, `${name} must be base64`)
    }
    const png = Buffer.from(icons.hermes, 'base64')
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    const width = png.readUInt32BE(16)
    const height = png.readUInt32BE(20)
    assert.equal(width, height, 'rendered icon must stay square')
    assert.ok(width >= 64 && width <= 256, `expected a 64pt icon bitmap, got ${width}px`)
    assert.ok(png[24] === 8 || png[24] === 16, `expected 8- or 16-bit PNG, got ${png[24]}`)
    assert.equal(png[25], 6)

    const alpha = decodeRgbaAlpha(png)
    const visible = alpha.filter(value => value > 18).length / alpha.length
    assert.ok(visible > 0.18 && visible < 0.9, `Hermes alpha coverage ${visible} should leave transparent margins`)
    assert.equal(alpha[0], 0, 'top-left corner stays transparent')
    assert.equal(alpha[alpha.length - 1], 0, 'bottom-right corner stays transparent')
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
})

test('generated Scriptable scripts embed Hermes icons from render-icons', { skip: process.platform !== 'darwin' }, async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'codeburn-render-icons-'))
  try {
    const output = execFileSync('/usr/bin/xcrun', [
      'swift', '-module-cache-path', join(temporary, 'cache'),
      new URL('../../../ios/scriptable/render-icons.swift', import.meta.url).pathname,
      iconsDir.pathname,
    ], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
    const icons = JSON.parse(output)
    const installer = await readFile(new URL('../../../ios/scriptable/install-mac.mjs', import.meta.url), 'utf8')
    assert.match(installer, /render-icons\.swift/)
    assert.match(installer, /const settings = \{\s*endpoint:[^\n]*\n\s*accessKey,\s*\n\s*icons,\s*\n\}/)
    assert.match(installer, /const marker = 'const settings = null \/\/ Replaced when exporting the configured script\.'/)

    const template = await readFile(new URL('../../../ios/scriptable/quota-widget.js', import.meta.url), 'utf8')
    const marker = 'const settings = null // Replaced when exporting the configured script.'
    assert.ok(template.includes(marker))
    for (const card of ['quota', 'today', 'trend']) {
      const generated = template.replace(marker, () => `const settings = ${JSON.stringify({
        endpoint: 'https://hub.example.test/codeburn-quota', accessKey: 'test-key', icons, card,
      })}`)
      const settings = JSON.parse(generated.match(/^const settings = (\{.*\})$/m)?.[1] ?? 'null')
      assert.equal(settings.card, card)
      assert.equal(settings.icons.hermes, icons.hermes)
      const png = Buffer.from(settings.icons.hermes, 'base64')
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
})

function decodeRgbaAlpha(png) {
  const chunks = []
  let offset = 8
  while (offset < png.length) {
    const length = png.readUInt32BE(offset)
    const type = png.subarray(offset + 4, offset + 8).toString('ascii')
    if (type === 'IDAT') chunks.push(png.subarray(offset + 8, offset + 8 + length))
    offset += 12 + length
  }
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  const bytesPerSample = png[24] / 8
  const bytesPerPixel = 4 * bytesPerSample
  const raw = inflateSync(Buffer.concat(chunks))
  const stride = width * bytesPerPixel
  const pixels = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    for (let x = 0; x < stride; x++) {
      const left = x >= bytesPerPixel ? pixels[y * stride + x - bytesPerPixel] : 0
      const up = y > 0 ? pixels[(y - 1) * stride + x] : 0
      const upLeft = y > 0 && x >= bytesPerPixel ? pixels[(y - 1) * stride + x - bytesPerPixel] : 0
      let value = row[x]
      if (filter === 1) value += left
      else if (filter === 2) value += up
      else if (filter === 3) value += Math.floor((left + up) / 2)
      else if (filter === 4) {
        const p = left + up - upLeft
        const pa = Math.abs(p - left)
        const pb = Math.abs(p - up)
        const pc = Math.abs(p - upLeft)
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft
      }
      pixels[y * stride + x] = value & 0xff
    }
  }
  const alpha = []
  // 16-bit samples are big-endian; the high byte carries the 0..255 coverage.
  for (let i = 3 * bytesPerSample; i < pixels.length; i += bytesPerPixel) alpha.push(pixels[i])
  return alpha
}
