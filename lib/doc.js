const binding = require('../binding')
const { invalid, outOfRange, failure } = require('./errors')
const { serialize, queue } = require('./queue')
const { STANDARD_FONTS, prepareText, draws, leftOut } = require('./text')
const { drawItem, packColor } = require('./draw')
const { groupFields, prepareFill, checkFill, needsTrial, restoreValues } = require('./fields')
const { describe, options, finite, integer, pageIndex } = require('./args')
const { coverage, fontProgram, subsettable } = require('./ttf')
const crypto = require('bare-crypto')
const png = require('bare-png')
const encryptPdf = require('./encrypt')
const Emoji = require('./emoji')
const compose = require('./compose')

function fontKey(source) {
  if (typeof source === 'string') return source
  return crypto.createHash('sha256').update(source).digest('hex')
}

function encrypted(data, encrypt) {
  if (encrypt === undefined || encrypt === null) return data
  if (typeof encrypt !== 'object' || Array.isArray(encrypt)) {
    throw invalid('encrypt must be an object with a password')
  }
  return encryptPdf(data, encrypt)
}

function textOptions(opts) {
  const { clip = false, hyphens = 'join' } = options(opts)
  if (hyphens !== 'join' && hyphens !== 'keep' && hyphens !== 'raw') {
    throw invalid(`hyphens must be 'join', 'keep' or 'raw', got ${describe(hyphens)}`)
  }
  return { clip: clip === true, hyphens }
}

function applyHyphens(text, hyphens) {
  if (hyphens === 'join') return text.replaceAll('￾', '')
  if (hyphens === 'keep') return text.replaceAll('￾', '-')
  return text
}

function pageList(count, pages) {
  if (pages === undefined) return Int32Array.from({ length: count }, (_, i) => i)
  if (!Array.isArray(pages)) throw invalid('pages must be an array of page indexes')
  if (pages.length === 0) throw invalid('pages must list at least one page')
  for (let i = 0; i < pages.length; i++) {
    if (!(i in pages)) throw invalid(`pages has a hole at position ${i}`)
    pageIndex(pages[i], count)
  }
  return Int32Array.from(pages)
}

function quarterTurns(degrees) {
  if (!Number.isInteger(degrees) || degrees % 90 !== 0) {
    throw invalid(`degrees must be a multiple of 90, got ${describe(degrees)}`)
  }
  return (degrees / 90) % 4
}

function scaleOf(opts) {
  const { scale = 1 } = options(opts)
  return finite(scale, 'scale', { min: 0.001, max: 100 })
}

function clipOf(clip) {
  if (clip === undefined || clip === null) return null
  const box = options(clip, 'clip')
  const width = finite(box.width, 'clip width', { min: 0 })
  const height = finite(box.height, 'clip height', { min: 0 })
  if (width === 0 || height === 0) throw invalid('clip width and height must be greater than 0')
  return { x: finite(box.x, 'clip x'), y: finite(box.y, 'clip y'), width, height }
}

const PREVIEW_SIDE = 512
const PREVIEW_MAX_SIDE = 20000

function previewOptions(opts) {
  const { format = 'png', width, height } = options(opts)
  if (format !== 'png' && format !== 'rgba') {
    throw invalid(`format must be 'png' or 'rgba', got ${describe(format)}`)
  }
  const fallback = width === undefined && height === undefined ? PREVIEW_SIDE : Infinity
  const side = (value, where) =>
    Math.floor(finite(value, where, { min: 1, max: PREVIEW_MAX_SIDE, fallback }))
  return { format, width: side(width, 'width'), height: side(height, 'height') }
}

function previewOf({ width, height, data }, format) {
  if (format === 'rgba') return { width, height, format, data }
  return { width, height, format, data: png.encode({ width, height, data }) }
}

function signalOf(signal) {
  if (signal === undefined || signal === null) return null
  if (
    typeof signal !== 'object' ||
    typeof signal.aborted !== 'boolean' ||
    typeof signal.addEventListener !== 'function'
  ) {
    throw invalid(`signal must be an AbortSignal, got ${describe(signal)}`)
  }
  return signal
}

function aborted(signal) {
  const err = failure('ABORTED', 'render was aborted')
  if (signal && signal.reason !== undefined) err.cause = signal.reason
  return err
}

function fontInfo(font) {
  const widths = { blocks: [], astral: new Map() }
  if (typeof font === 'string') return { standard: true, covers: null, widths }
  return { standard: false, covers: coverage(font), widths }
}

const numbers = new Float64Array(4)

const HAS_IMAGE = 1
const HAS_TEXT = 2
const DRAW_FIELDS = binding.DRAW_FIELDS
const GLYPH_BLOCK = 256

function boxes(values) {
  const list = new Array(values.length / 4)
  for (let i = 0; i < list.length; i++) {
    const at = i * 4
    list[i] = { x: values[at], y: values[at + 1], width: values[at + 2], height: values[at + 3] }
  }
  return list
}

function glyphWidth(handle, font, widths, code) {
  if (code > 0xffff) {
    let width = widths.astral.get(code)
    if (width === undefined) {
      width = binding.glyphWidth(handle, font, code)
      widths.astral.set(code, width)
    }
    return width
  }
  let block = widths.blocks[code >> 8]
  if (block === undefined) {
    block = widths.blocks[code >> 8] = new Float32Array(GLYPH_BLOCK).fill(NaN)
  }
  let width = block[code & 255]
  if (width !== width) width = block[code & 255] = binding.glyphWidth(handle, font, code)
  return width
}

function textWidth(handle, font, widths, text) {
  let total = 0
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i)
    if (code === 0) break
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00)
        i++
      }
    }
    total += glyphWidth(handle, font, widths, code)
  }
  return total
}

function packDrawItems(items) {
  const fields = new Float64Array(items.length * DRAW_FIELDS)
  const strings = new Array(items.length)
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const at = i * DRAW_FIELDS
    fields[at] = item.kind
    fields[at + 1] = item.x ?? 0
    fields[at + 2] = item.y ?? 0
    fields[at + 3] = item.x2 ?? 0
    fields[at + 4] = item.y2 ?? 0
    fields[at + 5] = item.width ?? 0
    fields[at + 6] = item.height ?? 0
    fields[at + 7] = item.size ?? 0
    fields[at + 8] = item.lineWidth ?? 0
    fields[at + 9] = item.fill ?? 0
    fields[at + 10] = item.stroke ?? 0
    fields[at + 11] = item.font ?? 0
    fields[at + 12] = item.image ?? 0
    strings[i] = item.text ?? item.uri
  }
  return [fields, strings]
}

class Doc {
  constructor(handle) {
    this._handle = handle
    this._fonts = []
    this._fontKeys = new Map()
    this._images = null
    this._emoji = null
    this._pages = -1
    this._resizing = 0
  }

  _count(handle) {
    if (this._resizing > 0) return binding.pageCount(handle)
    if (this._pages === -1) this._pages = binding.pageCount(handle)
    return this._pages
  }

  _resized(job) {
    this._resizing++
    const settle = () => {
      this._resizing--
      this._pages = -1
    }
    return job().then(
      (value) => {
        settle()
        return value
      },
      (err) => {
        settle()
        throw err
      }
    )
  }

  pageCount() {
    return this._count(this._open())
  }

  // page dimensions in PDF points (1/72"), without rendering
  pageSize(page) {
    const handle = this._open()
    binding.pageSize(handle, pageIndex(page, this._count(handle)), numbers)
    return { width: numbers[0], height: numbers[1] }
  }

  // { hasImage, hasText } — hasImage ignores decorative images that cover less than
  // a fraction of the page between them; hasText is false for a scanned page with no text layer
  pageFlags(page) {
    const handle = this._open()
    const flags = binding.pageFlags(handle, pageIndex(page, this._count(handle)))
    return { hasImage: (flags & HAS_IMAGE) !== 0, hasText: (flags & HAS_TEXT) !== 0 }
  }

  _renderArgs(page, opts) {
    const handle = this._open()
    const scale = scaleOf(opts)
    const clip = clipOf(options(opts).clip)
    return [handle, pageIndex(page, this._count(handle)), scale, clip]
  }

  // Rasterize one page to an RGBA Buffer. `scale` maps points to pixels: 1 is
  // 72 DPI, 2 is 150 DPI.
  render(page, opts) {
    const { width, height, data } = binding.render(...this._renderArgs(page, opts))
    return { width, height, data: Buffer.from(data) }
  }

  // Where each of the page's embedded raster images sits, without decoding any
  imageBounds(page) {
    const handle = this._open()
    return boxes(binding.imageBounds(handle, pageIndex(page, this._count(handle))))
  }

  // The page's embedded raster images, each rendered to an RGBA Buffer — the
  // pictures themselves, not the whole page.
  extractImages(page) {
    const handle = this._open()
    return binding.extractImages(handle, pageIndex(page, this._count(handle))).map((image) => ({
      width: image.width,
      height: image.height,
      data: Buffer.from(image.data),
      bounds: image.bounds
    }))
  }

  renderAsync(page, opts) {
    return this._rasterAsync(opts, () => this._renderArgs(page, opts))
  }

  _previewArgs(page, box) {
    const handle = this._open()
    const index = pageIndex(page, this._count(handle))
    binding.pageSize(handle, index, numbers)
    const scale = Math.min(box.width / numbers[0], box.height / numbers[1])
    return [handle, index, Number.isFinite(scale) && scale > 0 ? scale : 1, null]
  }

  preview(page, opts) {
    const box = previewOptions(opts)
    const { width, height, data } = binding.render(...this._previewArgs(page, box))
    return previewOf({ width, height, data: Buffer.from(data) }, box.format)
  }

  previewAsync(page, opts) {
    let box
    try {
      box = previewOptions(opts)
    } catch (err) {
      return Promise.reject(err)
    }
    return this._rasterAsync(opts, () => this._previewArgs(page, box)).then((image) =>
      previewOf(image, box.format)
    )
  }

  _rasterAsync(opts, args) {
    let signal
    try {
      signal = signalOf(options(opts).signal)
    } catch (err) {
      return Promise.reject(err)
    }
    if (signal && signal.aborted) return Promise.reject(aborted(signal))

    const cell = signal ? new Uint8Array(1) : null
    const onAbort = () => {
      cell[0] = 1
    }
    if (signal) signal.addEventListener('abort', onAbort)
    const settle = () => {
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort)
      }
    }

    return queue(() => {
      if (signal && signal.aborted) throw aborted(signal)
      return [...args(), cell]
    }, binding.renderAsync).then(
      ({ width, height, data }) => {
        settle()
        return { width, height, data: Buffer.from(data) }
      },
      (err) => {
        settle()
        if (err && err.code === 'ABORTED' && signal && signal.reason !== undefined) {
          err.cause = signal.reason
        }
        throw err
      }
    )
  }

  _textArgs(page, opts) {
    const handle = this._open()
    const text = textOptions(opts)
    return { args: [handle, pageIndex(page, this._count(handle)), text.clip], text }
  }

  extractText(page, opts) {
    const { args, text } = this._textArgs(page, opts)
    return applyHyphens(binding.extractText(...args), text.hyphens)
  }

  extractTextAsync(page, opts) {
    let hyphens
    return queue(() => {
      const prepared = this._textArgs(page, opts)
      hyphens = prepared.text.hyphens
      return prepared.args
    }, binding.extractTextAsync).then((text) => applyHyphens(text, hyphens))
  }

  *textPages(opts) {
    textOptions(opts)
    const count = this.pageCount()
    for (let page = 0; page < count; page++) {
      yield { page, text: this.extractText(page, opts) }
    }
  }

  async *textPagesAsync(opts) {
    textOptions(opts)
    const count = this.pageCount()
    for (let page = 0; page < count; page++) {
      yield { page, text: await this.extractTextAsync(page, opts) }
    }
  }

  _open() {
    if (!this._handle) throw failure('CLOSED', 'document is closed')
    return this._handle
  }

  _textFor(font, text, fallbacks = false) {
    const info = this._fonts[font]
    if (!info) throw failure('FONT', `font ${describe(font)} is not loaded in this document`)
    const prepare = (plain) => prepareText(plain, info.standard, info.covers, fallbacks)
    if (this._emoji === null) return prepare(text)
    // an emoji the emoji fonts draw is kept as it is, to be drawn by them
    return this._parts(info, text.normalize('NFC'))
      .map((part) => (part.emoji ? part.text : prepare(part.text)))
      .join('')
  }

  _drawsEmoji(sequence) {
    return this._emoji !== null && this._emoji.draws(sequence)
  }

  _parts(info, text) {
    return this._emoji.parts(text, (code) => draws(info, code) && !leftOut(code))
  }

  _importArgs(source, opts) {
    const handle = this._open()
    if (!(source instanceof Doc)) throw invalid('importPages takes a source document')
    const from = source._open()
    const { pages, at = -1 } = options(opts)
    const count = this.pageCount()
    if (!Number.isInteger(at) || at < -1 || at > count) {
      throw outOfRange(`at must be a page index from 0 to ${count}, got ${describe(at)}`)
    }
    return [handle, from, pageList(source.pageCount(), pages), at]
  }

  importPages(source, opts) {
    const args = this._importArgs(source, opts)
    this._pages = -1
    binding.importPages(...args)
  }

  importPagesAsync(source, opts) {
    return this._resized(() =>
      queue(() => this._importArgs(source, opts), binding.importPagesAsync)
    )
  }

  _rotateArgs(degrees, opts) {
    const handle = this._open()
    const turns = quarterTurns(degrees)
    return [handle, pageList(this.pageCount(), options(opts).pages), turns]
  }

  rotate(degrees, opts) {
    binding.rotate(...this._rotateArgs(degrees, opts))
  }

  rotateAsync(degrees, opts) {
    return queue(() => this._rotateArgs(degrees, opts), binding.rotateAsync)
  }

  _watermarkArgs(text, opts) {
    const handle = this._open()
    const {
      pages,
      size = 0,
      angle = 45,
      color = [128, 128, 128],
      opacity = 0.3,
      position = 'over',
      font = null
    } = options(opts)
    if (typeof text !== 'string' || text.length === 0) {
      throw invalid('watermark text must be a non-empty string')
    }
    if (position !== 'over' && position !== 'under') {
      throw invalid(`position must be 'over' or 'under', got ${describe(position)}`)
    }
    const fontData = font === null || font === undefined ? null : fontProgram(font, 'font')
    if (fontData === null && font !== null && font !== undefined) {
      throw invalid('font must be TrueType bytes or { data, face }')
    }
    const covers = fontData ? coverage(fontData) : null
    const drawable = prepareText(text, fontData === null, covers).trim()
    if (!drawable) throw invalid('watermark text has nothing that can be drawn')
    if (fontData !== null && !subsettable(fontData)) binding.keepFontsWhole(handle)
    return [
      handle,
      pageList(this.pageCount(), pages),
      drawable,
      fontData,
      finite(size, 'size', { min: 0, max: 10000 }),
      finite(angle, 'angle', { min: -36000, max: 36000 }),
      packColor(color, opacity),
      position === 'under'
    ]
  }

  watermark(text, opts) {
    binding.watermark(...this._watermarkArgs(text, opts))
  }

  watermarkAsync(text, opts) {
    return queue(() => this._watermarkArgs(text, opts), binding.watermarkAsync)
  }

  fields() {
    return groupFields(binding.formWidgets(this._open()))
  }

  fieldsAsync() {
    return queue(() => [this._open()], binding.formWidgetsAsync).then(groupFields)
  }

  fillFields(values) {
    const handle = this._open()
    const before = this.fields()
    const { names, filled } = prepareFill(before, values)
    if (needsTrial(before, names)) {
      const trial = binding.open(new Uint8Array(binding.save(handle, true)), '')
      try {
        binding.fillForm(trial, names, filled)
        checkFill(groupFields(binding.formWidgets(trial)), names, filled, values)
      } finally {
        binding.close(trial)
      }
    }
    binding.fillForm(handle, names, filled)
    try {
      return checkFill(this.fields(), names, filled, values)
    } catch (err) {
      const restore = restoreValues(before, names)
      if (restore.names.length) binding.fillForm(handle, restore.names, restore.values)
      throw err
    }
  }

  fillFieldsAsync(values) {
    return serialize(async () => {
      const handle = this._open()
      const before = groupFields(await binding.formWidgetsAsync(handle))
      const { names, filled } = prepareFill(before, values)
      if (needsTrial(before, names)) {
        const trial = binding.open(new Uint8Array(await binding.saveAsync(handle, true)), '')
        try {
          await binding.fillFormAsync(trial, names, filled)
          checkFill(groupFields(await binding.formWidgetsAsync(trial)), names, filled, values)
        } finally {
          binding.close(trial)
        }
      }
      await binding.fillFormAsync(handle, names, filled)
      const after = groupFields(await binding.formWidgetsAsync(handle))
      try {
        return checkFill(after, names, filled, values)
      } catch (err) {
        const restore = restoreValues(before, names)
        if (restore.names.length) await binding.fillFormAsync(handle, restore.names, restore.values)
        throw err
      }
    })
  }

  _deleteArgs(pages) {
    const handle = this._open()
    if (pages === undefined) throw invalid('deletePages takes an array of page indexes')
    return [handle, pageList(this.pageCount(), pages)]
  }

  deletePages(pages) {
    const args = this._deleteArgs(pages)
    this._pages = -1
    binding.deletePages(...args)
  }

  deletePagesAsync(pages) {
    return this._resized(() => queue(() => this._deleteArgs(pages), binding.deletePagesAsync))
  }

  _moveArgs(pages, to) {
    const handle = this._open()
    if (pages === undefined) throw invalid('movePages takes an array of page indexes')
    const count = this.pageCount()
    const list = pageList(count, pages)
    if (new Set(list).size !== list.length) throw invalid('movePages lists a page more than once')
    const last = count - list.length
    if (!Number.isInteger(to) || to < 0 || to > last) {
      throw outOfRange(`to must be a page index from 0 to ${last}, got ${describe(to)}`)
    }
    return [handle, list, to]
  }

  movePages(pages, to) {
    binding.movePages(...this._moveArgs(pages, to))
  }

  movePagesAsync(pages, to) {
    return queue(() => this._moveArgs(pages, to), binding.movePagesAsync)
  }

  _flattenArgs(opts) {
    const handle = this._open()
    return [handle, pageList(this.pageCount(), options(opts).pages)]
  }

  flatten(opts) {
    binding.flatten(...this._flattenArgs(opts))
  }

  flattenAsync(opts) {
    return queue(() => this._flattenArgs(opts), binding.flattenAsync)
  }

  metadata() {
    const values = binding.metadata(this._open())
    return {
      title: values[0],
      author: values[1],
      subject: values[2],
      keywords: values[3],
      creator: values[4],
      producer: values[5],
      creationDate: values[6],
      modDate: values[7]
    }
  }

  outline() {
    const [items, titles] = binding.outline(this._open())
    const root = []
    const nodes = new Array(items.length / 3)
    let offset = 0
    for (let i = 0; i < nodes.length; i++) {
      const at = i * 3
      const page = items[at]
      const parent = items[at + 1]
      const end = offset + items[at + 2]
      const node = {
        title: titles.substring(offset, end),
        page: page < 0 ? null : page,
        children: []
      }
      offset = end
      nodes[i] = node
      if (parent < 0) root.push(node)
      else nodes[parent].children.push(node)
    }
    return root
  }

  pageLabel(page) {
    const handle = this._open()
    return binding.pageLabel(handle, pageIndex(page, this._count(handle)))
  }

  pageRotation(page) {
    const handle = this._open()
    return binding.pageRotation(handle, pageIndex(page, this._count(handle)))
  }

  // The part of the page that is displayed, in the points every position uses
  pageBox(page) {
    const handle = this._open()
    binding.pageBox(handle, pageIndex(page, this._count(handle)), numbers)
    return { x: numbers[0], y: numbers[1], width: numbers[2], height: numbers[3] }
  }

  links(page) {
    const handle = this._open()
    const found = binding.links(handle, pageIndex(page, this._count(handle)))
    const values = found[0]
    const list = new Array(found.length - 1)
    for (let i = 0; i < list.length; i++) {
      const at = i * 5
      const target = values[at + 4]
      list[i] = {
        x: values[at],
        y: values[at + 1],
        width: values[at + 2],
        height: values[at + 3],
        uri: found[i + 1],
        page: target < 0 ? null : target
      }
    }
    return list
  }

  findText(page, query, opts) {
    const handle = this._open()
    const index = pageIndex(page, this._count(handle))
    if (typeof query !== 'string' || query.length === 0 || query.includes('\0')) {
      throw invalid('findText takes a non-empty string without NUL characters')
    }
    const { matchCase = false, wholeWord = false } = options(opts)
    const flags =
      (matchCase === true ? binding.MATCH_CASE : 0) |
      (wholeWord === true ? binding.MATCH_WHOLE_WORD : 0)
    const [hits, values] = binding.findText(handle, index, query, flags)
    const rects = boxes(values)
    const list = new Array(hits.length / 3)
    let first = 0
    for (let i = 0; i < list.length; i++) {
      const at = i * 3
      const last = first + hits[at + 2]
      list[i] = { index: hits[at], length: hits[at + 1], rects: rects.slice(first, last) }
      first = last
    }
    return list
  }

  textSpans(page) {
    const handle = this._open()
    const [values, lengths, text] = binding.textSpans(handle, pageIndex(page, this._count(handle)))
    const list = new Array(lengths.length)
    let offset = 0
    for (let i = 0; i < list.length; i++) {
      const at = i * 4
      const end = offset + lengths[i]
      list[i] = {
        x: values[at],
        y: values[at + 1],
        width: values[at + 2],
        height: values[at + 3],
        text: text.substring(offset, end)
      }
      offset = end
    }
    return list
  }

  // x, y, width and height of each UTF-16 unit of extractText(page, { hyphens: 'raw' })
  charBoxes(page) {
    const handle = this._open()
    return binding.charBoxes(handle, pageIndex(page, this._count(handle)))
  }

  charBoxesAsync(page) {
    return queue(() => {
      const handle = this._open()
      return [handle, pageIndex(page, this._count(handle))]
    }, binding.charBoxesAsync)
  }

  addPage(opts) {
    const handle = this._open()
    const count = this.pageCount()
    const { width = 595.28, height = 841.89, at = count } = options(opts)
    finite(width, 'width', { min: 1, max: 14400 })
    finite(height, 'height', { min: 1, max: 14400 })
    if (!Number.isInteger(at) || at < 0 || at > count) {
      throw outOfRange(`at must be a page index from 0 to ${count}, got ${describe(at)}`)
    }
    this._pages = -1
    binding.newPage(handle, at, width, height)
    if (this._resizing === 0) this._pages = count + 1
    return at
  }

  loadFont(font) {
    const handle = this._open()
    let source = font
    if (typeof font === 'string') {
      if (!STANDARD_FONTS.has(font)) {
        throw invalid(
          `font must be TrueType bytes or a built-in font name: ${[...STANDARD_FONTS].join(', ')}`
        )
      }
    } else {
      source = fontProgram(font, 'font')
      if (source === null) throw invalid('font must be TrueType bytes or a built-in font name')
    }
    // a second copy of a font would be embedded whole, as PDFium names page fonts by BaseFont
    const key = fontKey(source)
    const known = this._fontKeys.get(key)
    if (known !== undefined) return known
    const index = binding.loadFont(handle, source)
    if (typeof source !== 'string' && !subsettable(source)) binding.keepFontsWhole(handle)
    this._fonts[index] = fontInfo(source)
    this._fontKeys.set(key, index)
    return index
  }

  // Emoji in text drawn from here on come from this font, or from one loaded before it that has them
  loadEmojiFont(font) {
    this._addEmojiFont(font, 'font')
  }

  _addEmojiFont(font, where) {
    this._open()
    const emoji = this._emoji ?? new Emoji()
    emoji.add(font, where)
    this._emoji = emoji
  }

  _font(font) {
    integer(font, 'font')
    if (!this._fonts[font]) throw failure('FONT', `font ${font} is not loaded in this document`)
    return font
  }

  measureText(text, font, size) {
    const handle = this._open()
    if (typeof text !== 'string') throw invalid('text must be a string')
    finite(size, 'size', { min: 0, max: 100000 })
    font = this._font(font)
    // measure what draw puts on the page, after the same substitutions
    return (this._width(handle, font, this._textFor(font, text)) * size) / 1000
  }

  // the width of text already prepared for the font, as compose has it
  _preparedWidth(text, font, size) {
    return (this._width(this._open(), font, text) * size) / 1000
  }

  _measure(handle, font, text) {
    return textWidth(handle, font, this._fonts[font].widths, text)
  }

  _width(handle, font, text) {
    if (this._emoji === null) return this._measure(handle, font, text)
    let width = 0
    for (const part of this._parts(this._fonts[font], text)) {
      width += part.emoji ? part.emoji.advance : this._measure(handle, font, part.text)
    }
    return width
  }

  // a text item with emoji becomes its stretches of text and, between them, a form for each emoji
  _withEmoji(handle, item) {
    if (this._emoji === null || item.kind !== binding.DRAW_TEXT) return [item]
    const parts = this._parts(this._fonts[item.font], item.text)
    if (!parts.some((part) => part.emoji)) return [item]
    const scale = item.size / 1000
    const em = item.size
    const items = []
    let x = item.x
    for (const part of parts) {
      const width = part.emoji ? part.emoji.advance : this._measure(handle, item.font, part.text)
      if (!part.emoji && part.text.trim()) {
        items.push({ ...item, text: part.text, x })
        x += width * scale
        continue
      }
      // PDFium's text extraction skips a text object of spaces alone, so those are a form too
      const form = part.emoji
        ? this._emoji.place(handle, part.text, part.emoji, item.fill)
        : this._emoji.space(handle, part.text, width)
      items.push({
        kind: binding.DRAW_IMAGE,
        image: form.image,
        x: x + form.x * em,
        y: item.y + form.y * em,
        width: form.width * em,
        height: form.height * em
      })
      x += width * scale
    }
    return items
  }

  fontMetrics(font, size) {
    const handle = this._open()
    finite(size, 'size', { min: 0, max: 100000 })
    binding.fontMetrics(handle, this._font(font), numbers)
    return { ascent: (numbers[0] * size) / 1000, descent: (numbers[1] * size) / 1000 }
  }

  _image(value, ready) {
    const handle = this._open()
    const keyed = value !== null && typeof value === 'object'
    this._images ??= new WeakMap()
    if (keyed && this._images.has(value)) return this._images.get(value)
    const decoded = compose.isDecoded(value)
      ? value
      : (ready && ready.get(value)) || compose.decodeImage(value)
    let index = this._images.get(decoded)
    if (index === undefined) {
      index = binding.loadImage(
        handle,
        decoded.data,
        decoded.jpeg === 1,
        decoded.pixelWidth,
        decoded.pixelHeight
      )
      this._images.set(decoded, index)
    }
    if (keyed) this._images.set(value, index)
    return index
  }

  _decodeAhead(items) {
    const pending = []
    for (const item of items) {
      if (item === null || typeof item !== 'object' || item.type !== 'image') continue
      const value = item.image
      if (value === null || typeof value !== 'object') continue
      if (this._images && this._images.has(value)) continue
      pending.push(value)
    }
    if (pending.length < 2) return null
    return compose.decodeImages(pending)
  }

  _drawArgs(page, items) {
    const handle = this._open()
    pageIndex(page, this.pageCount())
    if (!Array.isArray(items)) throw invalid('draw takes an array of items')
    const ready = this._decodeAhead(items)
    const images = (value) => this._image(value, ready)
    const text = (font, value) => this._textFor(font, value)
    const prepared = []
    for (let i = 0; i < items.length; i++) {
      prepared.push(...this._withEmoji(handle, drawItem(items[i], this._fonts, images, text)))
    }
    return [handle, page, ...packDrawItems(prepared)]
  }

  draw(page, items) {
    binding.draw(...this._drawArgs(page, items))
  }

  drawAsync(page, items) {
    return queue(() => this._drawArgs(page, items), binding.drawAsync)
  }

  _saveArgs(opts) {
    const { removeSecurity = false, encrypt = null } = options(opts)
    return { args: [this._open(), removeSecurity === true || encrypt !== null], encrypt }
  }

  save(opts) {
    const { args, encrypt } = this._saveArgs(opts)
    return encrypted(Buffer.from(binding.save(...args)), encrypt)
  }

  saveAsync(opts) {
    let encrypt = null
    return queue(() => {
      const prepared = this._saveArgs(opts)
      encrypt = prepared.encrypt
      return prepared.args
    }, binding.saveAsync).then((data) => encrypted(Buffer.from(data), encrypt))
  }

  close() {
    if (this._handle) {
      binding.close(this._handle)
      this._handle = null
      this._emoji = null
    }
  }
}

module.exports = Doc
