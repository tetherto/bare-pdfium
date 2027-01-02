const test = require('brittle')
const fs = require('bare-fs')
const path = require('bare-path')
const { pdfium } = require('./host')

// draws 这是第一二句行。 and a space, with 一 and 二 shared with their Kangxi radicals
const NOTO = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'fonts', 'NotoSansSC-Regular.subset.otf')
)

const TRUETYPE = [
  '/System/Library/Fonts/Supplemental/Arial Unicode.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  'C:\\Windows\\Fonts\\arial.ttf'
].find((file) => {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
})

function texts(pdf) {
  return [...pdfium.textPages(pdf)].map(({ text }) => text)
}

function flat(pdf) {
  return texts(pdf).join('\n').replace(/\s+/g, ' ').trim()
}

function holds(pdf, pattern) {
  return pattern.test(Buffer.from(pdf).toString('latin1'))
}

// a collection of the given faces, each table copied once per face
function collection(faces) {
  const header = 12 + faces.length * 4
  const parts = []
  let at = header
  const offsets = []
  for (const face of faces) {
    const dv = new DataView(face.buffer, face.byteOffset, face.byteLength)
    const tables = dv.getUint16(4)
    const directory = 12 + tables * 16
    const out = Buffer.alloc(directory)
    face.copy(out, 0, 0, directory)
    const data = []
    let size = directory
    for (let i = 0; i < tables; i++) {
      const offset = dv.getUint32(12 + i * 16 + 8)
      const length = dv.getUint32(12 + i * 16 + 12)
      out.writeUInt32BE(at + size, 12 + i * 16 + 8)
      const table = Buffer.alloc((length + 3) & ~3)
      face.copy(table, 0, offset, offset + length)
      data.push(table)
      size += table.byteLength
    }
    offsets.push(at)
    parts.push(out, ...data)
    at += size
  }
  const head = Buffer.alloc(header)
  head.write('ttcf', 0, 'latin1')
  head.writeUInt32BE(0x00010000, 4)
  head.writeUInt32BE(faces.length, 8)
  offsets.forEach((offset, i) => head.writeUInt32BE(offset, 12 + i * 4))
  return Buffer.concat([head, ...parts])
}

test('a fallback font draws what the built-in fonts cannot, and Latin stays built in', (t) => {
  const pdf = pdfium.compose('# Report 这是第一句。\n\nPlain text and 第二行。\n', {
    fallbackFonts: [NOTO]
  })
  t.is(flat(pdf), 'Report 这是第一句。 Plain text and 第二行。')
  t.ok(holds(pdf, /\/BaseFont\s*\/Helvetica\b/))
  t.ok(holds(pdf, /NotoSansSC/))
})

test('a fallback no character needs is never embedded', (t) => {
  const pdf = pdfium.compose('# Plain\n\nCafé “quoted” — €5\n', { fallbackFonts: [NOTO] })
  t.is(flat(pdf), 'Plain Café “quoted” — €5')
  t.absent(holds(pdf, /NotoSansSC/))
})

test('the first fallback that draws a character is the one used', { skip: !TRUETYPE }, (t) => {
  const wide = fs.readFileSync(TRUETYPE)
  const pdf = pdfium.compose('Москва 这是', { fallbackFonts: [NOTO, wide] })
  t.is(flat(pdf), 'Москва 这是')
  t.ok(holds(pdf, /NotoSansSC/))
})

test('a character no font draws names the fallback fonts too', (t) => {
  t.exception.all(
    () => pdfium.compose('这是 Москва', { fallbackFonts: [NOTO] }),
    /'М' \(U\+041C\).*cannot be drawn by the built-in fonts or the fallback fonts/
  )
  t.exception.all(() => pdfium.compose('这是'), /cannot be drawn by the built-in fonts;/)
})

test('emoji are still left out with fallback fonts', (t) => {
  t.is(flat(pdfium.compose('这是 🚚 第一', { fallbackFonts: [NOTO] })), '这是 第一')
})

test('fallbackFonts takes an array of fonts', (t) => {
  t.exception.all(
    () => pdfium.compose('x', { fallbackFonts: NOTO }),
    /fallbackFonts must be an array/
  )
  t.exception.all(
    () => pdfium.compose('x', { fallbackFonts: ['Times'] }),
    /fallbackFonts\[0\] must be TrueType font bytes or \{ data, face \}/
  )
  t.exception.all(
    () => pdfium.compose('x', { fallbackFonts: [{ data: NOTO, face: 1 }] }),
    /fallbackFonts\[0\]\.face must be a face index from 0 to 0/
  )
  t.ok(pdfium.compose('x', { fallbackFonts: null }))
})

test('a glyph a font shares with a radical reads back as the ideograph', (t) => {
  const pdf = pdfium.compose('第一二句', { fallbackFonts: [NOTO] })
  t.is(flat(pdf), '第一二句')
  const radical = pdfium.compose('\u2F00\u2F06', { font: NOTO })
  t.is(flat(radical), '一二')
})

test('a space a font shares with the control codes reads back as a space', (t) => {
  t.is(flat(pdfium.compose('这是 第一', { font: NOTO })), '这是 第一')
})

test('a face of a font collection is embedded on its own', (t) => {
  const ttc = collection([NOTO, NOTO])
  for (const font of [ttc, { data: ttc, face: 1 }]) {
    const pdf = pdfium.compose('这是第一句', { font })
    t.is(flat(pdf), '这是第一句')
    t.ok(holds(pdf, /\/FontFile3\b/), 'CFF outlines go in as OpenType')
    t.absent(holds(pdf, /ttcf/))
  }
  t.exception.all(
    () => pdfium.compose('这是', { font: { data: ttc, face: 2 } }),
    /font\.face must be a face index from 0 to 1, got 2/
  )
})

test('loadFont and watermark take a face of a collection', (t) => {
  const ttc = collection([NOTO, NOTO])
  const doc = pdfium.create()
  doc.addPage({ width: 300, height: 200 })
  const font = doc.loadFont({ data: ttc, face: 1 })
  doc.draw(0, [{ type: 'text', text: '这是', font, size: 20, x: 20, y: 100 }])
  doc.watermark('第一', { font: ttc })
  const pdf = doc.save()
  doc.close()
  t.ok(flat(pdf).includes('这是'))
  t.ok(flat(pdf).includes('第一'))
  t.exception.all(() => pdfium.create().loadFont({ data: ttc, face: -1 }), /face index from 0 to 1/)
})

test('an embedded font keeps only the glyphs the document draws', { skip: !TRUETYPE }, (t) => {
  const font = fs.readFileSync(TRUETYPE)
  const pdf = pdfium.compose('# Москва\n\nΕλληνικά and Łódź\n', { font })
  t.is(flat(pdf), 'Москва Ελληνικά and Łódź')
  t.ok(pdf.byteLength < Math.min(font.byteLength / 4, 200000), `${pdf.byteLength} bytes`)
})

test('CJK text breaks between characters to fill a line', (t) => {
  const pdf = pdfium.compose(`${'word '.repeat(12)}${'这是第一句。'.repeat(8)}`, {
    fallbackFonts: [NOTO]
  })
  const [first] = texts(pdf)[0].split(/\r?\n/)
  t.ok(first.includes('这'), first)
  t.absent(/^[。]/m.test(texts(pdf)[0]), 'no line opens with closing punctuation')
})

function fontFiles(pdf) {
  return (
    Buffer.from(pdf)
      .toString('latin1')
      .match(/\/FontFile[23]?\b/g)?.length ?? 0
  )
}

function subsetTagged(pdf) {
  return /\/BaseFont\s*\/[A-Z]{6}\+/.test(Buffer.from(pdf).toString('latin1'))
}

// the same font with its OS/2 fsType set, which a licence that forbids embedding uses
function withFsType(font, fsType) {
  const out = Buffer.from(font)
  const tables = out.readUInt16BE(4)
  for (let i = 0; i < tables; i++) {
    if (out.toString('latin1', 12 + i * 16, 16 + i * 16) === 'OS/2') {
      out.writeUInt16BE(fsType, out.readUInt32BE(12 + i * 16 + 8) + 8)
    }
  }
  return out
}

test('a document that imported pages keeps its fonts whole, as those pages may share them', (t) => {
  const plain = pdfium.create()
  plain.addPage({ width: 300, height: 200 })
  const font = plain.loadFont(NOTO)
  plain.draw(0, [{ type: 'text', text: '这是', font, size: 20, x: 20, y: 100 }])
  t.ok(subsetTagged(plain.save()), 'its own font is cut to its glyphs')
  plain.close()

  const blank = pdfium.compose('cover')
  const merged = pdfium.create()
  merged.importPages(pdfium.open(blank))
  const again = merged.loadFont(NOTO)
  merged.draw(0, [{ type: 'text', text: '这是', font: again, size: 20, x: 20, y: 100 }])
  const pdf = merged.save()
  merged.close()
  t.absent(subsetTagged(pdf))
  t.ok(flat(pdf).includes('这是'))
})

test('a font loaded twice is embedded once', (t) => {
  const doc = pdfium.create()
  t.is(doc.loadFont(NOTO), doc.loadFont(Buffer.from(NOTO)))
  doc.close()
  const pdf = pdfium.compose('这是 第一', { font: NOTO, fallbackFonts: [NOTO] })
  t.is(fontFiles(pdf), 1)
})

test('a style no text uses is never embedded', (t) => {
  const bold = Buffer.concat([NOTO, Buffer.alloc(4)])
  const pdf = pdfium.compose('这是第一', { font: { regular: NOTO, bold } })
  t.is(fontFiles(pdf), 1)
  t.is(fontFiles(pdfium.compose('这是 **第一**', { font: { regular: NOTO, bold } })), 2)
})

test('an ideographic space alone never pulls in a fallback', (t) => {
  t.absent(holds(pdfium.compose('Plain　text', { fallbackFonts: [NOTO] }), /NotoSansSC/))
})

test('a fallback whose licence forbids embedding is skipped', (t) => {
  t.exception.all(
    () => pdfium.compose('这是', { fallbackFonts: [withFsType(NOTO, 0x0002)] }),
    /cannot be drawn by the built-in fonts or the fallback fonts/
  )
  t.is(flat(pdfium.compose('这是', { fallbackFonts: [withFsType(NOTO, 0x0008)] })), '这是')
})

test('a fallback is never used for a script that needs shaping', { skip: !TRUETYPE }, (t) => {
  const wide = fs.readFileSync(TRUETYPE)
  t.exception.all(
    () => pdfium.compose('مرحبا', { fallbackFonts: [wide] }),
    /'م' \(U\+0645\).*the fallback fonts/
  )
  t.ok(pdfium.compose('مرحبا', { font: wide }), 'a font passed as font still draws it')
})

test('a fallback PDFium cannot load is skipped for the next one', (t) => {
  const broken = Buffer.from(NOTO)
  const tables = broken.readUInt16BE(4)
  for (let i = 0; i < tables; i++) {
    if (broken.toString('latin1', 12 + i * 16, 16 + i * 16) === 'CFF ') {
      const offset = broken.readUInt32BE(12 + i * 16 + 8)
      broken.fill(0, offset, offset + broken.readUInt32BE(12 + i * 16 + 12))
    }
  }
  t.is(flat(pdfium.compose('这是', { fallbackFonts: [broken, NOTO] })), '这是')
})

test('fontFaces names each face of a font or a collection', (t) => {
  t.alike(pdfium.fontFaces(NOTO), [
    { family: 'Noto Sans SC Regular', style: 'Regular', name: 'Noto Sans SC Regular' }
  ])
  t.is(pdfium.fontFaces(collection([NOTO, NOTO])).length, 2)
  t.alike(pdfium.fontFaces(Buffer.from('not a font')), [])
})

test('a font whose licence forbids subsetting keeps its document whole', (t) => {
  const pdf = pdfium.compose('这是', { font: withFsType(NOTO, 0x0108) })
  t.absent(subsetTagged(pdf))
  t.is(flat(pdf), '这是')
  t.ok(subsetTagged(pdfium.compose('这是', { font: withFsType(NOTO, 0x0008) })))
})

test('a cut font draws the same pixels as the whole one', (t) => {
  const pixels = (pdf) => Buffer.from(pdfium.render(pdf, 0).data)
  const text = '这是第一二句行。'
  const blank = pixels(pdfium.compose(' '))
  for (const key of ['font', 'fallbackFonts']) {
    const as = (fsType) => {
      const font = withFsType(NOTO, fsType)
      return { [key]: key === 'font' ? font : [font] }
    }
    const cut = pdfium.compose(text, as(0x0008))
    t.ok(subsetTagged(cut), `${key} is cut`)
    const drawn = pixels(cut)
    t.ok(drawn.equals(pixels(pdfium.compose(text, as(0x0108)))), `${key} draws the same`)
    t.absent(drawn.equals(blank), `${key} draws something`)
  }
})

test('a face past the faces of a single font is refused', (t) => {
  t.exception.all(
    () => pdfium.compose('这是', { font: { data: NOTO, face: 1 } }),
    /font\.face must be a face index from 0 to 0, got 1/
  )
  t.exception.all(() => pdfium.create().loadFont({ data: NOTO, face: 'x' }), /face index/)
})

const STHEITI = '/System/Library/Fonts/STHeiti Light.ttc'

test('fontFaces gives a face its English names', { skip: !fs.existsSync(STHEITI) }, (t) => {
  const names = pdfium.fontFaces(fs.readFileSync(STHEITI)).map(({ name }) => name)
  t.alike(names, ['Heiti TC Light', 'Heiti SC Light'])
})

test('a no-subsetting fallback PDFium cannot load leaves the others cut', (t) => {
  const broken = withFsType(NOTO, 0x0108)
  const tables = broken.readUInt16BE(4)
  for (let i = 0; i < tables; i++) {
    if (broken.toString('latin1', 12 + i * 16, 16 + i * 16) === 'CFF ') {
      const offset = broken.readUInt32BE(12 + i * 16 + 8)
      broken.fill(0, offset, offset + broken.readUInt32BE(12 + i * 16 + 12))
    }
  }
  const pdf = pdfium.compose('这是', { fallbackFonts: [broken, NOTO] })
  t.is(flat(pdf), '这是')
  t.ok(subsetTagged(pdf))
})
