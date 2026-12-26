import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

const paths = [
  new URL('../../app/renderer/assets/providers/hermes.png', import.meta.url),
  new URL('../../assets/providers/hermes.png', import.meta.url),
]

describe('Hermes provider logo asset', () => {
  it('ships the official RGBA Hermes app icon in both asset locations', () => {
    const buffers = paths.map(path => readFileSync(path))
    expect(buffers[0].equals(buffers[1])).toBe(true)
    for (const png of buffers) {
      expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
      expect(png.readUInt32BE(16)).toBe(1024)
      expect(png.readUInt32BE(20)).toBe(1024)
      expect(png[24]).toBe(8)
      expect(png[25]).toBe(6)
      expect(png.length).toBeGreaterThan(20_000)
    }
    // Official apps/desktop/public/apple-touch-icon.png from NousResearch/hermes-agent.
    expect(createHash('sha256').update(buffers[0]).digest('hex'))
      .toBe('2e69dd9a8a1d3f9e3f627efc37102aed416f703e22f599e31c5d86b212a4d6de')
  })

  it('keeps ProviderLogo wired to the Hermes provider id', () => {
    const source = readFileSync(new URL('../../app/renderer/components/ProviderLogo.tsx', import.meta.url), 'utf8')
    expect(source).toContain("import hermes from '../assets/providers/hermes.png'")
    expect(source).toMatch(/\bhermes,\s*\n/)
  })
})
