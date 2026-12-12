import { describe, expect, it } from 'vitest'
import { calcTraffic } from './calc'
import { layoutTrayTraffic, type TextBox } from './tray-traffic-layout'

const ICON_W = 156
const ICON_H = 36

// Proportional widths (in em) roughly like bold PingFang SC: "1" and "7" are narrower than the
// other digits, "M" is the widest letter, and "/" reaches further above and below than the rest.
const CHAR_WIDTHS: Record<string, number> = {
  '1': 0.41,
  '7': 0.553,
  '.': 0.275,
  ' ': 0.25,
  '/': 0.5,
  s: 0.525,
  B: 0.65,
  K: 0.65,
  M: 0.82,
  G: 0.7
}

function fakeMeasure(fontSize: number): (text: string) => TextBox {
  return (text) => {
    const width = [...text].reduce((sum, ch) => sum + (CHAR_WIDTHS[ch] ?? 0.6), 0) * fontSize
    const reach = (text.includes('/') ? 0.46 : 0.37) * fontSize
    return { width, ascent: reach, descent: reach }
  }
}

// Speeds across the units, including the values where calcTraffic switches between
// "12.34", "123.4", "1000.0" and "1023"
function sampleSpeeds(): number[] {
  const values: number[] = []
  for (let unit = 0; unit <= 5; unit++) {
    for (let n = 0; n < 1024; n += 0.37) values.push(n * 1024 ** unit)
    for (const n of [9.995, 99.99, 99.995, 999.94, 999.95, 999.96, 1023.4, 1023.99, 1023.995]) {
      values.push(n * 1024 ** unit)
    }
  }
  return values
}

describe('layoutTrayTraffic', () => {
  it.each([18, 19, 20, 22])('fits every speed label at %ipx into the text width', (size) => {
    const measure = fakeMeasure(size)
    const layout = layoutTrayTraffic(measure, ICON_W, ICON_H)
    let squeezed = 0
    for (const speed of sampleSpeeds()) {
      const label = `${calcTraffic(speed)}/s`
      // the rare "1000.0" labels are squeezed into the text width by fillText's maxWidth
      if (label.startsWith('1000.0 ')) {
        squeezed++
        continue
      }
      expect(measure(label).width, label).toBeLessThanOrEqual(layout.textWidth)
    }
    expect(squeezed).toBeGreaterThan(0)
  })

  it('keeps the text width right of the logo', () => {
    const layout = layoutTrayTraffic(fakeMeasure(22), ICON_W, ICON_H)
    expect(layout.textWidth).toBe(layout.width - ICON_H - 4)
  })

  it('keeps the minimum width when the longest label fits', () => {
    expect(layoutTrayTraffic(fakeMeasure(16), ICON_W, ICON_H).width).toBe(ICON_W)
  })

  it('widens the canvas for a large font', () => {
    expect(layoutTrayTraffic(fakeMeasure(22), ICON_W, ICON_H).width).toBeGreaterThan(ICON_W)
  })

  it('keeps the lines at a quarter and three quarters when the glyphs fit', () => {
    const layout = layoutTrayTraffic(fakeMeasure(18), ICON_W, ICON_H)
    expect(layout.upperY).toBe(ICON_H / 4)
    expect(layout.lowerY).toBe((ICON_H * 3) / 4)
  })

  it('moves the lines inwards so no glyph reaches past the top or bottom edge', () => {
    const size = 20
    const reach = 0.46 * size
    const layout = layoutTrayTraffic(fakeMeasure(size), ICON_W, ICON_H)
    // half a pixel is kept free for anti-aliasing
    expect(layout.upperY - reach).toBeCloseTo(0.5)
    expect(layout.lowerY + reach).toBeCloseTo(ICON_H - 0.5)
  })
})
