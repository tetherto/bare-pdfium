const { view, tableOffset } = require('./ttf')

const MAX_DEPTH = 8
// a glyph may be made of others, so what bounds the work is every point of every part
const MAX_POINTS = 20000

function simple(font, dv, at, contours) {
  const ends = []
  for (let i = 0; i < contours; i++) ends.push(dv.getUint16(at + 10 + i * 2))
  const count = contours ? ends[contours - 1] + 1 : 0
  font.points += count + contours + 1
  if (font.points > MAX_POINTS) return null
  // each contour ends after the one before it, or one point could be walked many times over
  if (ends.some((end, i) => end < (i ? ends[i - 1] : 0))) return null
  let p = at + 10 + contours * 2
  p += 2 + dv.getUint16(p)

  const flags = []
  while (flags.length < count) {
    const flag = dv.getUint8(p++)
    let repeat = flag & 8 ? dv.getUint8(p++) : 0
    flags.push(flag)
    while (repeat-- > 0 && flags.length < count) flags.push(flag)
  }

  const coordinates = (short, same) => {
    const out = []
    let value = 0
    for (const flag of flags) {
      if (flag & short) {
        const delta = dv.getUint8(p++)
        value += flag & same ? delta : -delta
      } else if (!(flag & same)) {
        value += dv.getInt16(p)
        p += 2
      }
      out.push(value)
    }
    return out
  }
  const xs = coordinates(2, 16)
  const ys = coordinates(4, 32)

  const out = []
  let start = 0
  for (const end of ends) {
    const points = []
    for (let i = start; i <= end; i++) points.push({ x: xs[i], y: ys[i], on: (flags[i] & 1) === 1 })
    if (points.length) out.push(points)
    start = end + 1
  }
  return out
}

function composite(font, dv, at, depth) {
  const out = []
  let p = at + 10
  let flags
  do {
    flags = dv.getUint16(p)
    const glyph = dv.getUint16(p + 2)
    p += 4
    let dx = 0
    let dy = 0
    if (flags & 1) {
      // an offset is two numbers; a pair of points to match is left where it is
      if (flags & 2) {
        dx = dv.getInt16(p)
        dy = dv.getInt16(p + 2)
      }
      p += 4
    } else {
      if (flags & 2) {
        dx = dv.getInt8(p)
        dy = dv.getInt8(p + 1)
      }
      p += 2
    }
    let a = 1
    let b = 0
    let c = 0
    let d = 1
    const fixed = () => {
      const value = dv.getInt16(p) / 16384
      p += 2
      return value
    }
    if (flags & 8) {
      a = d = fixed()
    } else if (flags & 0x40) {
      a = fixed()
      d = fixed()
    } else if (flags & 0x80) {
      a = fixed()
      b = fixed()
      c = fixed()
      d = fixed()
    }
    const part = contours(font, glyph, depth + 1)
    if (part === null) return null
    for (const points of part) {
      out.push(points.map(({ x, y, on }) => ({ x: a * x + c * y + dx, y: b * x + d * y + dy, on })))
    }
  } while (flags & 0x20)
  return out
}

function contours(font, glyph, depth = 0) {
  if (depth > MAX_DEPTH || glyph >= font.glyphs || ++font.points > MAX_POINTS) return null
  const { dv } = font
  const at = font.long
    ? [dv.getUint32(font.loca + glyph * 4), dv.getUint32(font.loca + glyph * 4 + 4)]
    : [dv.getUint16(font.loca + glyph * 2) * 2, dv.getUint16(font.loca + glyph * 2 + 2) * 2]
  if (at[1] <= at[0]) return []
  const count = dv.getInt16(font.glyf + at[0])
  return count >= 0
    ? simple(font, dv, font.glyf + at[0], count)
    : composite(font, dv, font.glyf + at[0], depth)
}

// a TrueType contour is on-curve points and quadratic control points; PDF paths are cubic
function path(points, emit) {
  const count = points.length
  const middle = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
  let first = points.findIndex((point) => point.on)
  let from
  if (first === -1) {
    first = 0
    from = middle(points[count - 1], points[0])
  } else {
    from = points[first]
    first++
  }
  emit('m', [from.x, from.y])
  const start = from
  for (let i = 0; i < count; i++) {
    const point = points[(first + i) % count]
    if (point.on) {
      if (point !== start) emit('l', [point.x, point.y])
      from = point
      continue
    }
    const next = points[(first + i + 1) % count]
    const to = i === count - 1 ? start : next.on ? next : middle(point, next)
    emit('c', [
      from.x + ((point.x - from.x) * 2) / 3,
      from.y + ((point.y - from.y) * 2) / 3,
      to.x + ((point.x - to.x) * 2) / 3,
      to.y + ((point.y - to.y) * 2) / 3,
      to.x,
      to.y
    ])
    from = to
    if (next.on && i < count - 1) i++
  }
  emit('h', [])
}

// the glyf outlines of one face, as PDF path operators in font units
function outlines(data, base) {
  let font = null
  try {
    const dv = view(data)
    const head = tableOffset(dv, base, 'head')
    const maxp = tableOffset(dv, base, 'maxp')
    const loca = tableOffset(dv, base, 'loca')
    const glyf = tableOffset(dv, base, 'glyf')
    if (head >= 0 && maxp >= 0 && loca >= 0 && glyf >= 0) {
      font = { dv, loca, glyf, long: dv.getInt16(head + 50) === 1, glyphs: dv.getUint16(maxp + 4) }
    }
  } catch {}

  return (glyph) => {
    if (font === null) return null
    let shapes
    try {
      font.points = 0
      shapes = contours(font, glyph)
    } catch {
      return null
    }
    if (!shapes || !shapes.length) return null
    const ops = []
    const box = [Infinity, Infinity, -Infinity, -Infinity]
    for (const points of shapes) {
      path(points, (op, numbers) => {
        for (let i = 0; i < numbers.length; i += 2) {
          box[0] = Math.min(box[0], numbers[i])
          box[1] = Math.min(box[1], numbers[i + 1])
          box[2] = Math.max(box[2], numbers[i])
          box[3] = Math.max(box[3], numbers[i + 1])
        }
        ops.push({ op, numbers })
      })
    }
    return box[2] > box[0] && box[3] > box[1] ? { ops, box } : null
  }
}

module.exports = outlines
