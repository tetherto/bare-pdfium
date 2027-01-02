const { invalid, outOfRange } = require('./errors')
const { bytes, describe } = require('./args')

function view(data) {
  return new DataView(data.buffer, data.byteOffset, data.byteLength)
}

function tableOffset(dv, base, tag) {
  const count = dv.getUint16(base + 4)
  for (let i = 0; i < count; i++) {
    const record = base + 12 + i * 16
    let name = ''
    for (let k = 0; k < 4; k++) name += String.fromCharCode(dv.getUint8(record + k))
    if (name === tag) return dv.getUint32(record + 8)
  }
  return -1
}

function format4(dv, offset) {
  const segments = dv.getUint16(offset + 6) / 2
  const ends = offset + 14
  const starts = ends + segments * 2 + 2
  const deltas = starts + segments * 2
  const ranges = deltas + segments * 2
  const list = []
  for (let i = 0; i < segments; i++) {
    list.push({
      start: dv.getUint16(starts + i * 2),
      end: dv.getUint16(ends + i * 2),
      delta: dv.getInt16(deltas + i * 2),
      range: dv.getUint16(ranges + i * 2),
      rangeAt: ranges + i * 2
    })
  }
  return (code) => {
    if (code > 0xffff) return false
    for (const segment of list) {
      if (code > segment.end) continue
      if (code < segment.start) return false
      if (segment.range === 0) return ((code + segment.delta) & 0xffff) !== 0
      const at = segment.rangeAt + segment.range + (code - segment.start) * 2
      if (at + 2 > dv.byteLength) return false
      const glyph = dv.getUint16(at)
      return glyph !== 0 && ((glyph + segment.delta) & 0xffff) !== 0
    }
    return false
  }
}

function format12(dv, offset) {
  const groups = dv.getUint32(offset + 12)
  const list = []
  for (let i = 0; i < groups; i++) {
    const at = offset + 16 + i * 12
    list.push([dv.getUint32(at), dv.getUint32(at + 4), dv.getUint32(at + 8)])
  }
  return (code) => {
    let low = 0
    let high = list.length - 1
    while (low <= high) {
      const mid = (low + high) >> 1
      const [start, end, glyph] = list[mid]
      if (code < start) high = mid - 1
      else if (code > end) low = mid + 1
      else return glyph + (code - start) !== 0
    }
    return false
  }
}

const PREFERENCE = [
  [3, 10, 12],
  [0, 4, 12],
  [0, 6, 12],
  [3, 1, 4],
  [0, 3, 4],
  [0, 1, 4],
  [0, 0, 4]
]

const TTCF = 0x74746366

function isCollection(data) {
  return data.byteLength >= 12 && view(data).getUint32(0) === TTCF
}

function faceCount(data) {
  return isCollection(data) ? view(data).getUint32(8) : 1
}

// PDFium embeds a font program as one sfnt, so a face of a collection is copied out on its own
function face(data, index = 0) {
  if (!isCollection(data)) return data
  const dv = view(data)
  const count = dv.getUint32(8)
  if (!Number.isInteger(index) || index < 0 || index >= count) return null
  if (16 + index * 4 > data.byteLength) return null
  const base = dv.getUint32(12 + index * 4)
  if (base + 12 > data.byteLength) return null
  const tables = dv.getUint16(base + 4)
  const header = 12 + tables * 16
  if (base + header > data.byteLength) return null

  const records = []
  let size = header
  for (let i = 0; i < tables; i++) {
    const record = base + 12 + i * 16
    const offset = dv.getUint32(record + 8)
    const length = dv.getUint32(record + 12)
    if (offset + length > data.byteLength) return null
    records.push({ record, offset, length, at: size })
    size += (length + 3) & ~3
  }

  const out = new Uint8Array(size)
  const ov = view(out)
  out.set(data.subarray(base, base + 12), 0)
  for (const [i, { record, offset, length, at }] of records.entries()) {
    out.set(data.subarray(record, record + 8), 12 + i * 16)
    ov.setUint32(12 + i * 16 + 8, at)
    ov.setUint32(12 + i * 16 + 12, length)
    out.set(data.subarray(offset, offset + length), at)
  }
  return out
}

function coverage(data) {
  try {
    const dv = view(data)
    let base = 0
    if (dv.getUint32(0) === TTCF) base = dv.getUint32(12)
    const cmap = tableOffset(dv, base, 'cmap')
    if (cmap < 0) return null
    const count = dv.getUint16(cmap + 2)
    const tables = []
    for (let i = 0; i < count; i++) {
      const record = cmap + 4 + i * 8
      const offset = cmap + dv.getUint32(record + 4)
      tables.push({
        platform: dv.getUint16(record),
        encoding: dv.getUint16(record + 2),
        format: dv.getUint16(offset),
        offset
      })
    }
    for (const [platform, encoding, format] of PREFERENCE) {
      const table = tables.find(
        (t) => t.platform === platform && t.encoding === encoding && t.format === format
      )
      if (!table) continue
      return format === 12 ? format12(dv, table.offset) : format4(dv, table.offset)
    }
    return null
  } catch {
    return null
  }
}

function nameTable(dv, base) {
  const offset = tableOffset(dv, base, 'name')
  if (offset < 0) return {}
  const count = dv.getUint16(offset + 2)
  const strings = offset + dv.getUint16(offset + 4)
  const names = {}
  const ranks = {}
  for (let i = 0; i < count; i++) {
    const record = offset + 6 + i * 12
    const platform = dv.getUint16(record)
    const language = dv.getUint16(record + 4)
    const id = dv.getUint16(record + 6)
    const length = dv.getUint16(record + 8)
    const at = strings + dv.getUint16(record + 10)
    // English first, as a CJK font also names itself in its own languages
    const rank =
      platform === 3 ? (language === 0x0409 ? 4 : 2) : platform === 1 ? (language === 0 ? 3 : 1) : 0
    if (rank === 0 || (ranks[id] ?? 0) >= rank) continue
    let text = ''
    for (let k = 0; k < length; k += platform === 3 ? 2 : 1) {
      text += String.fromCharCode(platform === 3 ? dv.getUint16(at + k) : dv.getUint8(at + k))
    }
    names[id] = text
    ranks[id] = rank
  }
  return names
}

// each face's names, so a caller can pick one of a collection by language or weight
function faces(data) {
  try {
    const dv = view(data)
    const bases = isCollection(data)
      ? Array.from({ length: dv.getUint32(8) }, (_, i) => dv.getUint32(12 + i * 4))
      : [0]
    return bases.map((base) => {
      const names = nameTable(dv, base)
      return {
        family: names[16] ?? names[1] ?? '',
        style: names[17] ?? names[2] ?? '',
        name: names[4] ?? ''
      }
    })
  } catch {
    return []
  }
}

// where one face's table directory starts, which in a collection is not the start of the file
function faceBase(data, index = 0) {
  return isCollection(data) ? view(data).getUint32(12 + index * 4) : 0
}

function fsType(data, base = 0) {
  try {
    const dv = view(data)
    const os2 = tableOffset(dv, base, 'OS/2')
    return os2 < 0 ? 0 : dv.getUint16(os2 + 8)
  } catch {
    return 0x2
  }
}

// a font whose licence allows no embedding sets only the restricted bit of OS/2 fsType
function embeddable(data, base = 0) {
  return (fsType(data, base) & 0xf) !== 0x2
}

// one that may be embedded only whole sets the no-subsetting bit
function subsettable(data, base = 0) {
  return (fsType(data, base) & 0x0100) === 0
}

// one that lets only its bitmaps be embedded, not its outlines, sets the bitmap bit
function bitmapsOnly(data, base = 0) {
  return (fsType(data, base) & 0x0200) !== 0
}

function isFaceChoice(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !ArrayBuffer.isView(value) &&
    !(value instanceof ArrayBuffer) &&
    'data' in value
  )
}

// font bytes or { data, face }, as one sfnt; null when it is not bytes at all
function fontProgram(value, where = 'font') {
  const choice = isFaceChoice(value)
  const index = choice && value.face !== undefined ? value.face : 0
  let data
  try {
    data = bytes(choice ? value.data : value, where)
  } catch {
    return null
  }
  if (data.byteLength === 0) return null
  const count = faceCount(data)
  if (!Number.isInteger(index) || index < 0 || index >= count) {
    throw outOfRange(
      `${where}.face must be a face index from 0 to ${count - 1}, got ${describe(index)}`
    )
  }
  const one = face(data, index)
  if (one === null) throw invalid(`${where} is not a readable font collection`)
  return one
}

module.exports = {
  bitmapsOnly,
  coverage,
  embeddable,
  face,
  faceBase,
  faceCount,
  faces,
  fontProgram,
  subsettable,
  isCollection,
  isFaceChoice,
  tableOffset,
  view
}
