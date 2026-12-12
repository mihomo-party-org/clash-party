// Layout of the two speed lines in the macOS menu bar traffic icon (see renderTrafficIcon).

export interface TextBox {
  width: number
  // actualBoundingBoxAscent / actualBoundingBoxDescent, measured with textBaseline 'middle'
  ascent: number
  descent: number
}

export interface TrayTrafficLayout {
  // Canvas width. It only depends on the font size, so the menu bar item keeps its width
  // while the speed changes.
  width: number
  // Room for a line of text, right of the logo. Pass it as fillText's maxWidth.
  textWidth: number
  // Vertical middle of the upload and download lines.
  upperY: number
  lowerY: number
}

const TRAFFIC_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB']
// Anti-aliased glyphs reach about half a pixel past their measured bounding box.
const EDGE_MARGIN = 0.5
// The number shapes calcTraffic produces for a value below 1024 of a unit: "12.34", "123.4" and
// "1023". From 999.95 to 999.99 it also produces "1000.0", one digit wider. Making room for that
// would widen the icon for good for a label that hardly ever shows, so fillText's maxWidth
// squeezes it into textWidth instead.
const NUMBER_SHAPES = ['00.00', '000.0', '0000']

// Every label of those shapes is at most as wide as one of these: the same shape and unit with
// one digit repeated, for each digit.
export function widestTrafficLabels(): string[] {
  const labels: string[] = []
  for (const unit of TRAFFIC_UNITS) {
    for (const shape of NUMBER_SHAPES) {
      for (let digit = 0; digit <= 9; digit++) {
        labels.push(`${shape.replaceAll('0', String(digit))} ${unit}/s`)
      }
    }
  }
  return labels
}

export function layoutTrayTraffic(
  measure: (text: string) => TextBox,
  minWidth: number,
  height: number
): TrayTrafficLayout {
  let textWidth = 0
  let ascent = 0
  let descent = 0
  for (const label of widestTrafficLabels()) {
    const box = measure(label)
    textWidth = Math.max(textWidth, box.width)
    ascent = Math.max(ascent, box.ascent)
    descent = Math.max(descent, box.descent)
  }
  // the logo takes the left `height` pixels, followed by a 4px gap
  const width = Math.max(minWidth, height + 4 + Math.ceil(textWidth))
  return {
    width,
    textWidth: width - height - 4,
    // lines sit at a quarter and three quarters of the height, moved inwards when a glyph
    // (in PingFang SC the "/") would otherwise reach past the top or bottom edge
    upperY: Math.max(height / 4, ascent + EDGE_MARGIN),
    lowerY: Math.min((height * 3) / 4, height - descent - EDGE_MARGIN)
  }
}
