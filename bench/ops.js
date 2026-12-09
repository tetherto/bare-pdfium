const fs = require('bare-fs')
const path = require('bare-path')
const hrtime = require('bare-hrtime')
const png = require('bare-png')
const { load } = require('./fixtures')

function flag(name, fallback) {
  const index = Bare.argv.indexOf(`--${name}`)
  return index === -1 ? fallback : Bare.argv[index + 1]
}

const root = path.resolve(flag('lib', path.join(__dirname, '..')))
const pdfium = require(root)
const rounds = parseInt(flag('rounds', '7'), 10)
const filter = new RegExp(flag('filter', '.'))
const out = flag('out', null)
const F = load(path.resolve(flag('fixtures', path.join(__dirname, 'fixtures'))), pdfium, png)

const ops = []

function add(name, run, hooks = {}) {
  ops.push({ name, run, ...hooks })
}

function opened(bytes, opts) {
  return { setup: () => pdfium.open(bytes, opts), teardown: (doc) => doc.close() }
}

function eachPage(doc, fn) {
  const count = doc.pageCount()
  for (let page = 0; page < count; page++) fn(page)
}

async function eachPageAsync(doc, fn) {
  const count = doc.pageCount()
  for (let page = 0; page < count; page++) await fn(page)
}

function drain(pages) {
  let length = 0
  for (const { text } of pages) length += text.length
  return length
}

async function drainAsync(pages) {
  let length = 0
  for await (const { text } of pages) length += text.length
  return length
}

function repeat(times, fn) {
  for (let i = 0; i < times; i++) fn(i)
}

const many = { setup: () => [], teardown: (docs) => docs.forEach((doc) => doc.close()) }

add('open', (docs) => repeat(100, () => docs.push(pdfium.open(F.report))), many)
add(
  'open (password)',
  (docs) => repeat(100, () => docs.push(pdfium.open(F.encrypted, { password: 'secret' }))),
  many
)
add('openFile', (docs) => repeat(100, () => docs.push(pdfium.openFile(F.paths.report))), many)
add('close', (docs) => docs.forEach((doc) => doc.close()), {
  setup: () => Array.from({ length: 100 }, () => pdfium.open(F.report))
})
add('create', (docs) => repeat(2000, () => docs.push(pdfium.create())), many)

add('pageCount', (doc) => repeat(200000, () => doc.pageCount()), opened(F.text))
add(
  'pageSize',
  (doc) => repeat(100, () => eachPage(doc, (page) => doc.pageSize(page))),
  opened(F.text)
)
add('pageFlags', (doc) => eachPage(doc, (page) => doc.pageFlags(page)), opened(F.report))
add(
  'pageFlags (images)',
  (doc) => repeat(20, () => eachPage(doc, (page) => doc.pageFlags(page))),
  opened(F.scan)
)
add(
  'pageLabel',
  (doc) => repeat(20, () => eachPage(doc, (page) => doc.pageLabel(page))),
  opened(F.nav)
)
add('pageRotation', (doc) => eachPage(doc, (page) => doc.pageRotation(page)), opened(F.report))
add('pageBox', (doc) => eachPage(doc, (page) => doc.pageBox(page)), opened(F.report))
add('links', (doc) => eachPage(doc, (page) => doc.links(page)), opened(F.nav))
add('metadata', (doc) => repeat(5000, () => doc.metadata()), opened(F.nav))
add('outline', (doc) => repeat(50, () => doc.outline()), opened(F.nav))

add('extractText', (doc) => eachPage(doc, (page) => doc.extractText(page)), opened(F.report))
add(
  'extractText (clip)',
  (doc) => eachPage(doc, (page) => doc.extractText(page, { clip: true })),
  opened(F.report)
)
add('textPages', (doc) => drain(doc.textPages()), opened(F.text))
add('findText', (doc) => eachPage(doc, (page) => doc.findText(page, 'revenue')), opened(F.report))
add('textSpans', (doc) => eachPage(doc, (page) => doc.textSpans(page)), opened(F.report))
add('charBoxes', (doc) => eachPage(doc, (page) => doc.charBoxes(page)), opened(F.report))

add('render', (doc) => repeat(12, (page) => doc.render(page)), opened(F.report))
add(
  'render (scale 2)',
  (doc) => repeat(4, (page) => doc.render(page, { scale: 2 })),
  opened(F.report)
)
add(
  'render (clip)',
  (doc) =>
    repeat(12, (page) =>
      doc.render(page, { scale: 2, clip: { x: 100, y: 300, width: 250, height: 250 } })
    ),
  opened(F.report)
)
add('render (images)', (doc) => repeat(6, (page) => doc.render(page)), opened(F.scan))
add(
  'imageBounds',
  (doc) => repeat(20, () => eachPage(doc, (page) => doc.imageBounds(page))),
  opened(F.scan)
)
add('extractImages', (doc) => repeat(4, (page) => doc.extractImages(page)), opened(F.scan))

add(
  'extractTextAsync',
  (doc) => eachPageAsync(doc, (page) => doc.extractTextAsync(page)),
  opened(F.report)
)
add('textPagesAsync', (doc) => drainAsync(doc.textPagesAsync()), opened(F.text))
add(
  'charBoxesAsync',
  (doc) => eachPageAsync(doc, (page) => doc.charBoxesAsync(page)),
  opened(F.report)
)
add(
  'renderAsync',
  async (doc) => {
    for (let page = 0; page < 12; page++) await doc.renderAsync(page)
  },
  opened(F.report)
)

add('pageCount (one-shot)', () => repeat(100, () => pdfium.pageCount(F.report)))
add('render (one-shot)', () => repeat(12, (page) => pdfium.render(F.report, page)))
add('textPages (one-shot)', () => drain(pdfium.textPages(F.text)))

const created = { setup: () => pdfium.create(), teardown: (doc) => doc.close() }

const BUILT_IN = [
  'Helvetica',
  'Helvetica-Bold',
  'Helvetica-Oblique',
  'Helvetica-BoldOblique',
  'Times-Roman',
  'Times-Bold',
  'Times-Italic',
  'Times-BoldItalic',
  'Courier',
  'Courier-Bold',
  'Courier-Oblique',
  'Courier-BoldOblique'
]

add('addPage', (doc) => repeat(2000, () => doc.addPage()), created)
add(
  'loadFont (built-in)',
  (docs) =>
    repeat(20, () => {
      const doc = pdfium.create()
      docs.push(doc)
      for (const name of BUILT_IN) doc.loadFont(name)
    }),
  many
)
if (F.truetype) {
  add('loadFont (TrueType)', (doc) => repeat(5, () => doc.loadFont(F.truetype)), created)
}

const fonts = {
  setup: () => {
    const doc = pdfium.create()
    return { doc, font: doc.loadFont('Helvetica'), bold: doc.loadFont('Helvetica-Bold') }
  },
  teardown: ({ doc }) => doc.close()
}

add(
  'measureText',
  ({ doc, font }) =>
    repeat(20000, (i) => doc.measureText(`Quarterly revenue by region ${i}`, font, 11)),
  fonts
)
add('fontMetrics', ({ doc, font }) => repeat(100000, () => doc.fontMetrics(font, 11)), fonts)

function drawItems(font, bold, page) {
  const items = []
  for (let i = 0; i < 150; i++) {
    items.push({
      type: 'text',
      text: `Row ${page}-${i} quarterly revenue by region`,
      font: i % 10 ? font : bold,
      size: 9,
      x: 40 + (i % 3) * 180,
      y: 800 - Math.floor(i / 3) * 15,
      color: [20, 20, 20]
    })
  }
  for (let i = 0; i < 50; i++) {
    items.push({
      type: 'rect',
      x: 40,
      y: 800 - i * 15,
      width: 520,
      height: 14,
      stroke: [200, 200, 200],
      lineWidth: 0.5
    })
    items.push({
      type: 'line',
      x1: 40,
      y1: 799 - i * 15,
      x2: 560,
      y2: 799 - i * 15,
      color: [150, 150, 150],
      lineWidth: 0.5
    })
  }
  for (let i = 0; i < 10; i++) {
    items.push({
      type: 'link',
      uri: `https://example.com/rows/${page}/${i}`,
      x: 40,
      y: 800 - i * 15,
      width: 100,
      height: 14
    })
  }
  return items
}

const drawing = {
  setup: () => {
    const context = fonts.setup()
    repeat(20, () => context.doc.addPage())
    return context
  },
  teardown: fonts.teardown
}

add(
  'draw',
  ({ doc, font, bold }) => repeat(20, (page) => doc.draw(page, drawItems(font, bold, page))),
  drawing
)
add(
  'drawAsync',
  async ({ doc, font, bold }) => {
    for (let page = 0; page < 20; page++) await doc.drawAsync(page, drawItems(font, bold, page))
  },
  drawing
)
add(
  'draw (images)',
  ({ doc }) => {
    const pictures = F.pictures.map((picture) => Buffer.from(picture))
    repeat(20, (page) =>
      doc.draw(
        page,
        pictures.map((image, i) => ({
          type: 'image',
          image,
          x: 40,
          y: 100 + i * 220,
          width: 280,
          height: 210
        }))
      )
    )
  },
  drawing
)

const drawn = {
  setup: () => {
    const context = drawing.setup()
    repeat(20, (page) => context.doc.draw(page, drawItems(context.font, context.bold, page)))
    return context.doc
  },
  teardown: (doc) => doc.close()
}

add('save', (doc) => repeat(5, () => doc.save()), opened(F.report))
add('save (new document)', (doc) => doc.save(), drawn)
add('save (encrypt)', (doc) => doc.save({ encrypt: { password: 'secret' } }), opened(F.report))
add(
  'saveAsync',
  async (doc) => {
    for (let i = 0; i < 5; i++) await doc.saveAsync()
  },
  opened(F.report)
)

const pair = {
  setup: () => ({ source: pdfium.open(F.report), target: pdfium.create() }),
  teardown: ({ source, target }) => {
    source.close()
    target.close()
  }
}

add('importPages', ({ source, target }) => target.importPages(source), pair)
add('importPagesAsync', ({ source, target }) => target.importPagesAsync(source), pair)
add('rotate', (doc) => repeat(20, () => doc.rotate(90)), opened(F.text))
add(
  'rotateAsync',
  async (doc) => {
    for (let i = 0; i < 20; i++) await doc.rotateAsync(90)
  },
  opened(F.text)
)
add('watermark', (doc) => doc.watermark('CONFIDENTIAL'), opened(F.report))
add('watermarkAsync', (doc) => doc.watermarkAsync('CONFIDENTIAL'), opened(F.report))

const HALF = Array.from({ length: 60 }, (_, i) => i * 2)
const BLOCK = Array.from({ length: 30 }, (_, i) => 60 + i)

add('deletePages', (docs) => docs.forEach((doc) => doc.deletePages(HALF)), {
  setup: () => Array.from({ length: 20 }, () => pdfium.open(F.text)),
  teardown: many.teardown
})
add('deletePagesAsync', (docs) => Promise.all(docs.map((doc) => doc.deletePagesAsync(HALF))), {
  setup: () => Array.from({ length: 20 }, () => pdfium.open(F.text)),
  teardown: many.teardown
})
add('movePages', (doc) => repeat(200, () => doc.movePages(BLOCK, 0)), opened(F.text))
add(
  'movePagesAsync',
  async (doc) => {
    for (let i = 0; i < 200; i++) await doc.movePagesAsync(BLOCK, 0)
  },
  opened(F.text)
)
add('flatten', (doc) => doc.flatten(), opened(F.form))
add('flattenAsync', (doc) => doc.flattenAsync(), opened(F.form))
add('fields', (doc) => repeat(5, () => doc.fields()), opened(F.form))
add(
  'fieldsAsync',
  async (doc) => {
    for (let i = 0; i < 5; i++) await doc.fieldsAsync()
  },
  opened(F.form)
)
add('fillFields', (doc) => doc.fillFields(F.values), opened(F.form))
add('fillFieldsAsync', (doc) => doc.fillFieldsAsync(F.values), opened(F.form))

const FIRST = Array.from({ length: 10 }, (_, i) => i)

add('merge', () => pdfium.merge([F.report, F.text, F.nav]))
add('mergeAsync', () => pdfium.mergeAsync([F.report, F.text, F.nav]))
add('extractPages', () => repeat(5, () => pdfium.extractPages(F.report, FIRST)))
add('extractPagesAsync', async () => {
  for (let i = 0; i < 5; i++) await pdfium.extractPagesAsync(F.report, FIRST)
})
add('rotate (one-shot)', () => repeat(3, () => pdfium.rotate(F.text, 90)))
add('rotateAsync (one-shot)', async () => {
  for (let i = 0; i < 3; i++) await pdfium.rotateAsync(F.text, 90)
})
add('watermark (one-shot)', () => pdfium.watermark(F.report, 'DRAFT'))
add('watermarkAsync (one-shot)', () => pdfium.watermarkAsync(F.report, 'DRAFT'))
add('fields (one-shot)', () => repeat(5, () => pdfium.fields(F.form)))
add('fieldsAsync (one-shot)', async () => {
  for (let i = 0; i < 5; i++) await pdfium.fieldsAsync(F.form)
})
add('fillFields (one-shot)', () => pdfium.fillFields(F.form, F.values))
add('fillFieldsAsync (one-shot)', () => pdfium.fillFieldsAsync(F.form, F.values))
add('decrypt', () => repeat(3, () => pdfium.decrypt(F.encrypted, 'secret')))
add('decryptAsync', async () => {
  for (let i = 0; i < 3; i++) await pdfium.decryptAsync(F.encrypted, 'secret')
})
add('encrypt', () => repeat(3, () => pdfium.encrypt(F.report, 'secret')))
add('encryptAsync', async () => {
  for (let i = 0; i < 3; i++) await pdfium.encryptAsync(F.report, 'secret')
})
add('compose (markdown)', () => pdfium.compose(F.markdown, { pageNumbers: true }))
add('compose (blocks)', () => pdfium.compose(F.blocks, { pageNumbers: true }))
add('composeAsync', () => pdfium.composeAsync(F.markdown, { pageNumbers: true }))

async function measure(op) {
  const times = []
  for (let round = -1; round < rounds; round++) {
    const context = op.setup ? await op.setup() : undefined
    const start = hrtime.bigint()
    await op.run(context)
    const elapsed = Number(hrtime.bigint() - start) / 1e6
    if (op.teardown) await op.teardown(context)
    if (round >= 0) times.push(elapsed)
  }
  times.sort((a, b) => a - b)
  return { median: times[times.length >> 1], min: times[0] }
}

async function main() {
  const results = {}
  for (const op of ops) {
    if (!filter.test(op.name)) continue
    try {
      results[op.name] = await measure(op)
    } catch (err) {
      results[op.name] = { error: String(err && err.message) }
      console.log(`${op.name.padEnd(28)} failed: ${results[op.name].error}`)
      continue
    }
    const { median, min } = results[op.name]
    console.log(
      `${op.name.padEnd(28)} ${median.toFixed(2).padStart(10)} ms   min ${min.toFixed(2).padStart(10)} ms`
    )
  }
  if (out) fs.writeFileSync(out, JSON.stringify(results, null, 2))
}

main()
