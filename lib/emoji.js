const binding = require('../binding')
const { invalid, outOfRange, failure } = require('./errors')
const { bytes, describe } = require('./args')
const {
  bitmapsOnly,
  embeddable,
  faceBase,
  faceCount,
  isFaceChoice,
  subsettable,
  tableOffset,
  view
} = require('./ttf')
const outlines = require('./glyf')
const { emojiSequences, isEmoji } = require('./text')

let png = null

// pixels to the em of the bitmap strike read, enough for a heading printed at 300 dpi
const STRIKE = 96
const MAX_BITMAP = 1024
// the longest emoji Unicode recommends is half this many UTF-16 units
const MAX_SEQUENCE = 32
// far more than a real emoji needs; past these a font is not drawing an emoji
const MAX_STRIKES = 64
const MAX_OPS = 50000
const PNG_SIGNATURE = 0x89504e47
const FLIP = 0x666c6970

function number(value) {
  return String(Math.round(value * 100) / 100)
}

// PNG's row filters, after which Flate packs pixels far tighter than it packs them raw
function packed(pixels, width, height, channels) {
  const stride = width * channels
  const out = Buffer.alloc((stride + 1) * height)
  const sub = Buffer.alloc(stride)
  const up = Buffer.alloc(stride)
  const paeth = Buffer.alloc(stride)
  const weight = (byte) => (byte < 128 ? byte : 256 - byte)
  for (let y = 0; y < height; y++) {
    const at = y * stride
    let subSum = 0
    let upSum = 0
    let paethSum = 0
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? pixels[at + i - channels] : 0
      const b = y > 0 ? pixels[at + i - stride] : 0
      const c = y > 0 && i >= channels ? pixels[at + i - stride - channels] : 0
      const pa = Math.abs(b - c)
      const pb = Math.abs(a - c)
      const pc = Math.abs(a + b - 2 * c)
      const value = pixels[at + i]
      subSum += weight((sub[i] = (value - a) & 0xff))
      upSum += weight((up[i] = (value - b) & 0xff))
      paethSum += weight(
        (paeth[i] = (value - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff)
      )
    }
    const row = y * (stride + 1)
    if (paethSum <= subSum && paethSum <= upSum) {
      out[row] = 4
      paeth.copy(out, row + 1)
    } else if (subSum <= upSum) {
      out[row] = 1
      sub.copy(out, row + 1)
    } else {
      out[row] = 2
      up.copy(out, row + 1)
    }
  }
  return {
    data: Buffer.from(binding.deflate(out)),
    filter: `/Filter /FlateDecode /DecodeParms << /Predictor 15 /Colors ${channels} /Columns ${width} >>`
  }
}

function bitmap(raw, lower) {
  png ??= require('bare-png')
  let image
  try {
    // the size is read from the header first, so a huge image is never decoded
    const header = view(raw.png)
    if (header.getUint32(0) !== PNG_SIGNATURE) return null
    if (header.getUint32(16) > MAX_BITMAP || header.getUint32(20) > MAX_BITMAP) return null
    image = png.decode(Buffer.from(raw.png))
  } catch {
    return null
  }
  const { width, height, data } = image
  if (!(width > 0 && height > 0) || width > MAX_BITMAP || height > MAX_BITMAP) return null
  if (data.length !== width * height * 4 || !(raw.width > 0 && raw.height > 0)) return null

  const pixels = width * height
  const rgb = Buffer.alloc(pixels * 3)
  const alpha = Buffer.alloc(pixels)
  let opaque = true
  for (let i = 0; i < pixels; i++) {
    rgb[i * 3] = data[i * 4]
    rgb[i * 3 + 1] = data[i * 4 + 1]
    rgb[i * 3 + 2] = data[i * 4 + 2]
    alpha[i] = data[i * 4 + 3]
    if (alpha[i] !== 255) opaque = false
  }
  const y = raw.y >= 0 ? raw.y - lower : raw.y
  return {
    image: {
      width,
      height,
      rgb: packed(rgb, width, height, 3),
      alpha: opaque ? null : packed(alpha, width, height, 1)
    },
    box: [raw.x, y, raw.x + raw.width, y + raw.height]
  }
}

// the sbix strike HarfBuzz reads: the smallest of at least the size asked for, or else the largest
function strikeOf(dv, sbix) {
  let strike = -1
  let size = 0
  const count = sbix < 0 ? 0 : Math.min(dv.getUint32(sbix + 4), MAX_STRIKES)
  for (let i = 0; i < count; i++) {
    const at = sbix + dv.getUint32(sbix + 8 + i * 4)
    const ppem = dv.getUint16(at)
    if (strike < 0 || (size < STRIKE ? ppem > size : ppem >= STRIKE && ppem < size)) {
      strike = at
      size = ppem
    }
  }
  return strike
}

// Apple draws an emoji facing the other way as the mirror of another glyph, which HarfBuzz skips
function mirrorOf(dv, strike, glyph) {
  const from = dv.getUint32(strike + 4 + glyph * 4)
  const to = dv.getUint32(strike + 8 + glyph * 4)
  if (to - from < 10 || dv.getUint32(strike + from + 4) !== FLIP) return -1
  return dv.getUint16(strike + from + 8)
}

function union(box, other) {
  box[0] = Math.min(box[0], other[0])
  box[1] = Math.min(box[1], other[1])
  box[2] = Math.max(box[2], other[2])
  box[3] = Math.max(box[3], other[3])
}

class EmojiFont {
  constructor(data, face) {
    this.data = data
    this.face = face
    this.visuals = new Map()
    this.read = false
  }

  // the font is parsed only once an emoji reaches it
  open() {
    if (this.read) return this.usable
    this.read = true
    this.usable = false
    try {
      const base = faceBase(this.data, this.face)
      // only the glyphs drawn are copied out, which a no-subsetting licence forbids too
      this.usable = embeddable(this.data, base) && subsettable(this.data, base)
      this.vectors = !bitmapsOnly(this.data, base)
      this.outline = outlines(this.data, base)
      const dv = view(this.data)
      const head = tableOffset(dv, base, 'head')
      // Apple's bitmaps sit on the baseline, and CoreText lowers them by an eighth of an em
      const sbix = tableOffset(dv, base, 'sbix')
      this.lower = sbix >= 0 && head >= 0 ? dv.getUint16(head + 18) / 8 : 0
      this.strike = strikeOf(dv, sbix)
    } catch {
      this.usable = false
    }
    return this.usable
  }

  visual(glyph) {
    let visual = this.visuals.get(glyph)
    if (visual === undefined) {
      visual = this.draw(glyph)
      this.visuals.set(glyph, visual)
    }
    return visual
  }

  draw(glyph) {
    const raw = binding.glyph(this.data, this.face, glyph, STRIKE)
    if (raw !== null && raw.png) return bitmap(raw, this.lower)
    if (raw === null && this.strike >= 0) {
      const mirror = this.mirror(glyph)
      if (mirror) return mirror
    }
    if (!this.vectors) return null

    if (raw === null) {
      const shape = this.outline(glyph)
      return shape && { fills: [{ color: null, ops: shape.ops }], box: shape.box }
    }

    const fills = []
    const box = [Infinity, Infinity, -Infinity, -Infinity]
    let ops = 0
    for (let i = 0; i < raw.layers.length; i += 5) {
      const shape = this.outline(raw.layers[i])
      if (!shape) continue
      ops += shape.ops.length
      if (ops > MAX_OPS) return null
      const own = raw.layers[i + 4] >= 0
      fills.push({ color: own ? [...raw.layers.subarray(i + 1, i + 5)] : null, ops: shape.ops })
      union(box, shape.box)
    }
    return fills.length ? { fills, box } : null
  }

  mirror(glyph) {
    let other = -1
    try {
      other = mirrorOf(view(this.data), this.strike, glyph)
    } catch {}
    const raw = other < 0 ? null : binding.glyph(this.data, this.face, other, STRIKE)
    const visual = raw !== null && raw.png ? bitmap(raw, this.lower) : null
    return visual && { ...visual, mirrored: true }
  }

  // every mark a cluster draws, in thousandths of an em, or null when the font draws none of it
  shape(cluster) {
    if (!this.open()) return null
    const { unitsPerEm, glyphs } = binding.shape(this.data, this.face, cluster)
    if (!(unitsPerEm > 0)) return null
    // a font that turns one emoji into more glyphs than it has characters is not drawing it
    if (glyphs.length / 5 > MAX_SEQUENCE) return null
    const scale = 1000 / unitsPerEm
    const marks = []
    let pen = 0
    let missing = 0
    for (let i = 0; i < glyphs.length; i += 5) {
      if (glyphs[i] === 0) {
        missing++
        continue
      }
      const visual = this.visual(glyphs[i])
      if (visual) marks.push({ visual, x: (pen + glyphs[i + 3]) * scale, y: glyphs[i + 4] * scale })
      pen += glyphs[i + 2]
    }
    if (!marks.length) return null
    const ops = marks.reduce(
      (sum, { visual }) => sum + (visual.fills ?? []).reduce((n, fill) => n + fill.ops.length, 0),
      0
    )
    if (ops > MAX_OPS) return null
    return {
      marks,
      scale,
      missing,
      advance: pen * scale,
      tinted: marks.some(({ visual }) => visual.fills && visual.fills.some((fill) => !fill.color))
    }
  }
}

function serialize(objects) {
  const chunks = []
  const offsets = []
  let size = 0
  const push = (chunk) => {
    const data = typeof chunk === 'string' ? Buffer.from(chunk, 'latin1') : chunk
    chunks.push(data)
    size += data.byteLength
  }
  push('%PDF-1.7\n')
  objects.forEach((object, i) => {
    offsets.push(size)
    if (typeof object === 'string') {
      push(`${i + 1} 0 obj\n${object}\nendobj\n`)
    } else {
      const data =
        typeof object.data === 'string' ? Buffer.from(object.data, 'latin1') : object.data
      push(`${i + 1} 0 obj\n<< ${object.dict ?? ''} /Length ${data.byteLength} >>\nstream\n`)
      push(data)
      push('\nendstream\nendobj\n')
    }
  })
  const xref = size
  push(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`)
  for (const offset of offsets) push(`${String(offset).padStart(10, '0')} 00000 n \n`)
  push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`)
  return Buffer.concat(chunks)
}

function toUnicode(text) {
  let hex = ''
  for (let i = 0; i < text.length; i++) hex += text.charCodeAt(i).toString(16).padStart(4, '0')
  return [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    '<00> <FF>',
    'endcodespacerange',
    '1 beginbfchar',
    `<01> <${hex.toUpperCase()}>`,
    'endbfchar',
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end'
  ].join('\n')
}

// one Type 3 glyph draws the whole cluster and ToUnicode names it, so a reader can copy and find it
function glyphPdf(shaped, text, color) {
  const { marks, scale, advance } = shaped
  const rgb = [color >>> 24, (color >>> 16) & 0xff, (color >>> 8) & 0xff]
  const opacity = (color & 0xff) / 255
  const paint = (channels) => `${channels.map((channel) => number(channel / 255)).join(' ')} rg`

  const box = [0, 0, advance, 0]
  for (const { visual, x, y } of marks) {
    union(box, [
      x + visual.box[0] * scale,
      y + visual.box[1] * scale,
      x + visual.box[2] * scale,
      y + visual.box[3] * scale
    ])
  }
  if (!marks.length) union(box, [0, 0, advance, 500])
  box[0] = Math.floor(box[0]) - 1
  box[1] = Math.floor(box[1]) - 1
  box[2] = Math.ceil(box[2]) + 1
  box[3] = Math.ceil(box[3]) + 1

  const objects = new Array(8)
  const images = new Map()
  const states = []
  // the glyph sets its own opacity, as PDFium does not pass the text's on to a coloured glyph
  const fade = (alpha) => {
    const state = `<< /ca ${number(alpha)} >>`
    if (!states.includes(state)) states.push(state)
    return `/G${states.indexOf(state)} gs`
  }
  // spaces draw nothing, and are given a box so that a reader does not take them for nothing
  const proc = [`${number(advance)} 0 ${marks.length ? 'd0' : `${box.join(' ')} d1`}`]
  if (opacity < 1) proc.push(fade(opacity))

  for (const { visual, x, y } of marks) {
    if (visual.image && !images.has(visual)) {
      const { width, height, rgb: pixels, alpha } = visual.image
      const size = `/Width ${width} /Height ${height} /BitsPerComponent 8`
      let mask = ''
      if (alpha) {
        objects.push({
          dict: `/Type /XObject /Subtype /Image ${size} /ColorSpace /DeviceGray ${alpha.filter}`,
          data: alpha.data
        })
        mask = ` /SMask ${objects.length} 0 R`
      }
      objects.push({
        dict: `/Type /XObject /Subtype /Image ${size} /ColorSpace /DeviceRGB ${pixels.filter}${mask}`,
        data: pixels.data
      })
      images.set(visual, { name: `/I${images.size}`, object: objects.length })
    }
    if (visual.image) {
      const [left, bottom, right, top] = visual.box.map((value) => value * scale)
      const across = visual.mirrored ? [left - right, x + right] : [right - left, x + left]
      const place = [across[0], 0, 0, top - bottom, across[1], y + bottom].map(number).join(' ')
      proc.push(`q ${place} cm ${images.get(visual).name} Do Q`)
      continue
    }
    for (const fill of visual.fills) {
      const lines = []
      if (fill.color && fill.color[3] < 255) lines.push(fade((fill.color[3] / 255) * opacity))
      lines.push(paint(fill.color ? fill.color.slice(0, 3) : rgb))
      for (const { op, numbers } of fill.ops) {
        const points = numbers.map((value, i) => number(value * scale + (i % 2 ? y : x)))
        lines.push(points.length ? `${points.join(' ')} ${op}` : op)
      }
      lines.push('f')
      proc.push(`q\n${lines.join('\n')}\nQ`)
    }
  }

  // in ems, as PDFium's text extraction breaks the line at text in a form over 4.5 units tall
  const [x, y, width, height] = [box[0], box[1], box[2] - box[0], box[3] - box[1]].map(
    (value) => value / 1000
  )
  const resources = [
    images.size
      ? `/XObject << ${[...images.values()].map(({ name, object }) => `${name} ${object} 0 R`).join(' ')} >>`
      : '',
    states.length ? `/ExtGState << ${states.map((state, i) => `/G${i} ${state}`).join(' ')} >>` : ''
  ].join(' ')

  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>'
  objects[1] = '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'
  objects[2] =
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Contents 5 0 R ` +
    '/Resources << /Font << /E 4 0 R >> >> >>'
  objects[3] =
    `<< /Type /Font /Subtype /Type3 /FontBBox [${box.join(' ')}] /FontMatrix [0.001 0 0 0.001 0 0] ` +
    '/CharProcs << /emoji 6 0 R /m 8 0 R >> /Encoding << /Type /Encoding /Differences [1 /emoji /m] >> ' +
    `/FirstChar 1 /LastChar 2 /Widths [${number(advance)} 600] /Resources << ${resources} >> /ToUnicode 7 0 R >>`
  objects[4] = { data: `BT /E 1 Tf ${-x} ${-y} Td <01> Tj ET` }
  objects[5] = { data: proc.join('\n') }
  objects[6] = { data: toUnicode(text) }
  // Poppler sizes Type 3 text by a glyph named m, and without one reads an emoji at twice its size
  objects[7] = { data: '600 0 d0' }

  return { pdf: serialize(objects), x, y, width, height }
}

function source(font, where) {
  const choice = isFaceChoice(font)
  let data = null
  try {
    data = bytes(choice ? font.data : font, where)
  } catch {}
  if (data === null || data.byteLength === 0) {
    throw invalid(`${where} must be TrueType font bytes or { data, face }`)
  }
  const face = choice && font.face !== undefined ? font.face : 0
  const count = faceCount(data)
  if (!Number.isInteger(face) || face < 0 || face >= count) {
    throw outOfRange(
      `${where}.face must be a face index from 0 to ${count - 1}, got ${describe(face)}`
    )
  }
  return new EmojiFont(data, face)
}

// the emoji fonts of one document, tried in order for each emoji
class Emoji {
  constructor() {
    this.fonts = []
    this.shaped = new Map()
    this.forms = new Map()
  }

  add(font, where) {
    this.fonts.push(source(font, where))
    this.shaped.clear()
    this.forms.clear()
  }

  // the first font that draws all of a cluster, or else the first that draws any of it
  shape(cluster) {
    let shaped = this.shaped.get(cluster)
    if (shaped !== undefined) return shaped
    shaped = null
    for (const font of this.fonts) {
      const tried = font.shape(cluster)
      if (tried === null) continue
      shaped ??= tried
      if (tried.missing === 0) {
        shaped = tried
        break
      }
    }
    this.shaped.set(cluster, shaped)
    return shaped
  }

  draws(cluster) {
    return cluster.length <= MAX_SEQUENCE && this.shape(cluster) !== null
  }

  // text cut into the emoji these fonts draw and what lies between them
  parts(text, drawsText) {
    const parts = []
    let at = 0
    for (const match of emojiSequences(text)) {
      const cluster = match[0]
      // a lone pictograph Unicode shows as text, such as ©, stays with a font that draws it
      if (!isEmoji(cluster) && drawsText(cluster.codePointAt(0))) continue
      if (!this.draws(cluster)) continue
      const shaped = this.shape(cluster)
      if (match.index > at) parts.push({ text: text.slice(at, match.index), emoji: null })
      parts.push({ text: cluster, emoji: shaped })
      at = match.index + cluster.length
    }
    if (at < text.length) parts.push({ text: text.slice(at), emoji: null })
    return parts
  }

  // the form that draws a cluster, and where it sits around the pen, in ems
  place(handle, cluster, shaped, color) {
    const key = `${cluster}|${shaped.tinted ? color >>> 8 : ''}|${color & 0xff}`
    return this.form(handle, key, shaped, cluster, color)
  }

  // the spaces between two emoji, as wide as the text font makes them
  space(handle, spaces, width) {
    const shaped = { marks: [], scale: 1, advance: width }
    return this.form(handle, `${spaces}|${number(width)}`, shaped, spaces, 0xff)
  }

  form(handle, key, shaped, text, color) {
    let form = this.forms.get(key)
    if (form === undefined) {
      const { pdf, x, y, width, height } = glyphPdf(shaped, text, color)
      let image
      try {
        image = binding.loadForm(handle, pdf)
      } catch (err) {
        throw failure('FONT', `emoji ${describe(text)} could not be embedded: ${err.message}`)
      }
      form = { image, x, y, width, height }
      this.forms.set(key, form)
    }
    return form
  }
}

module.exports = Emoji
