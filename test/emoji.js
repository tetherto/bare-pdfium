const test = require('brittle')
const fs = require('bare-fs')
const png = require('bare-png')
const path = require('bare-path')
const pdfium = require('..')

const TRUCK = '\u{1F69A}'
const MAN = '\u{1F468}'
const WOMAN = '\u{1F469}'
const COUPLE = `${MAN}\u200D${WOMAN}`
const FACE = '\u{1F600}'
const STAR = '\u2B50'
const PARTY = '\u{1F389}'

// draws 这是第一二句行。 and a space
const CJK = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'fonts', 'NotoSansSC-Regular.subset.otf')
)

const GREEN = [0, 200, 0]
const MAGENTA = [220, 0, 220]
const ORANGE = [255, 140, 0]
const CYAN = [0, 200, 220]
const RED = [230, 0, 0]
const BLUE = [0, 0, 230]

function u16(...values) {
  const out = Buffer.alloc(values.length * 2)
  values.forEach((value, i) => out.writeUInt16BE(value & 0xffff, i * 2))
  return out
}

function u32(...values) {
  const out = Buffer.alloc(values.length * 4)
  values.forEach((value, i) => out.writeUInt32BE(value >>> 0, i * 4))
  return out
}

// one colour, or one on the left half and another on the right
function square(color, right = color) {
  const data = Buffer.alloc(16 * 16 * 4)
  for (let i = 0; i < 16 * 16; i++) data.set([...(i % 16 < 8 ? color : right), 255], i * 4)
  return png.encode({ width: 16, height: 16, data })
}

// a closed outline of on-curve points, or of [x, y, false] control points between them
function outline(points) {
  const xs = points.map(([x]) => x)
  const ys = points.map(([, y]) => y)
  const deltas = (values) => values.map((value, i) => value - (i ? values[i - 1] : 0))
  return Buffer.concat([
    u16(1, Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)),
    u16(points.length - 1, 0),
    Buffer.from(points.map(([, , on = true]) => (on ? 1 : 0))),
    u16(...deltas(xs)),
    u16(...deltas(ys))
  ])
}

function box(left, bottom, right, top) {
  return outline([
    [left, bottom],
    [left, top],
    [right, top],
    [right, bottom]
  ])
}

// a four-sided outline packed the way font tools write one: a repeated flag and one-byte steps
const PACKED = Buffer.concat([
  u16(1, 50, 50, 250, 250),
  u16(3, 0),
  Buffer.from([63, 1, 51, 21]),
  Buffer.from([50, 50, 150]),
  Buffer.from([50, 200, 200])
])

// another glyph, enlarged by half and moved, as the one component of a composite
function enlarged(glyph, dx, dy) {
  return Buffer.concat([
    u16(-1, 0, 0, 0, 0),
    u16(0x000a, glyph),
    Buffer.from([dx, dy]),
    u16(0x6000)
  ])
}

function sfnt(tables) {
  const tags = Object.keys(tables).sort()
  const header = 12 + tags.length * 16
  const directory = Buffer.alloc(header)
  directory.writeUInt32BE(0x00010000, 0)
  directory.writeUInt16BE(tags.length, 4)
  const parts = [directory]
  let at = header
  tags.forEach((tag, i) => {
    const table = tables[tag]
    directory.write(tag, 12 + i * 16, 'latin1')
    directory.writeUInt32BE(at, 12 + i * 16 + 8)
    directory.writeUInt32BE(table.byteLength, 12 + i * 16 + 12)
    const padded = Buffer.alloc((table.byteLength + 3) & ~3)
    table.copy(padded)
    parts.push(padded)
    at += padded.byteLength
  })
  return Buffer.concat(parts)
}

// draws emoji each way a real font does: a PNG strike, COLR layers, an outline and a ligature
function emojiFont({ fsType = 0, truck = GREEN, ligature = true, star = null } = {}) {
  const glyphs = [
    Buffer.alloc(0),
    box(100, 0, 900, 800),
    PACKED,
    Buffer.alloc(0),
    star ??
      outline([
        [500, 800],
        [900, 400, false],
        [500, 0],
        [100, 400, false]
      ]),
    Buffer.alloc(0),
    Buffer.alloc(0),
    Buffer.alloc(0),
    Buffer.alloc(0),
    Buffer.alloc(0),
    enlarged(2, 100, 100),
    Buffer.alloc(0),
    Buffer.alloc(0),
    Buffer.alloc(0)
  ]
  const bitmaps = {
    5: [truck || GREEN],
    6: [MAGENTA],
    7: [ORANGE],
    8: [CYAN],
    11: [GREEN],
    12: [RED, BLUE]
  }
  const count = glyphs.length

  const loca = [0]
  for (const glyph of glyphs) loca.push(loca[loca.length - 1] + ((glyph.byteLength + 3) & ~3))
  const glyf = Buffer.alloc(loca[count])
  glyphs.forEach((glyph, i) => glyph.copy(glyf, loca[i]))

  const mapped = [
    [0xa9, 11],
    [0x200d, 9],
    [0x2640, 8],
    [0x2b50, 4],
    [0x1f17f, 11],
    [0x1f448, 13],
    [0x1f449, 12],
    [0x1f468, 7],
    [0x1f469, 8],
    [0x1f600, 3]
  ]
  if (truck) mapped.push([0x1f69a, 5])
  const groups = mapped.map(([code, glyph]) => u32(code, code, glyph))
  const cmap = Buffer.concat([
    u16(0, 1, 3, 10),
    u32(12),
    u16(12, 0),
    u32(16 + groups.length * 12, 0, groups.length),
    ...groups
  ])

  const data = []
  const offsets = [4 + (count + 1) * 4]
  for (let glyph = 0; glyph < count; glyph++) {
    // glyph 13 is glyph 12 mirrored, the way Apple stores an emoji that faces the other way
    const image = bitmaps[glyph]
      ? Buffer.concat([u16(0, 0), Buffer.from('png '), square(...bitmaps[glyph])])
      : glyph === 13
        ? Buffer.concat([u16(0, 0), Buffer.from('flip'), u16(12)])
        : Buffer.alloc(0)
    data.push(image)
    offsets.push(offsets[glyph] + image.byteLength)
  }
  const sbix = Buffer.concat([u16(1, 1), u32(1, 12), u16(16, 72), u32(...offsets), ...data])

  const head = Buffer.alloc(54)
  head.writeUInt32BE(0x00010000, 0)
  head.writeUInt32BE(0x5f0f3cf5, 12)
  head.writeUInt16BE(1000, 18)
  head.writeInt16BE(1, 50)
  const hhea = Buffer.alloc(36)
  hhea.writeUInt32BE(0x00010000, 0)
  hhea.writeInt16BE(800, 4)
  hhea.writeInt16BE(-200, 6)
  hhea.writeUInt16BE(count, 34)
  const maxp = Buffer.alloc(32)
  maxp.writeUInt32BE(0x00010000, 0)
  maxp.writeUInt16BE(count, 4)
  const os2 = Buffer.alloc(78)
  os2.writeUInt16BE(fsType, 8)

  const tables = {
    'OS/2': os2,
    COLR: Buffer.concat([u16(0, 1), u32(14, 20), u16(2), u16(3, 0, 2), u16(1, 0, 10, 1)]),
    CPAL: Buffer.concat([
      u16(0, 2, 1, 2),
      u32(14),
      u16(0),
      Buffer.from([RED[2], RED[1], RED[0], 255, BLUE[2], BLUE[1], BLUE[0], 255])
    ]),
    cmap,
    glyf,
    head,
    hhea,
    hmtx: u16(...glyphs.flatMap((_, glyph) => [glyph === 9 ? 0 : 1000, 0])),
    loca: u32(...loca),
    maxp,
    sbix
  }
  if (ligature) {
    // man, joiner, woman become the couple
    tables.GSUB = Buffer.concat([
      u32(0x00010000),
      u16(10, 30, 44),
      u16(1),
      Buffer.from('DFLT'),
      u16(8),
      u16(4, 0),
      u16(0, 0xffff, 1, 0),
      u16(1),
      Buffer.from('ccmp'),
      u16(8),
      u16(0, 1, 0),
      u16(1, 4),
      u16(4, 0, 1, 8),
      u16(1, 20, 1, 8),
      u16(1, 4),
      u16(6, 3, 9, 8),
      u16(1, 1, 7)
    ])
  }
  return sfnt(tables)
}

const FONT = emojiFont()

const SYSTEM = [
  '/System/Library/Fonts/Apple Color Emoji.ttc',
  '/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf',
  'C:\\Windows\\Fonts\\seguiemj.ttf'
].find((file) => {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
})

function text(pdf) {
  return [...pdfium.textPages(pdf)]
    .map((page) => page.text)
    .join('\n')
    .replace(/\s+/g, ' ')
    .trim()
}

// how many pixels of the first page are close to each of the given colours
function inks(pdf, colors) {
  const doc = pdfium.open(pdf)
  const { data } = doc.render(0, { scale: 2 })
  doc.close()
  const counts = colors.map(() => 0)
  for (let i = 0; i < data.length; i += 4) {
    colors.forEach(([r, g, b], k) => {
      if (
        Math.abs(data[i] - r) < 40 &&
        Math.abs(data[i + 1] - g) < 40 &&
        Math.abs(data[i + 2] - b) < 40
      ) {
        counts[k]++
      }
    })
  }
  return counts
}

function colored(pdf) {
  const doc = pdfium.open(pdf)
  const { data } = doc.render(0, { scale: 2 })
  doc.close()
  let count = 0
  for (let i = 0; i < data.length; i += 4) {
    if (Math.abs(data[i] - data[i + 1]) > 40 || Math.abs(data[i + 1] - data[i + 2]) > 40) count++
  }
  return count
}

test('an emoji is left out without an emoji font, and drawn in colour with one', (t) => {
  const plain = pdfium.compose(`Go ${TRUCK} now`)
  t.is(text(plain), 'Go now')
  t.is(colored(plain), 0)

  const pdf = pdfium.compose(`Go ${TRUCK} now`, { emojiFonts: [FONT] })
  t.is(text(pdf), `Go ${TRUCK} now`, 'the emoji copies out where it stands in the line')
  t.ok(inks(pdf, [GREEN])[0] > 50, 'its bitmap is on the page')
})

test('an emoji sequence the font joins is one glyph and copies out whole', (t) => {
  const pdf = pdfium.compose(`a ${COUPLE} b`, { emojiFonts: [FONT] })
  t.is(text(pdf), `a ${COUPLE} b`)
  const [joined, man, woman] = inks(pdf, [MAGENTA, ORANGE, CYAN])
  t.ok(joined > 50, 'the ligature is drawn')
  t.is(man + woman, 0, 'and not its parts')
})

test('a sequence the font does not join draws its parts and still copies out whole', (t) => {
  const pdf = pdfium.compose(`a ${COUPLE} b`, { emojiFonts: [emojiFont({ ligature: false })] })
  t.is(text(pdf), `a ${COUPLE} b`)
  const [joined, man, woman] = inks(pdf, [MAGENTA, ORANGE, CYAN])
  t.is(joined, 0)
  t.ok(man > 50 && woman > 50, 'both people are drawn')
})

test('colour layers are drawn as vectors in their palette colours', (t) => {
  const pdf = pdfium.compose(`a ${FACE} b`, { emojiFonts: [FONT] })
  t.is(text(pdf), `a ${FACE} b`)
  const [red, blue] = inks(pdf, [RED, BLUE])
  t.ok(red > 50, 'the lower layer shows around the upper one')
  t.ok(blue > 20 && blue < red, 'the upper layer, a composite glyph, is on top and smaller')
  t.absent(/\/Subtype\s*\/Image/.test(Buffer.from(pdf).toString('latin1')), 'with no bitmap')
})

test('a bitmap stored as the mirror of another is drawn mirrored', (t) => {
  // where along the page the pixels of each colour sit, on average
  const middles = (pdf, colors) => {
    const doc = pdfium.open(pdf)
    const { width, data } = doc.render(0, { scale: 2 })
    doc.close()
    return colors.map(([r, g, b]) => {
      let sum = 0
      let count = 0
      for (let i = 0; i < data.length; i += 4) {
        if (
          Math.abs(data[i] - r) < 40 &&
          Math.abs(data[i + 1] - g) < 40 &&
          Math.abs(data[i + 2] - b) < 40
        ) {
          sum += (i / 4) % width
          count++
        }
      }
      return sum / count
    })
  }
  const right = pdfium.compose('\u{1F449}', { emojiFonts: [FONT] })
  const left = pdfium.compose('\u{1F448}', { emojiFonts: [FONT] })
  t.is(text(left), '\u{1F448}')
  const [red, blue] = middles(right, [RED, BLUE])
  const [mirroredRed, mirroredBlue] = middles(left, [RED, BLUE])
  t.ok(red < blue, 'as stored, red is on the left')
  t.ok(mirroredRed > mirroredBlue, 'mirrored, it is on the right')
  t.ok(Math.abs(red - mirroredBlue) < 1, 'in the same place')
})

test('an emoji with only an outline takes the colour of its text', (t) => {
  const doc = pdfium.create()
  doc.addPage({ width: 200, height: 100 })
  const font = doc.loadFont('Helvetica')
  doc.loadEmojiFont(FONT)
  doc.draw(0, [
    { type: 'text', text: STAR, font, size: 40, x: 20, y: 30, color: BLUE },
    { type: 'text', text: STAR, font, size: 40, x: 100, y: 30, color: RED },
    { type: 'text', text: TRUCK, font, size: 40, x: 150, y: 30, opacity: 0.5 }
  ])
  const pdf = doc.save()
  doc.close()
  t.is(text(pdf), `${STAR} ${STAR} ${TRUCK}`)
  const [blue, red, green, faded] = inks(pdf, [BLUE, RED, GREEN, [128, 228, 128]])
  t.ok(blue > 400 && red > 400, 'each in the colour it was drawn with')
  t.ok(faded > 400 && green === 0, 'and a bitmap takes the opacity of its text')
})

test('draw places an emoji after the text before it and measureText counts it', (t) => {
  const doc = pdfium.create()
  doc.addPage({ width: 300, height: 100 })
  const font = doc.loadFont('Helvetica')
  doc.loadEmojiFont(FONT)
  t.is(
    Math.round(doc.measureText(`ab${TRUCK}cd`, font, 20) - doc.measureText('abcd', font, 20)),
    20,
    'the emoji is one em wide in this font'
  )

  const start = 10 + doc.measureText('ab', font, 20)
  doc.draw(0, [{ type: 'text', text: `ab${TRUCK}cd`, font, size: 20, x: 10, y: 40 }])
  const pdf = doc.save()
  doc.close()
  t.is(text(pdf), `ab${TRUCK}cd`)

  const shown = pdfium.open(pdf)
  const { width, data } = shown.render(0)
  shown.close()
  let left = Infinity
  let right = -Infinity
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 1] > 150 && data[i] < 60 && data[i + 2] < 60) {
      const x = (i / 4) % width
      left = Math.min(left, x)
      right = Math.max(right, x)
    }
  }
  t.ok(Math.abs(left - start) <= 2, 'it starts where the text before it ends')
  t.ok(Math.abs(right - left - 20) <= 2, 'and is as wide as it measures')
})

test('a pictograph Unicode shows as text stays with a font that draws it', (t) => {
  const plain = pdfium.compose('a \u00a9 b', { emojiFonts: [FONT] })
  t.is(text(plain), 'a \u00a9 b')
  t.is(colored(plain), 0, 'Helvetica draws the copyright sign')

  const asked = pdfium.compose('a \u00a9\ufe0f b', { emojiFonts: [FONT] })
  t.is(text(asked), 'a \u00a9\ufe0f b')
  t.ok(inks(asked, [GREEN])[0] > 50, 'with the emoji selector it comes from the emoji font')
})

test('a pictograph above the first plane goes to the emoji font even when the text font maps it', (t) => {
  // the text pipeline leaves these out whatever the font holds, so the emoji font is their only way
  const sign = '\u{1F17F}'
  const pdf = pdfium.compose(sign, { font: FONT, emojiFonts: [FONT] })
  t.is(text(pdf), sign)
  t.ok(inks(pdf, [GREEN])[0] > 50)
})

test('the spaces between emoji are read back, however wide the emoji', (t) => {
  const wide = emojiFont({ ligature: false })
  const line = `${TRUCK} ${COUPLE} ${TRUCK}  ${COUPLE}`
  const pdf = pdfium.compose(line, { emojiFonts: [wide] })
  t.is([...pdfium.textPages(pdf)][0].text, `${TRUCK} ${COUPLE} ${TRUCK} ${COUPLE}`)
})

test('an emoji no emoji font has is left out as before', (t) => {
  const pdf = pdfium.compose(`a ${PARTY} b ${TRUCK}`, { emojiFonts: [FONT] })
  t.is(text(pdf), `a b ${TRUCK}`)
})

// faces one after another, each with its tables moved to where it lands
function collection(faces) {
  const header = Buffer.alloc(12 + faces.length * 4)
  header.write('ttcf', 0, 'latin1')
  header.writeUInt32BE(0x00010000, 4)
  header.writeUInt32BE(faces.length, 8)
  let at = header.byteLength
  const parts = faces.map((face, i) => {
    header.writeUInt32BE(at, 12 + i * 4)
    const copy = Buffer.from(face)
    for (let k = 0; k < copy.readUInt16BE(4); k++) {
      const record = 12 + k * 16 + 8
      copy.writeUInt32BE(copy.readUInt32BE(record) + at, record)
    }
    at += copy.byteLength
    return copy
  })
  return Buffer.concat([header, ...parts])
}

test('emoji fonts are tried in order', (t) => {
  const other = emojiFont({ truck: MAGENTA })
  const [green, magenta] = inks(pdfium.compose(TRUCK, { emojiFonts: [other, FONT] }), [
    GREEN,
    MAGENTA
  ])
  t.ok(magenta > 50 && green === 0, 'the first font that has an emoji draws it')

  const without = emojiFont({ truck: false })
  const pdf = pdfium.compose(`${FACE} ${TRUCK}`, { emojiFonts: [without, FONT] })
  t.is(text(pdf), `${FACE} ${TRUCK}`)
  t.ok(inks(pdf, [GREEN])[0] > 50, 'the second font draws what the first lacks')

  const faces = collection([without, FONT])
  t.is(text(pdfium.compose(`a ${TRUCK}`, { emojiFonts: [faces] })), 'a', 'face 0 has no truck')
  const second = pdfium.compose(`a ${TRUCK}`, { emojiFonts: [{ data: faces, face: 1 }] })
  t.is(text(second), `a ${TRUCK}`, 'face 1 of the collection is read in place')
})

test('a sequence stays whole beside text that a fallback font draws', (t) => {
  // the font joins a man and the female sign, a character text fonts may draw as well
  const joined = `${MAN}\u200D\u2640`
  const pdf = pdfium.compose(`\u8FD9\u662F${joined}`, { fallbackFonts: [CJK], emojiFonts: [FONT] })
  t.is(text(pdf), `\u8FD9\u662F${joined}`)
  const [couple, man, woman] = inks(pdf, [MAGENTA, ORANGE, CYAN])
  t.ok(couple > 50, 'the sequence is one glyph')
  t.is(man + woman, 0, 'not cut where the font changes')
})

test('an emoji font whose licence forbids embedding or subsetting is skipped', (t) => {
  for (const fsType of [0x2, 0x100]) {
    const pdf = pdfium.compose(`a ${TRUCK} b`, { emojiFonts: [emojiFont({ fsType })] })
    t.is(text(pdf), 'a b')
  }
  const bitmaps = pdfium.compose(`${TRUCK} ${FACE}`, { emojiFonts: [emojiFont({ fsType: 0x200 })] })
  t.is(text(bitmaps), TRUCK, 'one that allows only its bitmaps gives no outlines')
})

test('emoji font arguments are checked, and bytes that are no font draw nothing', (t) => {
  t.exception.all(() => pdfium.compose('a', { emojiFonts: FONT }), /emojiFonts must be an array/)
  t.exception.all(
    () => pdfium.compose('a', { emojiFonts: ['Helvetica'] }),
    /emojiFonts\[0\] must be/
  )
  t.exception.all(
    () => pdfium.compose('a', { emojiFonts: [{ data: FONT, face: 1 }] }),
    /emojiFonts\[0\]\.face must be a face index from 0 to 0/
  )
  const doc = pdfium.create()
  t.exception.all(() => doc.loadEmojiFont(new Uint8Array(0)), /font must be TrueType font bytes/)
  doc.close()

  // 32767 contours that each claim to end at the last point or the first
  const ends = Array.from({ length: 32767 }, (_, i) => (i % 2 ? 0 : 65535))
  const greedy = emojiFont({ star: Buffer.concat([u16(32767, 0, 0, 0, 0), u16(...ends)]) })
  t.is(
    text(pdfium.compose(`a ${STAR} b`, { emojiFonts: [greedy] })),
    'a * b',
    'an outline that walks its points over and over is left to the text font'
  )

  const junk = Buffer.alloc(4096, 7)
  t.is(text(pdfium.compose(`a ${TRUCK} b`, { emojiFonts: [junk] })), 'a b')
  for (let cut = 0; cut < FONT.byteLength; cut += 37) {
    pdfium.compose(`${TRUCK}${COUPLE}${FACE}${STAR}`, { emojiFonts: [FONT.subarray(0, cut + 1)] })
  }
  t.pass('a font cut short anywhere is survived')
})

test('a line breaks between emoji and never inside a sequence', (t) => {
  const run = COUPLE.repeat(120)
  const pdf = pdfium.compose(run, { emojiFonts: [FONT] })
  const [page] = [...pdfium.textPages(pdf)]
  const lines = page.text.split(/\r?\n/).filter(Boolean)
  t.ok(lines.length > 1, 'the run wraps')
  t.ok(lines.every((line) => line.replaceAll(COUPLE, '') === ''))
  t.is(lines.join(''), run)

  // the letters fit on the first line and the emoji after them do not
  const tail = pdfium.compose(`aaaa ${'b'.repeat(40)}${TRUCK.repeat(60)}`, { emojiFonts: [FONT] })
  const [first, next] = [...pdfium.textPages(tail)][0].text.split(/\r?\n/).filter(Boolean)
  t.ok(first.startsWith('aaaa b') && first.endsWith(TRUCK), 'a line breaks after an emoji')
  t.ok(next.startsWith(TRUCK), 'and the word before the emoji is not carried down with them')
})

test('the same emoji is embedded once however often it is drawn', (t) => {
  const once = pdfium.compose(TRUCK, { emojiFonts: [FONT] })
  const often = pdfium.compose(`${TRUCK} `.repeat(200), { emojiFonts: [FONT] })
  const images = (pdf) =>
    Buffer.from(pdf)
      .toString('latin1')
      .split(/\/Subtype\s*\/Image/).length
  t.is(images(once), 2, 'one image')
  t.is(images(often), 2, 'and still one')
  const names = Buffer.from(often)
    .toString('latin1')
    .match(/\/FXX\d+ \d+ 0 R/g)
  t.is(names.length, 2, 'and the page names the emoji and the space between them once each')
  t.is(text(often).split(TRUCK).length - 1, 200)
})

test('emoji survive in every block of a composed document', async (t) => {
  const markdown = [
    `# Heading ${TRUCK}`,
    `Body **bold ${FACE}** and \`code ${STAR}\` and [a link ${TRUCK}](https://example.com).`,
    `- item ${COUPLE}`,
    `| a | b |\n| --- | --- |\n| ${TRUCK} | ${FACE} |`,
    `> quote ${STAR}`
  ].join('\n\n')
  const pdf = await pdfium.composeAsync(markdown, { emojiFonts: [FONT], pageNumbers: true })
  const found = text(pdf)
  for (const emoji of [TRUCK, FACE, STAR, COUPLE]) t.ok(found.includes(emoji), `has ${emoji}`)
  t.is(found.split(TRUCK).length - 1, 3)
})

test("the system's emoji font draws emoji that copy out", { skip: !SYSTEM }, (t) => {
  const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'
  const flag = '\u{1F1E7}\u{1F1F7}'
  const thumb = '\u{1F44D}\u{1F3FD}'
  const line = `Go ${TRUCK} with ${family} to ${flag} ${thumb} 1\ufe0f\u20e3`
  const pdf = pdfium.compose(line, { emojiFonts: [fs.readFileSync(SYSTEM)] })
  t.is(text(pdf), line)
  t.ok(colored(pdf) > 200, 'in colour')
  t.ok(pdf.byteLength < 200000, 'at kilobytes an emoji')
})
