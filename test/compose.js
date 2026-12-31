const test = require('brittle')
const fs = require('bare-fs')
const path = require('bare-path')
const png = require('bare-png')
const pdfium = require('..')
const binding = require('../binding')

const JPEG = fs.readFileSync(path.join(__dirname, 'fixtures', 'compose', 'photo.jpg'))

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

function gradientPng(width, height) {
  const data = Buffer.alloc(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = 200
    data[i * 4 + 1] = (i * 7) % 256
    data[i * 4 + 2] = 40
    data[i * 4 + 3] = 255
  }
  return png.encode({ width, height, data })
}

function inkBox(pdf, page) {
  const { width, height, data } = pdfium.render(pdf, page, { scale: 1 })
  let top = height
  let bottom = -1
  let left = width
  let right = -1
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      if (data[i] < 250 || data[i + 1] < 250 || data[i + 2] < 250) {
        top = Math.min(top, y)
        bottom = Math.max(bottom, y)
        left = Math.min(left, x)
        right = Math.max(right, x)
      }
    }
  }
  return { top, bottom, left, right, width, height }
}

test('addPage and draw place text, shapes and lines on a new page', (t) => {
  const doc = pdfium.create()
  t.is(doc.addPage({ width: 300, height: 200 }), 0)
  const font = doc.loadFont('Helvetica')
  doc.draw(0, [
    { type: 'rect', x: 10, y: 10, width: 100, height: 50, fill: [200, 0, 0] },
    { type: 'line', x1: 0, y1: 100, x2: 300, y2: 100, color: [0, 0, 255], lineWidth: 2 },
    { type: 'text', text: 'Hello blank page', font, size: 14, x: 20, y: 150 }
  ])
  const pdf = doc.save()
  doc.close()

  t.alike(pdfium.open(pdf).pageSize(0), { width: 300, height: 200 })
  t.ok(texts(pdf)[0].includes('Hello blank page'))
  const { data, width } = pdfium.render(pdf, 0, { scale: 1 })
  const at = (x, y) => [...data.subarray((y * width + x) * 4, (y * width + x) * 4 + 3)]
  t.alike(at(50, 170), [200, 0, 0], 'the rectangle is filled')
  t.ok(at(150, 100)[2] > 200 && at(150, 100)[0] < 80, 'the line is drawn')
})

test('addPage inserts at a position and keeps existing pages', (t) => {
  const doc = pdfium.create()
  doc.addPage()
  doc.addPage({ width: 200, height: 100, at: 0 })
  t.is(doc.pageCount(), 2)
  t.alike(doc.pageSize(0), { width: 200, height: 100 })
  t.exception.all(() => doc.addPage({ at: 5 }), /at must be/)
  t.exception.all(() => doc.addPage({ width: 0 }), /width must be/)
  doc.close()
})

test('measureText scales with the font size', (t) => {
  const doc = pdfium.create()
  const font = doc.loadFont('Helvetica')
  const small = doc.measureText('Measure me', font, 10)
  t.ok(small > 30 && small < 70, `Helvetica 10pt width is plausible (${small})`)
  t.ok(Math.abs(doc.measureText('Measure me', font, 20) - 2 * small) < 0.001)
  t.ok(
    doc.measureText('WWW', font, 10) > doc.measureText('iii', font, 10),
    'widths come from the font'
  )
  const { ascent, descent } = doc.fontMetrics(font, 10)
  t.ok(ascent > 5 && descent < 0)
  t.exception.all(() => doc.measureText('x', 99, 10), /not loaded/)
  t.exception.all(() => doc.loadFont('Comic Sans'), /built-in font/)
  doc.close()
})

test('draw places PNG and JPEG images', (t) => {
  const doc = pdfium.create()
  doc.addPage({ width: 300, height: 300 })
  doc.draw(0, [
    { type: 'image', image: gradientPng(20, 10), x: 10, y: 10, width: 100, height: 50 },
    { type: 'image', image: JPEG, x: 150, y: 150, width: 120, height: 90 }
  ])
  const pdf = doc.save()
  doc.close()
  t.is(pdfium.open(pdf).extractImages(0).length, 2)
})

function noisyPng(width, height, alpha = 255) {
  const data = Buffer.alloc(width * height * 4)
  let x = 2463534242
  for (let i = 0; i < width * height; i++) {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    data[i * 4] = x & 255
    data[i * 4 + 1] = (x >>> 8) & 255
    data[i * 4 + 2] = (x >>> 16) & 255
    data[i * 4 + 3] = alpha
  }
  return png.encode({ width, height, data })
}

function count(pdf, pattern) {
  return (Buffer.from(pdf).toString('latin1').match(pattern) || []).length
}

test('compose stores an image used on several pages once', (t) => {
  const image = noisyPng(200, 200)
  const once = pdfium.compose([{ type: 'image', data: image, width: 100 }])
  const blocks = []
  for (let i = 0; i < 10; i++) {
    if (i) blocks.push({ type: 'pageBreak' })
    blocks.push({ type: 'image', data: image, width: 100 })
  }
  const tenTimes = pdfium.compose(blocks)
  t.is(pdfium.pageCount(tenTimes), 10)
  t.ok(
    tenTimes.byteLength < once.byteLength * 1.2,
    `${tenTimes.byteLength} bytes for ten uses vs ${once.byteLength} for one`
  )
  for (let page = 0; page < 10; page++) {
    t.is(pdfium.open(tenTimes).extractImages(page).length, 1, `page ${page + 1} shows the image`)
  }
})

test('draw reuses an image passed as the same buffer', (t) => {
  const image = noisyPng(200, 200)
  const doc = pdfium.create()
  doc.addPage({ width: 300, height: 300 })
  doc.addPage({ width: 300, height: 300 })
  doc.draw(0, [{ type: 'image', image, x: 10, y: 10, width: 100, height: 100 }])
  doc.draw(1, [{ type: 'image', image, x: 10, y: 10, width: 100, height: 100 }])
  const twice = doc.save()
  doc.close()
  const single = pdfium.create()
  single.addPage({ width: 300, height: 300 })
  single.draw(0, [{ type: 'image', image, x: 10, y: 10, width: 100, height: 100 }])
  const once = single.save()
  single.close()
  t.ok(twice.byteLength < once.byteLength * 1.2, `${twice.byteLength} bytes vs ${once.byteLength}`)
})

const CRC_TABLE = new Uint32Array(256)
for (let n = 0; n < 256; n++) {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  CRC_TABLE[n] = c >>> 0
}

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  let crc = 0xffffffff
  for (const byte of body) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  const head = Buffer.alloc(4)
  head.writeUInt32BE(data.length)
  const tail = Buffer.alloc(4)
  tail.writeUInt32BE((crc ^ 0xffffffff) >>> 0)
  return Buffer.concat([head, body, tail])
}

function paeth(left, up, corner) {
  const estimate = left + up - corner
  const fromLeft = Math.abs(estimate - left)
  const fromUp = Math.abs(estimate - up)
  const fromCorner = Math.abs(estimate - corner)
  if (fromLeft <= fromUp && fromLeft <= fromCorner) return left
  return fromUp <= fromCorner ? up : corner
}

function filteredPng(width, height, channels) {
  const row = width * channels
  const pixels = Buffer.alloc(row * height)
  let x = 88172645
  for (let i = 0; i < pixels.length; i++) {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    pixels[i] = i % 7 === 0 ? x & 255 : (i * 3) & 255
  }

  const scan = Buffer.alloc((row + 1) * height)
  for (let y = 0; y < height; y++) {
    const filter = y % 5
    scan[y * (row + 1)] = filter
    for (let i = 0; i < row; i++) {
      const left = i >= channels ? pixels[y * row + i - channels] : 0
      const up = y > 0 ? pixels[(y - 1) * row + i] : 0
      const corner = y > 0 && i >= channels ? pixels[(y - 1) * row + i - channels] : 0
      const predicted = [0, left, up, (left + up) >> 1, paeth(left, up, corner)][filter]
      scan[y * (row + 1) + 1 + i] = (pixels[y * row + i] - predicted) & 255
    }
  }

  let a = 1
  let b = 0
  for (const byte of scan) {
    a = (a + byte) % 65521
    b = (b + a) % 65521
  }
  const stored = Buffer.alloc(5)
  stored[0] = 1
  stored.writeUInt16LE(scan.length, 1)
  stored.writeUInt16LE(~scan.length & 0xffff, 3)
  const check = Buffer.alloc(4)
  check.writeUInt32BE(((b << 16) | a) >>> 0)
  const stream = Buffer.concat([Buffer.from([0x78, 0x01]), stored, scan, check])

  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = channels === 3 ? 2 : 6
  const half = stream.length >> 1
  const file = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', stream.subarray(0, half)),
    pngChunk('IDAT', stream.subarray(half)),
    pngChunk('IEND', Buffer.alloc(0))
  ])

  const rgba = Buffer.alloc(width * height * 4, 255)
  for (let i = 0; i < width * height; i++) {
    pixels.copy(rgba, i * 4, i * channels, i * channels + channels)
  }
  return { file, rgba }
}

test('the addon decodes RGB and RGBA PNGs to the pixels bare-png gives', (t) => {
  for (const channels of [3, 4]) {
    const { file, rgba } = filteredPng(37, 23, channels)
    const [pixels] = binding.decodePngs([file])
    t.ok(pixels, `${channels} channels decode in the addon`)
    if (!pixels) continue
    const reference = png.decode(file)
    const expected = Buffer.from(
      reference.data.buffer,
      reference.data.byteOffset,
      reference.data.byteLength
    )
    t.is(pixels[0], reference.width)
    t.is(pixels[1], reference.height)
    t.ok(Buffer.from(pixels[2]).equals(expected), `${channels} channels match bare-png`)
    t.ok(Buffer.from(pixels[2]).equals(rgba), `${channels} channels match the source pixels`)
  }
})

test('the addon leaves a PNG it does not handle to bare-png', (t) => {
  const { file } = filteredPng(8, 8, 3)
  const header = Buffer.from(file.subarray(16, 29))
  header[12] = 1
  const interlaced = Buffer.concat([
    file.subarray(0, 8),
    pngChunk('IHDR', header),
    file.subarray(33)
  ])
  t.alike(binding.decodePngs([interlaced, file.subarray(0, 40), Buffer.from('not a png')]), [
    null,
    null,
    null
  ])
})

test('draw decodes several PNG images in one call as it does one at a time', (t) => {
  const images = [gradientPng(60, 40), noisyPng(50, 50), gradientPng(33, 71)]
  const place = (image, i) => ({
    type: 'image',
    image,
    x: 10 + i * 90,
    y: 10,
    width: 80,
    height: 80
  })
  const together = pdfium.create()
  together.addPage({ width: 300, height: 120 })
  together.draw(0, images.map(place))
  const apart = pdfium.create()
  apart.addPage({ width: 300, height: 120 })
  images.forEach((image, i) => apart.draw(0, [place(image, i)]))
  t.ok(together.render(0).data.equals(apart.render(0).data))
  together.close()
  apart.close()
})

test('a PNG with bytes after its end draws like the same PNG without them', (t) => {
  const clean = noisyPng(40, 30)
  const padded = Buffer.concat([clean, Buffer.from('bytes after IEND')])
  const drawn = (image) => {
    const doc = pdfium.create()
    doc.addPage({ width: 100, height: 100 })
    doc.draw(0, [{ type: 'image', image, x: 10, y: 10, width: 80, height: 60 }])
    const { data } = doc.render(0)
    doc.close()
    return data
  }
  t.ok(drawn(clean).equals(drawn(padded)))
})

test('opaque images have no soft mask and translucent ones keep it', (t) => {
  t.is(count(pdfium.compose([{ type: 'image', data: noisyPng(40, 40) }]), /\/SMask/g), 0)
  t.is(count(pdfium.compose([{ type: 'image', data: noisyPng(40, 40, 128) }]), /\/SMask/g), 1)
})

test('extractImages returns a drawn image at full size with its place on the page', (t) => {
  const doc = pdfium.create()
  doc.addPage({ width: 300, height: 300 })
  doc.draw(0, [{ type: 'image', image: gradientPng(80, 40), x: 20, y: 30, width: 160, height: 80 }])
  const [image] = doc.extractImages(0)
  doc.close()
  t.alike([image.width, image.height], [80, 40])
  t.alike(image.bounds, { x: 20, y: 30, width: 160, height: 80 })
})

test('imageBounds finds a drawn image where extractImages does, without decoding it', (t) => {
  const doc = pdfium.create()
  doc.addPage({ width: 300, height: 300 })
  doc.draw(0, [{ type: 'image', image: gradientPng(80, 40), x: 20, y: 30, width: 160, height: 80 }])
  t.alike(doc.imageBounds(0), [{ x: 20, y: 30, width: 160, height: 80 }])
  t.alike(
    doc.imageBounds(0),
    doc.extractImages(0).map((image) => image.bounds)
  )
  doc.close()
})

test('pageFlags counts a figure sliced into tiles as one image', (t) => {
  const doc = pdfium.create()
  doc.addPage({ width: 400, height: 400 })
  doc.addPage({ width: 400, height: 400 })
  // each tile is 4% of the page, under the decoration cutoff on its own
  const tile = (x, y) => ({
    type: 'image',
    image: gradientPng(40, 40),
    x,
    y,
    width: 80,
    height: 80
  })
  doc.draw(0, [tile(100, 100), tile(180, 100), tile(100, 180), tile(180, 180)])
  doc.draw(1, [tile(100, 100)])
  t.is(doc.pageFlags(0).hasImage, true, 'four tiles make a figure')
  t.is(doc.imageBounds(0).length, 4)
  t.is(doc.pageFlags(1).hasImage, false, 'one small tile stays decoration')
  t.is(doc.imageBounds(1).length, 1, 'imageBounds still reports it')
  doc.close()
})

test('thin images add up to no picture, in pageFlags and imageBounds alike', (t) => {
  const doc = pdfium.create()
  doc.addPage({ width: 400, height: 400 })
  // ten strips, each 6pt tall: 11% of the page between them, none a picture on its own
  const strip = (y) => ({
    type: 'image',
    image: gradientPng(60, 2),
    x: 50,
    y,
    width: 300,
    height: 6
  })
  doc.draw(
    0,
    Array.from({ length: 10 }, (_, i) => strip(50 + i * 20))
  )
  t.is(doc.pageFlags(0).hasImage, false)
  t.alike(doc.imageBounds(0), [])
  t.alike(doc.extractImages(0), [])
  doc.close()
})

test('imageBounds of a page with no images is empty', (t) => {
  const doc = pdfium.create()
  doc.addPage()
  doc.draw(0, [{ type: 'rect', x: 10, y: 10, width: 100, height: 100 }])
  t.alike(doc.imageBounds(0), [])
  doc.close()
})

test('pageBox moves imageBounds onto the page a clip renders, past an offset crop box', (t) => {
  const doc = pdfium.create()
  doc.addPage({ width: 400, height: 300 })
  doc.draw(0, [
    { type: 'image', image: gradientPng(80, 40), x: 120, y: 30, width: 160, height: 80 }
  ])
  const cropped = Buffer.from(
    Buffer.from(doc.save())
      .toString('latin1')
      .replace(/\/Type ?\/Page\b(?!s)/, '/CropBox [100 0 400 300] $&'),
    'latin1'
  )
  doc.close()

  const page = pdfium.open(cropped)
  const box = page.pageBox(0)
  const [figure] = page.imageBounds(0)
  t.alike(box, { x: 100, y: 0, width: 300, height: 300 })
  t.alike(figure, { x: 120, y: 30, width: 160, height: 80 }, 'positions stay in page space')
  const clip = { ...figure, x: figure.x - box.x, y: figure.y - box.y }
  const { data } = page.render(0, { clip })
  page.close()
  let paper = 0
  for (let i = 0; i < data.length; i += 4) {
    if (data[i] > 250 && data[i + 1] > 250 && data[i + 2] > 250) paper++
  }
  t.is(paper, 0, 'the clip is all image')
})

test('pageBox of an uncropped page is the whole page', (t) => {
  const doc = pdfium.create()
  doc.addPage({ width: 300, height: 200 })
  t.alike(doc.pageBox(0), { x: 0, y: 0, width: 300, height: 200 })
  t.exception.all(() => doc.pageBox(1), /out of range/)
  doc.close()
})

test('draw rejects bad items', (t) => {
  const doc = pdfium.create()
  doc.addPage()
  t.exception.all(() => doc.draw(0, [{ type: 'circle' }]), /type of text, rect, line, image, link/)
  t.exception.all(
    () => doc.draw(0, [{ type: 'link', uri: '', x: 0, y: 0, width: 1, height: 1 }]),
    /link uri must be a well-formed string/
  )
  t.exception.all(
    () =>
      doc.draw(0, [
        {
          type: 'link',
          uri: 'https://a.example/' + 'é'.repeat(1400),
          x: 0,
          y: 0,
          width: 1,
          height: 1
        }
      ]),
    /8192 characters once encoded/
  )
  t.exception.all(
    () =>
      doc.draw(0, [{ type: 'link', uri: 'https://a.example', x: 0, y: 0, width: 0, height: 1 }]),
    /link width must be greater than 0/
  )
  t.exception.all(
    () => doc.draw(0, [{ type: 'rect', x: 0, y: 0, width: 1 }]),
    /height must be a number/
  )
  t.exception.all(
    () => doc.draw(0, [{ type: 'line', x1: 0, y1: 0, x2: 1, y2: 1, color: [300, 0, 0] }]),
    /line color/
  )
  t.exception.all(
    () =>
      doc.draw(0, [{ type: 'image', image: Buffer.from('nope'), x: 0, y: 0, width: 1, height: 1 }]),
    /PNG or JPEG/
  )
  t.exception.all(() => doc.draw(3, []), /out of range/)
  doc.close()
})

test('drawAsync matches draw', async (t) => {
  const doc = pdfium.create()
  doc.addPage({ width: 200, height: 200 })
  const font = doc.loadFont('Times-Roman')
  await doc.drawAsync(0, [
    { type: 'text', text: 'Drawn off the main thread', font, size: 12, x: 10, y: 100 }
  ])
  const pdf = await doc.saveAsync()
  doc.close()
  t.ok(texts(pdf)[0].includes('Drawn off the main thread'))
})

test('compose lays out Markdown into a PDF', (t) => {
  const pdf = pdfium.compose(
    [
      '# Quarterly Report',
      '',
      'Revenue grew **18%**, driven by *pear* sales and `cold-chain` sites.',
      '',
      '## Highlights',
      '',
      '- Three new sites',
      '- Irrigation upgrade',
      '  - North field',
      '  - South field',
      '',
      '1. First',
      '2. Second',
      '',
      '> Growth came from the regions we invested in.',
      '',
      '| Region | Revenue |',
      '| --- | --- |',
      '| North | $1.2M |',
      '',
      '```',
      'const total = north + south',
      '```',
      '',
      '---',
      '',
      'The end.'
    ].join('\n')
  )
  const [text] = texts(pdf)
  const order = [
    'Quarterly Report',
    'Revenue grew 18%, driven by pear sales and cold-chain sites.',
    'Highlights',
    'Three new sites',
    'North field',
    'South field',
    '1. First',
    '2. Second',
    'Growth came from the regions we invested in.',
    'Region',
    '$1.2M',
    'const total = north + south',
    'The end.'
  ]
  let at = -1
  for (const piece of order) {
    const next = text.indexOf(piece, at + 1)
    t.ok(next > at, `'${piece}' appears in order`)
    at = next
  }
  t.absent(text.includes('**') || text.includes('`'), 'inline markers are not printed')
})

test('compose flows long content across pages inside the margins', (t) => {
  const words = Array.from({ length: 3000 }, (_, i) => `word${i}`)
  const pdf = pdfium.compose([{ type: 'paragraph', text: words.join(' ') }], { margin: 50 })
  const pages = texts(pdf)
  t.ok(pages.length > 3, `spans ${pages.length} pages`)
  const all = pages.join(' ').split(/\s+/).filter(Boolean)
  t.alike(all, words, 'every word appears once, in order')

  for (let page = 0; page < pages.length; page++) {
    const box = inkBox(pdf, page)
    t.ok(
      box.left >= 49 && box.right <= box.width - 49,
      `page ${page + 1} stays inside the side margins`
    )
    t.ok(
      box.top >= 49 && box.bottom <= box.height - 49,
      `page ${page + 1} stays inside the top and bottom margins`
    )
  }
})

test('compose repeats a table header on every page the table spans', (t) => {
  const rows = Array.from({ length: 120 }, (_, i) => [`row ${i + 1}`, String(i * 2)])
  const pdf = pdfium.compose([{ type: 'table', header: ['Label', 'Double'], rows }])
  const pages = texts(pdf)
  t.ok(pages.length >= 3)
  for (const page of pages) {
    t.ok(page.includes('Label') && page.includes('Double'), 'header on the page')
  }
  t.ok(pages.join('\n').includes('row 120'), 'the last row is there')
})

test('compose wraps long table cells', (t) => {
  const long = 'This note is far too long to fit on one line of a narrow column, so it wraps.'
  const pdf = pdfium.compose([{ type: 'table', header: ['A', 'B', 'C'], rows: [['x', long, 'y']] }])
  const box = inkBox(pdf, 0)
  t.ok(box.right <= box.width - 56, 'the table stays inside the right margin')
  t.ok(texts(pdf)[0].replace(/\s+/g, ' ').includes(long))
})

test('compose places images from blocks and data URIs', (t) => {
  const image = gradientPng(40, 20)
  const pdf = pdfium.compose([
    { type: 'image', data: image, caption: 'A gradient' },
    { type: 'image', data: JPEG, width: 100 }
  ])
  t.is(pdfium.open(pdf).extractImages(0).length, 2)
  t.ok(texts(pdf)[0].includes('A gradient'))

  const fromMarkdown = pdfium.compose(`![chart](data:image/png;base64,${image.toString('base64')})`)
  t.is(pdfium.open(fromMarkdown).extractImages(0).length, 1)
  const linked = pdfium.compose('![a chart](https://example.com/chart.png)')
  t.ok(texts(linked)[0].includes('[a chart]'), 'a remote image becomes its alt text')
})

test('compose supports page size, landscape, page breaks and page numbers', (t) => {
  const pdf = pdfium.compose('First page\n\n\\pagebreak\n\nSecond page', {
    pageSize: 'Letter',
    landscape: true,
    pageNumbers: true
  })
  const doc = pdfium.open(pdf)
  t.is(doc.pageCount(), 2)
  t.alike(doc.pageSize(0), { width: 792, height: 612 })
  doc.close()
  const pages = texts(pdf)
  t.ok(pages[0].includes('First page') && pages[0].includes('1 / 2'))
  t.ok(pages[1].includes('Second page') && pages[1].includes('2 / 2'))
})

test('compose accepts runs and nested list items as blocks', (t) => {
  const pdf = pdfium.compose([
    { type: 'paragraph', text: [{ text: 'Bold ', bold: true }, { text: 'and plain' }] },
    { type: 'list', ordered: true, items: ['one', { text: 'two', items: ['two a', 'two b'] }] }
  ])
  const [text] = texts(pdf)
  t.ok(text.includes('Bold and plain'))
  t.ok(text.includes('2. two') && text.includes('two b'))
})

test('compose draws text in the built-in fonts only when they can', (t) => {
  t.ok(texts(pdfium.compose('Café “quoted” — €5'))[0].includes('Café “quoted” — €5'))
  t.exception.all(() => pdfium.compose('Tokyo 東京'), /U\+6771.*TrueType font/)
  t.exception.all(() => pdfium.compose('Москва'), /U\+041C/)
})

test('compose drops emoji and swaps symbols the built-in fonts lack', (t) => {
  const [text] = texts(
    pdfium.compose('Ferns 🌿🌱 daily → soil ≥ 2 cm. ✅ done ❌ not 👍🏽 🇧🇷 👨‍👩‍👧 Łódź ﬁne © ™')
  )
  t.is(text.replace(/\s+/g, ' ').trim(), 'Ferns daily -> soil >= 2 cm. v done x not Lódz fine © ™')
})

test('compose drops emoji with a TrueType font too', { skip: !TRUETYPE }, (t) => {
  const [text] = texts(pdfium.compose('Ferns 🌿 grow', { font: fs.readFileSync(TRUETYPE) }))
  t.is(text.replace(/\s+/g, ' ').trim(), 'Ferns grow')
})

test('compose draws any script with a TrueType font', { skip: !TRUETYPE }, (t) => {
  const font = fs.readFileSync(TRUETYPE)
  const text = 'Москва · Ελληνικά'
  const pdf = pdfium.compose([{ type: 'paragraph', text }], { font })
  t.ok(texts(pdf)[0].includes(text))
})

test('compose can encrypt what it writes', async (t) => {
  const pdf = pdfium.compose('Secret plans', { encrypt: { password: 'pw' } })
  t.exception(() => pdfium.open(pdf))
  t.ok([...pdfium.textPages(pdf, { password: 'pw' })][0].text.includes('Secret plans'))
  const later = await pdfium.composeAsync('Async plans', { encrypt: { password: 'pw' } })
  t.ok([...pdfium.textPages(later, { password: 'pw' })][0].text.includes('Async plans'))
})

test('compose explains bad input', (t) => {
  t.exception.all(() => pdfium.compose(42), /Markdown string or an array of blocks/)
  t.exception.all(() => pdfium.compose([{ type: 'chart' }]), /block type must be one of/)
  t.exception.all(() => pdfium.compose('x', { pageSize: 'B7' }), /pageSize must be/)
  t.exception.all(() => pdfium.compose('x', { font: 'Comic Sans' }), /font must be/)
  t.exception.all(() => pdfium.compose('x', { margin: 400 }), /margin leaves no room/)
  t.exception.all(() => pdfium.compose([{ type: 'heading', level: 9, text: 'x' }]), /heading level/)
  t.exception.all(
    () => pdfium.compose([{ type: 'image', data: Buffer.from('nope') }]),
    /PNG or JPEG/
  )
})

function pageLines(pdf) {
  return texts(pdf).map((page) =>
    page
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
  )
}

test('compose never leaves one line of a paragraph alone on a page', (t) => {
  const blocks = Array.from({ length: 60 }, (_, p) => ({
    type: 'paragraph',
    text: Array.from({ length: 9 + ((p * 7) % 40) }, (_, w) => `p${p}w${w}`).join(' ')
  }))
  const pages = pageLines(pdfium.compose(blocks))
  t.ok(pages.length > 3)
  const owner = (line) => /p(\d+)w/.exec(line)?.[1]
  for (let i = 0; i + 1 < pages.length; i++) {
    const tail = owner(pages[i].at(-1))
    const head = owner(pages[i + 1][0])
    if (tail !== head) continue
    const before = pages[i].filter((line) => owner(line) === tail).length
    const after = pages[i + 1].filter((line) => owner(line) === head).length
    t.ok(before >= 2 && after >= 2, `paragraph ${tail} splits ${before} / ${after}`)
  }
})

test('compose keeps a heading with the text after it', (t) => {
  const blocks = []
  for (let s = 0; s < 40; s++) {
    blocks.push({ type: 'heading', level: 2, text: `Section ${s}` })
    blocks.push({
      type: 'paragraph',
      text: Array.from({ length: 30 + (s % 4) * 12 }, (_, w) => `s${s}w${w}`).join(' ')
    })
  }
  const pages = pageLines(pdfium.compose(blocks))
  for (const lines of pages) {
    t.absent(/^Section \d+$/.test(lines.at(-1)), `a page ends with "${lines.at(-1)}"`)
  }
})

test('compose draws each list bullet beside its item, across page breaks', (t) => {
  const items = Array.from({ length: 80 }, (_, n) =>
    Array.from({ length: 10 + ((n * 5) % 25) }, (_, w) => `i${n}w${w}`).join(' ')
  )
  const pages = pageLines(pdfium.compose([{ type: 'list', items }]))
  const lines = pages.flat()
  for (let n = 0; n < items.length; n++) {
    const line = lines.find((l) => l.includes(`i${n}w0 `) || l.endsWith(`i${n}w0`))
    t.ok(line && line.startsWith('•'), `item ${n} starts with its bullet`)
  }
})

test('compose keeps Markdown list numbering and loose lists', (t) => {
  const [started] = texts(pdfium.compose('3. third\n4. fourth'))
  t.ok(started.includes('3. third') && started.includes('4. fourth'))
  const [loose] = texts(pdfium.compose('1. one\n\n2. two\n\n3. three'))
  t.ok(loose.includes('1. one') && loose.includes('2. two') && loose.includes('3. three'))
  const [nested] = texts(pdfium.compose('- a\n  5. five\n  6. six'))
  t.ok(nested.includes('5. five') && nested.includes('6. six'))
  const [split] = texts(pdfium.compose('- bullet\n\n1. number'))
  t.ok(
    split.includes('• bullet') && split.includes('1. number'),
    'a different marker starts a new list'
  )
})

test('compose keeps a # that ends a heading', (t) => {
  const [text] = texts(pdfium.compose('## Intro to C#\n\n# F#\n\n# Closed ##'))
  t.ok(text.includes('Intro to C#'))
  t.ok(text.includes('F#'))
  t.ok(text.includes('Closed') && !text.includes('Closed #'))
})

test('compose reads inline Markdown the way it is written', (t) => {
  const [text] = texts(
    pdfium.compose(
      [
        '2 ** 10 = 1024 and 3 * 4 = 12',
        '',
        'Use `<br>` and `arr[0](x)` in code.',
        '',
        'See [the docs](https://example.com/a_(b)) for more.'
      ].join('\n')
    )
  )
  t.ok(text.includes('2 ** 10 = 1024 and 3 * 4 = 12'))
  t.ok(text.includes('Use <br> and arr[0](x) in code.'))
  t.ok(text.includes('See the docs for more.'))
})

test('compose keeps decomposed accents with the built-in fonts', (t) => {
  t.ok(texts(pdfium.compose('café and naïve'))[0].includes('café and naïve'))
})

const SMALL = { pageSize: [400, 400], margin: 50, fontSize: 10, lineHeight: 1.4 }

function lines(prefix, count) {
  return [{ text: Array.from({ length: count }, (_, i) => `${prefix}${i + 1}`).join('\n') }]
}

test('compose moves a 3-line paragraph whole when only 2 lines fit', (t) => {
  const pages = pageLines(
    pdfium.compose(
      [
        { type: 'paragraph', text: lines('f', 19) },
        { type: 'paragraph', text: lines('x', 3) }
      ],
      SMALL
    )
  )
  t.is(pages.length, 2)
  t.absent(
    pages[0].some((line) => /^x\d$/.test(line)),
    'no line of the 3-line paragraph is left behind'
  )
  t.alike(pages[1], ['x1', 'x2', 'x3'])
})

test('compose moves a heading when the gap under it leaves room for one line', (t) => {
  const pages = pageLines(
    pdfium.compose(
      [
        { type: 'paragraph', text: lines('f', 16) },
        { type: 'heading', level: 2, text: 'Stranded?' },
        { type: 'paragraph', text: lines('x', 3) }
      ],
      SMALL
    )
  )
  t.absent(pages[0].includes('Stranded?'), 'the heading is not left at the foot of the page')
  t.alike(pages[1], ['Stranded?', 'x1', 'x2', 'x3'])
})

function linksOf(pdf) {
  const doc = pdfium.open(pdf)
  const links = []
  for (let page = 0; page < doc.pageCount(); page++) {
    for (const link of doc.links(page)) links.push({ ...link, page })
  }
  doc.close()
  return links
}

function around(link, rect) {
  const inside = (x, y) =>
    x >= link.x - 0.5 &&
    x <= link.x + link.width + 0.5 &&
    y >= link.y - 0.5 &&
    y <= link.y + link.height + 0.5
  return inside(rect.x + rect.width / 2, rect.y + rect.height / 2)
}

test('draw adds a link that opens its URI', (t) => {
  const doc = pdfium.create()
  doc.addPage({ width: 300, height: 200 })
  doc.draw(0, [
    { type: 'link', uri: 'https://example.com/a', x: 20, y: 30, width: 100, height: 14 }
  ])
  const [link] = linksOf(doc.save())
  doc.close()
  t.is(link.uri, 'https://example.com/a')
  t.is(link.page, 0)
  t.ok(Math.abs(link.x - 20) < 0.01 && Math.abs(link.y - 30) < 0.01)
  t.ok(Math.abs(link.width - 100) < 0.01 && Math.abs(link.height - 14) < 0.01)
})

test('draw and watermark draw a tab or line break in text as a space', (t) => {
  const textOf = (bytes) => {
    const back = pdfium.open(bytes)
    const text = back.extractText(0)
    back.close()
    return text
  }
  for (const font of TRUETYPE ? ['Helvetica', fs.readFileSync(TRUETYPE)] : ['Helvetica']) {
    const doc = pdfium.create()
    doc.addPage({ width: 400, height: 200 })
    const f = doc.loadFont(font)
    doc.draw(0, [
      { type: 'text', text: 'tab\there', font: f, size: 20, x: 10, y: 150 },
      { type: 'text', text: 'line\nbreak', font: f, size: 20, x: 10, y: 100 }
    ])
    const text = textOf(doc.save())
    doc.close()
    const name = typeof font === 'string' ? font : 'TrueType'
    t.ok(text.includes('tab here'), `${name}: ${JSON.stringify(text)}`)
    t.ok(text.includes('line break'), `${name}: ${JSON.stringify(text)}`)
  }
  const doc = pdfium.create()
  doc.addPage({ width: 400, height: 200 })
  const blank = doc.save()
  doc.close()
  t.is(textOf(pdfium.watermark(blank, 'DRAFT\tCOPY')).trim(), 'DRAFT COPY')
})

test('draw percent-encodes a link URI outside ASCII', (t) => {
  const doc = pdfium.create()
  doc.addPage()
  doc.draw(0, [
    { type: 'link', uri: 'https://exemplo.com.br/café 1', x: 0, y: 0, width: 10, height: 10 }
  ])
  t.is(linksOf(doc.save())[0].uri, 'https://exemplo.com.br/caf%C3%A9%201')
  doc.close()
})

test('compose makes Markdown links clickable over their text', (t) => {
  const pdf = pdfium.compose(
    [
      '# Report with [a **bold** link](https://example.com/h)',
      '',
      'See [the docs](https://example.com/a_(b)) and [mail](mailto:a@b.co).',
      '',
      '| Site | URL |',
      '|---|---|',
      '| A | [open](https://table.example) |'
    ].join('\n')
  )
  const links = linksOf(pdf)
  t.alike(
    links.map((link) => link.uri),
    ['https://example.com/h', 'https://example.com/a_(b)', 'mailto:a@b.co', 'https://table.example']
  )
  const doc = pdfium.open(pdf)
  for (const [link, text] of links.map((link, i) => [
    link,
    ['a bold link', 'the docs', 'mail', 'open'][i]
  ])) {
    const [found] = doc.findText(0, text)
    t.ok(
      found.rects.every((rect) => around(link, rect)),
      `${text} is inside its link`
    )
  }
  doc.close()
})

test('compose links bare and angle-bracket URLs without their trailing punctuation', (t) => {
  const pdf = pdfium.compose(
    'Go to <https://angle.example/x?y=1>, or https://bare.example/path_(x)). Then https://end.example.'
  )
  t.alike(
    linksOf(pdf).map((link) => link.uri),
    ['https://angle.example/x?y=1', 'https://bare.example/path_(x)', 'https://end.example']
  )
  t.ok(texts(pdf)[0].includes('https://bare.example/path_(x)).'))
})

test('compose links only web and mail addresses', (t) => {
  const pdf = pdfium.compose(
    [
      '[rel](./file.pdf) [js](javascript:alert(1)) [ftp](ftp://a.example)',
      '![img](https://img.example/a.png) `https://code.example` xhttps://word.example',
      '',
      '```',
      'https://fence.example',
      '```'
    ].join('\n')
  )
  t.alike(linksOf(pdf), [])
  t.ok(texts(pdf)[0].includes('rel js ftp'))
})

test('compose links runs that carry an href', (t) => {
  const pdf = pdfium.compose([
    { type: 'paragraph', text: ['Open ', { text: 'the site', href: 'https://runs.example' }] },
    { type: 'list', items: [[{ text: 'item', href: 'https://list.example' }]] }
  ])
  t.alike(
    linksOf(pdf).map((link) => link.uri),
    ['https://runs.example', 'https://list.example']
  )
})

test('compose links an image inside a link label to the outer target', (t) => {
  const pdf = pdfium.compose(
    [
      '[Download ![icon](https://cdn.example/i.png) now](https://example.com/get)',
      '',
      '[![CI](https://img.example/b.svg)](https://ci.example)'
    ].join('\n')
  )
  t.alike(
    linksOf(pdf).map((link) => link.uri),
    ['https://example.com/get', 'https://ci.example']
  )
  t.ok(texts(pdf)[0].includes('Download icon now'))
})

test('compose prints a link no PDF link can hold as plain text', (t) => {
  const long = 'https://a.example/' + 'x'.repeat(9000)
  const wide = 'https://ja.example/' + 'é'.repeat(1400)
  const pdf = pdfium.compose(`see ${long}\n\n[wiki](${wide}) and [ok](https://ok.example)`)
  t.alike(
    linksOf(pdf).map((link) => link.uri),
    ['https://ok.example']
  )
  t.ok(texts(pdf).join('\n').includes('wiki and ok'))
})

test('compose links every line a wrapped link covers', (t) => {
  const url = 'https://wrap.example/' + 'a'.repeat(150)
  const links = linksOf(pdfium.compose(`Long: [${'word '.repeat(40)}](${url}) ${url}`))
  t.ok(links.length >= 4, `${links.length} link areas`)
  t.ok(links.every((link) => link.uri === url))
  const tops = new Set(links.map((link) => Math.round(link.y)))
  t.is(tops.size, links.length, 'one area per line')
})

test('compose links a URL on the page it lands on', (t) => {
  const pdf = pdfium.compose('Filler.\n\n'.repeat(80) + 'See https://late.example')
  const [link] = linksOf(pdf)
  t.is(link.uri, 'https://late.example')
  t.is(link.page, pdfium.pageCount(pdf) - 1)
})

test('compose and draw errors carry a code', (t) => {
  const code = (fn) => {
    try {
      fn()
    } catch (err) {
      return err.code
    }
    return null
  }
  t.is(
    code(() => pdfium.compose([{ type: 'chart' }])),
    'INVALID_ARGUMENT'
  )
  t.is(
    code(() => pdfium.compose('Tokyo 東京')),
    'UNSUPPORTED_TEXT'
  )
  t.is(
    code(() => pdfium.compose([{ type: 'image', data: Buffer.from('nope') }])),
    'IMAGE'
  )
  const doc = pdfium.create()
  doc.addPage()
  t.is(
    code(() => doc.measureText('x', 7, 10)),
    'FONT'
  )
  t.is(
    code(() => doc.draw(4, [])),
    'PAGE_RANGE'
  )
  t.is(
    code(() => doc.draw(0, [{ type: 'text', text: 'x', font: 9, x: 0, y: 0 }])),
    'FONT'
  )
  doc.close()
})
