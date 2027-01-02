# bare-pdfium

PDF rasterization, inspection and editing for [Bare](https://github.com/holepunchto/bare),
backed by [PDFium](https://pdfium.googlesource.com/pdfium/). Renders pages to RGBA
pixel buffers with no canvas, no DOM, and no browser — so it runs anywhere Bare
runs (desktop and mobile).

The motivating use is feeding a PDF to a vision model: classify pages, rasterize
the ones that carry a figure, encode them (e.g. via `bare-media`), and hand them
to the model as images. It also merges, splits, rotates, watermarks, encrypts, decrypts
and fills in the form fields of an existing PDF, and saves the result, and it
creates new PDFs from Markdown or content blocks.

## API

```js
const pdfium = require('bare-pdfium')

const bytes = await fs.promises.readFile('doc.pdf') // Buffer / Uint8Array
```

### Handle (parse once)

```js
// from bytes, or pdfium.openFile('doc.pdf') to read from disk on demand
const doc = pdfium.open(bytes, { password: '' })

// => number
doc.pageCount()

// => { width, height } in PDF points (1/72"), no render
doc.pageSize(0)

// => { hasImage, hasText }
doc.pageFlags(0)

// => { width, height, data }, RGBA on a white background
doc.render(0, { scale: 2 })

// => { width, height, format, data }, a PNG no wider than 320 px
doc.preview(0, { width: 320 })

// => [{ width, height, data, bounds: { x, y, width, height } }, ...], the page's embedded images
doc.extractImages(0)

// => string, the page's text layer ('' if none)
doc.extractText(0, { hyphens: 'join', clip: false })

// => iterator of { page, text }, one page at a time
doc.textPages()

// always close it (idempotent)
doc.close()
```

- `open(bytes)` vs `openFile(path)` — `open` copies the whole file into memory and
  holds it for the document's life; `openFile` hands PDFium a read callback so it
  pulls pages from disk on demand, which keeps a large PDF from sitting in memory
  twice. On macOS and iOS, `open` shares a buffer of 256 KB or more with the
  caller copy-on-write instead of copying it, so the document still sees the
  bytes as they were when it was opened. The returned handle is identical either
  way.
- `pageFlags(page)` — `hasImage` is true when the page's images cover more than
  ~5% of it between them, so a figure sliced into tiles counts while a lone
  decoration does not. An image drawn under 8pt across is a rule or a sliver and
  does not count, as `imageBounds` and `extractImages` leave it out too.
  `hasText` is false for a scanned page.
  Both look inside form XObjects, and neither builds the text layer, so checking
  every page of a long document is cheap.
- `render(page, { scale, clip })` — `scale` maps points to pixels: `1` is 72 DPI, `2`
  is 150 DPI. `data` is a row-major RGBA buffer, `width*height*4` bytes. `clip`
  (`{ x, y, width, height }` in points from the bottom-left corner of the page
  as displayed) renders only that region, at the same scale, so a viewer can
  draw a zoomed-in page as tiles instead of one bitmap past the `LIMIT`.
- `preview(page, { width, height, format })` — the page scaled to fit a box of
  pixels, for a thumbnail or a document preview. `width` and `height` are the
  most the preview may measure, the page keeps its proportions, and with neither
  given the box is 512 by 512; with one given the other side is free. `format`
  is `'png'` (the default), where `data` is a PNG file ready to write or send, or
  `'rgba'`, where `data` is the same row-major RGBA buffer `render` returns. The
  result names its `format` next to `width`, `height` and `data`. A text page at
  the default size is about 100 KB as a PNG and 724 KB as RGBA, and encoding the
  PNG takes several times as long as the render itself, so ask for `'rgba'` when
  the pixels go straight to a canvas or texture.
- `imageBounds(page)` — where each of the page's embedded raster images sits, as
  `{ x, y, width, height }` in PDF points from the bottom-left corner, including
  images drawn by form XObjects. Nothing is decoded, so it is cheap enough to
  find a page's figures before rendering just that part with `clip`, once moved
  by the page's crop box (see below). Images
  drawn smaller than 8pt are skipped, as `extractImages` skips them.
- `extractImages(page)` — the page's embedded raster images themselves (rendered
  with their transforms), each RGBA, including images drawn by form XObjects.
  `bounds` is where the image sits on the page, in PDF points from the
  bottom-left corner. Images under 8px are skipped. An image over
  40 megapixels, or more than 160 megapixels of images on one page, throws
  `LIMIT`; render the page with a smaller `scale` instead.
- `extractText(page, opts)` — the page's text layer as a string, empty for a page
  with no text layer (a scan). Independent of `render`, so a consumer can take both
  the pixels and the text from the same page. Lines are separated by `\r\n`. See
  [Text options](#text-options).
- `textPages(opts)` — a generator over `{ page, text }` for every page, yielded one
  at a time. It parses the document once (`open` already holds it) and never
  accumulates: the consumer processes each page and drops it, so a large PDF costs
  one page of text at a time, not the whole document. It takes the same options as
  `extractText`. A one-shot `pdfium.textPages(bytes)` opens and closes the doc
  around the stream.

### Text options

`extractText`, `extractTextAsync`, `textPages` and `textPagesAsync` take:

| option    | default  | effect                                                     |
| --------- | -------- | ---------------------------------------------------------- |
| `hyphens` | `'join'` | how to treat a word hyphenated across a line break         |
| `clip`    | `false`  | `true` drops text drawn outside the visible page (cropbox) |

- `hyphens` — where a word is hyphenated across a line break, PDFium drops the
  line break and replaces the hyphen with U+FFFE: `infer-` / `ence` comes back as
  `infer\uFFFEence`.
  - `'join'` removes the marker: `inference`.
  - `'keep'` turns it back into a hyphen: `infer-ence`, which is right for words
    like `well-known`.
  - `'raw'` returns PDFium's text unchanged.

  Any other value throws a `TypeError`.

- `clip` — PDFium returns text drawn outside the page boundary as well (pdf.js
  drops it). `clip: true` extracts only the text inside the page's crop box, using
  `FPDFText_GetBoundedText`.

```js
doc.extractText(0, { hyphens: 'keep', clip: true })
```

### Navigation and text positions

```js
// => { title, author, subject, keywords, creator, producer, creationDate, modDate }, null for missing entries
doc.metadata()

// => [{ title, page, children: [...] }, ...], the bookmark tree
doc.outline()

// => 'iv', 'A-3', ... or null
doc.pageLabel(0)

// => 0, 90, 180 or 270, the clockwise rotation pageSize and render already apply
doc.pageRotation(0)

// => { x, y, width, height }, the part of the page that is displayed: its crop box
doc.pageBox(0)

// => [{ x, y, width, height, uri, page }, ...], web links have a uri, internal ones a page
doc.links(0)

// => [{ index, length, rects: [{ x, y, width, height }, ...] }, ...]
doc.findText(0, 'revenue', { matchCase: false, wholeWord: false })

// => [{ text, x, y, width, height }, ...], each run of text and where it is
doc.textSpans(0)

// => Float32Array [x, y, width, height, ...], the box of each character of the text
doc.charBoxes(0)
```

All positions are in PDF points in the page's own space, before its crop box and
its rotation. A render starts at the corner of the crop box, so subtract
`pageBox(page)`'s `x` and `y` to place a position on it, then turn it by
`pageRotation(page)` on a rotated page. For an unrotated page that is also how a
position becomes a `clip`:

```js
const box = doc.pageBox(0)
const [figure] = doc.imageBounds(0)
doc.render(0, { scale: 2, clip: { ...figure, x: figure.x - box.x, y: figure.y - box.y } })
```

`findText` gives one rectangle per line a match spans, ready to draw as a
highlight; its `index` and `length` count characters of the text layer as
`extractText(page, { hyphens: 'raw' })` returns it. `textSpans` gives the runs
PDFium lays out, which is what a viewer needs to let people select text.

`charBoxes` gives every character's box in one pass over the page, where
`findText` builds the page's text layer again on every call. It holds four
numbers, `x, y, width, height`, for each UTF-16 unit of
`extractText(page, { hyphens: 'raw' })`, so the unit at index `i` of that string
has its box at `4 * i`, and a word found at `i` with `indexOf` spans the boxes of
`i` to `i + word.length - 1`. The box is the glyph's own bounds
(`FPDFText_GetCharBox`), not the line's height, so it is tight enough to test
for a strike-through. A space or line break PDFium inserted between runs has
no glyph and gets zeros; the U+FFFE that marks a line-end hyphen gets the
hyphen's box. `hyphens: 'keep'` keeps every index too; `'join'` and `clip: true`
drop characters, so look boxes up by the raw text.

### Async

Every call above is synchronous and blocks the event loop while PDFium works. For
large documents, use the async variants, which run on a libuv worker thread:

```js
const image = await doc.renderAsync(0, { scale: 2 })
const text = await doc.extractTextAsync(0, { clip: true })

for await (const { page, text } of doc.textPagesAsync()) {
  console.log(page, text)
}
```

- `renderAsync(page, opts)`, `previewAsync(page, opts)`,
  `extractTextAsync(page, opts)`, `textPagesAsync(opts)` and
  `charBoxesAsync(page)` return the same results as `render`, `preview`,
  `extractText`, `textPages` and `charBoxes`.
- `previewAsync` renders on the worker thread and takes the same `signal` as
  `renderAsync`. A PNG is encoded back on the event loop once the pixels arrive;
  `format: 'rgba'` skips that. `pdfium.previewAsync(bytes, page, opts)` is the
  one-shot form.
- `renderAsync` takes a `signal` from an `AbortController` (for example
  [`bare-abort-controller`](https://github.com/holepunchto/bare-abort-controller)).
  Aborting rejects with `ABORTED`, the signal's `reason` as its `cause`: a render
  still waiting in the queue never starts, and one already running stops at
  PDFium's next pause point and frees the lock for the next job.

```js
const { AbortController } = require('bare-abort-controller')

const controller = new AbortController()
const tile = doc.renderAsync(0, {
  scale: 4,
  clip: { x: 0, y: 400, width: 200, height: 200 },
  signal: controller.signal
})
controller.abort() // the user scrolled past this page
```

- PDFium is not thread-safe, so every PDFium call — sync or async, across all
  open documents — goes through one lock, and async jobs run one at a time. A sync
  call made while an async job is running waits for that job to finish.
- Closing a document with jobs still queued rejects them with
  `document is closed`, as does calling an async method after `close()`.

### Errors

`open` and `openFile` throw when PDFium cannot load the file, with `err.code` set
to PDFium's reason (`FPDF_GetLastError`):

| `err.code` | meaning                                         |
| ---------- | ----------------------------------------------- |
| `PASSWORD` | encrypted, and the password is missing or wrong |
| `FORMAT`   | not a PDF, or corrupted                         |
| `FILE`     | the file could not be opened or read            |
| `SECURITY` | encrypted with an unsupported security handler  |
| `PAGE`     | a page could not be loaded                      |
| `UNKNOWN`  | anything else                                   |

```js
try {
  doc = pdfium.openFile(path)
} catch (err) {
  if (err.code === 'PASSWORD') askForPassword()
  else if (err.code === 'FORMAT') skipCorruptFile()
  else throw err
}
```

Every other error carries an `err.code` too, so callers can branch without
matching messages. Async calls reject with the same codes.

| `err.code`         | meaning                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `INVALID_ARGUMENT` | an option or argument has the wrong type or value (a `TypeError` or `RangeError`)                                         |
| `PAGE_RANGE`       | a page index past the end of the document                                                                                 |
| `PAGE`             | a page, or its text layer, could not be loaded                                                                            |
| `CLOSED`           | the document was closed, including before a queued async call ran                                                         |
| `LIMIT`            | `render` or `preview` past 20000 px per side or 40 MP, or `extractImages` past 40 MP for one image or 160 MP for the page |
| `ABORTED`          | `renderAsync` or `previewAsync` was cancelled through its `signal`                                                        |
| `MEMORY`           | a bitmap could not be allocated                                                                                           |
| `UNSUPPORTED_TEXT` | text the font cannot draw: outside the built-in fonts, or missing from a TrueType                                         |
| `FONT`             | a font failed to load, or a draw item names one the document has not loaded                                               |
| `IMAGE`            | image data is not a PNG or JPEG PDFium can embed                                                                          |
| `IMPORT`           | pages could not be copied between documents                                                                               |
| `FORM`             | the document's form could not be loaded                                                                                   |
| `NO_FORM`          | the document has no form fields                                                                                           |
| `FIELD_NOT_FOUND`  | `fillFields` names a field the form does not have                                                                         |
| `FIELD_READ_ONLY`  | the field is read-only                                                                                                    |
| `FIELD_TYPE`       | the field is a button or signature, which cannot be filled                                                                |
| `FIELD_REJECTED`   | the field did not take the value when read back                                                                           |
| `SAVE`             | PDFium could not write the document                                                                                       |
| `ENCRYPT`          | the saved PDF could not be encrypted                                                                                      |
| `EDIT`             | PDFium refused an edit (a page, text object or shape could not be created)                                                |

### Lifetime

`close()` frees a document straight away. A document that is never closed is
freed when it is garbage collected, without blocking: if PDFium is busy with
another call, the release runs on a worker thread instead. When the process
exits, documents still open are closed after any async calls on them finish;
those calls neither resolve nor reject, as nothing is left to observe them.

### WebAssembly

On Bare 1.36 or later, the addon can be loaded as WebAssembly instead, from its
`wasi-wasm32` prebuild. PDFium then runs in the linear memory of its own
instance, so a memory bug a document finds in it stays there:

```js
const pdfium = require('bare-pdfium', { with: { host: 'wasi-wasm32' } })
```

The API is the same, except that:

- PDFium works on the calling thread, as a WebAssembly addon has no thread
  pool: the async variants still return promises, but block while they run, and
  a `signal` stops only renders that have not started yet.
- `openFile` reads only from the directories a WASI provider preopens, given as
  the `wasi` import attribute (see [`bare-wasi`](https://github.com/holepunchto/bare-wasi)).
- Encrypting (`encrypt`, and the `encrypt` option of `save` and `compose`)
  throws `ENCRYPT`, as `bare-crypto` has no `wasi-wasm32` build.
- Linear memory stops at 1 GiB. If PDFium itself runs out of it, the addon stops
  and every later call throws.

`bare-png`, which `compose` and `preview` use, is loaded as WebAssembly along
with it. Bare loads a package for one host only, so import `bare-png` with the
same `host` if you use it too.

### One-shot helpers

These open and close a document for you:

```js
// open, count, close
pdfium.pageCount(bytes)

// open, render one page, close
pdfium.render(bytes, 0, { scale: 2 })

// open, preview one page, close
pdfium.preview(bytes, 0, { width: 320, format: 'rgba' })

// open, stream every page's text, close when the iterator is done
pdfium.textPages(bytes, { hyphens: 'join' })
```

### Editing

Edits change the open document in memory; `save()` returns the new PDF as a
`Buffer`. The input is never modified.

```js
// an empty document to import pages into
const out = pdfium.create()

// copy pages from another open document, in the order given; `at` defaults to the end
out.importPages(doc, { pages: [2, 0], at: 0 })

// turn pages clockwise by a multiple of 90, added to their current rotation
doc.rotate(90, { pages: [0] })

// remove pages, or move them so the first listed lands at index `to`
doc.deletePages([3, 4])
doc.movePages([5, 6], 0)

// draw annotations and form widgets into the page content and drop them
doc.flatten({ pages: [0] })

// stamp text across the middle of each page
doc.watermark('DRAFT', { angle: 45, opacity: 0.3, position: 'over' })

// => [{ name, type, value, page, readOnly, required, options?, widgets: [{ page, x, y, width, height }] }, ...]
doc.fields()

// set form fields by name, then read them back
doc.fillFields({ name: 'Ada Lovelace', agree: true, color: 'blue', size: 'M' })

// => Buffer; removeSecurity drops the encryption of a document opened with its password
doc.save({ removeSecurity: false })

// => Buffer, locked with AES-256
doc.save({
  encrypt: { password: 'open sesame', ownerPassword: 'admin', permissions: { copy: false } }
})
```

- `pages` — zero-based page indexes. Omitted, an edit applies to every page.
  An index out of range throws a `RangeError` before anything changes, and an
  empty list or one with holes throws `INVALID_ARGUMENT`. A page listed twice,
  or reached twice through the page tree, is rotated or stamped once.
- `watermark(text, opts)`:

  | option     | default           | effect                                                          |
  | ---------- | ----------------- | --------------------------------------------------------------- |
  | `pages`    | every page        | which pages to stamp                                            |
  | `size`     | fit to the page   | font size in points; by default the text fills 80% of the page  |
  | `angle`    | `45`              | degrees counterclockwise, as the page is displayed              |
  | `color`    | `[128, 128, 128]` | `[r, g, b]`, each 0-255                                         |
  | `opacity`  | `0.3`             | 0 to 1                                                          |
  | `position` | `'over'`          | `'over'` the content, or `'under'` it                           |
  | `font`     | Helvetica Bold    | font bytes or `{ data, face }`, needed for text outside Latin-1 |

  `'under'` is hidden by any page that paints an opaque background, such as a
  scan, so the default is `'over'` with some transparency. The page's content
  stream is regenerated to add the stamp. With a `font`, every letter and
  digit must be in its character map, or the call throws `UNSUPPORTED_TEXT`.

- `fields()` — one entry per form field, merged across its widgets. `value` is
  a string for text fields and dropdowns (the label of the chosen option, or
  `null` when nothing is chosen), a boolean for checkboxes (or the chosen
  export value, with `options`, for a checkbox group with several), the chosen
  option for a radio group (`null` when none is), and an array for a
  multi-select list. Radio groups, dropdowns and lists carry their `options`.
  A document with no form returns `[]`.
- `fillFields(values)` — a text field takes a string (or a number), a checkbox
  `true` or `false`, a radio group or dropdown one of its `options` (an editable
  dropdown also takes free text), and a list box one option or an array of them.
  An unknown name, a read-only field or a value outside the options throws
  before anything changes, with a message naming what the field accepts. The
  fields are filled through PDFium's form engine, so their appearance is
  regenerated as a viewer would draw it, and each value is read back afterwards;
  a field that did not take its value throws `FIELD_REJECTED`, and every
  field in the call goes back to its earlier value. PDFium cannot clear a radio
  group or a fixed dropdown, so when a call sets one of these that is empty,
  together with other fields, the fill first runs on a copy of the document,
  and the document is only changed if every field takes its value. Text cannot hold NUL, and
  characters outside the Basic Multilingual Plane such as emoji throw
  `UNSUPPORTED_TEXT`. Returns the filled fields.
- `save()` keeps the document's encryption. To decrypt, open with the password
  and save with `removeSecurity: true`.
- `save({ encrypt })` locks the saved PDF with AES-256 (PDF 2.0 security handler,
  revision 6), replacing any encryption it had. PDFium cannot write encryption,
  so the saved bytes are encrypted afterwards in JavaScript with
  [`bare-crypto`](https://github.com/holepunchto/bare-crypto), which is loaded
  only when this option is used:

  | option          | default     | effect                                                                                                                         |
  | --------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------ |
  | `password`      | required    | the password that opens the file; `''` opens it without one                                                                    |
  | `ownerPassword` | random      | also opens the file, and lifts the permission limits                                                                           |
  | `permissions`   | all allowed | set any of these to `false` to restrict it: `print`, `modify`, `copy`, `annotate`, `fillForms`, `assemble`, `printHighQuality` |

  Without an `ownerPassword` a random one is used, so the limits cannot be
  lifted; an empty `password` therefore needs one. An empty `ownerPassword`,
  or one equal to `password`, throws, since either would hand out owner
  rights. Readers honour permissions voluntarily, so they restrict what a
  viewer offers rather than protect the content. Passwords are prepared with
  SASLprep and cut to 127 bytes of UTF-8 at a character boundary, as the
  standard requires, and `open` applies the same steps, so `ﬁ` opens a file
  locked with `fi`. A password with a NUL character throws. In `saveAsync` the save runs on the worker and the
  encryption on the calling thread.

The one-shot forms open the input, apply one edit and return the saved PDF:

```js
pdfium.merge([a, b, c])
pdfium.extractPages(bytes, [0, 1, 2])
pdfium.rotate(bytes, 90, { pages: [0] })
pdfium.decrypt(bytes, 'password')
pdfium.encrypt(bytes, 'password', { ownerPassword: 'admin', permissions: { print: false } })
pdfium.watermark(bytes, 'CONFIDENTIAL', { opacity: 0.2 })
pdfium.fields(bytes)
pdfium.fillFields(bytes, { name: 'Ada Lovelace' })
```

Every one-shot but `merge`, `decrypt` and `encrypt` takes `password` in its options for an
encrypted input.

`merge`, `extractPages` and `importPages` copy each page with its widgets, but
not the document's form (`/AcroForm`), so the copied fields no longer show up
in `fields()` and cannot be filled. Fill the form before copying pages.
`deletePages` and `movePages` change the document in place, so its form keeps
working; use them rather than rebuilding a document to drop or reorder pages.

Each edit also has an async form that runs on a libuv worker thread, the same way
`renderAsync` does: `importPagesAsync`, `rotateAsync`, `watermarkAsync`,
`deletePagesAsync`, `movePagesAsync`, `flattenAsync`, `fieldsAsync`,
`fillFieldsAsync` and `saveAsync` on a document, and `mergeAsync`,
`extractPagesAsync`, `rotateAsync`, `decryptAsync`, `watermarkAsync`,
`fieldsAsync`, `fillFieldsAsync` and `encryptAsync` as one-shots. They resolve to what the sync
form returns.

```js
const doc = pdfium.open(bytes)
doc.importPagesAsync(other, { pages: [0] })
doc.rotateAsync(90, { pages: [0] })
doc.watermarkAsync('DRAFT')
const out = await doc.saveAsync()
```

Async calls run one at a time in the order they were made, so a chain like the
one above needs no `await` between steps. Each call checks its arguments when
its turn comes, against the document as the calls before it left it. A bad
argument rejects the promise and never throws. A call still queued when its
document, or the source of an import, is closed rejects with
`document is closed`. The one-shots open their input on the calling thread and
do the edit and the save on the worker.

### Creating

`compose(content, opts)` lays out a new PDF and returns it as a `Buffer`.
`content` is Markdown or an array of blocks:

```js
const pdf = pdfium.compose(markdown, { pageSize: 'A4', pageNumbers: true })

const same = pdfium.compose([
  { type: 'heading', level: 1, text: 'Quarterly Report' },
  { type: 'paragraph', text: 'Revenue grew **18%** year over year.' },
  { type: 'list', items: ['Three new sites', { text: 'Irrigation', items: ['North', 'South'] }] },
  { type: 'table', header: ['Region', 'Revenue'], rows: [['North', '$1.2M']] },
  { type: 'image', data: pngBytes, width: 300, caption: 'Revenue by month' },
  { type: 'code', text: 'const total = north + south' },
  { type: 'quote', text: 'Growth came from the regions we invested in.' },
  { type: 'rule' },
  { type: 'pageBreak' }
])
```

- Text wraps to the page, flows onto new pages, and never leaves one line of a
  paragraph alone at the top or bottom of a page. Tables size their columns to
  their content, wrap their cells and repeat the header row on every page they
  cross. Images keep their aspect ratio and shrink to fit.
- Block `text`, list items and table cells take a string, where `**bold**`,
  `*italic*`, `` `code` `` and links are applied, or an array of runs
  `{ text, bold, italic, code, href }`. A paragraph can take `align: 'center'`, and an
  ordered list `start`.
- Links are clickable: `[text](url)`, `<url>`, a bare `https://` URL, or a run's
  `href`. Their text is blue and underlined, and every line it wraps onto opens
  the URL. Only `http`, `https` and `mailto` links are made; any other target,
  such as a relative path, prints its text alone. A bare URL leaves out trailing
  punctuation and a `)` that closes nothing, as GitHub does.
- Markdown covers headings, paragraphs (a line ending in two spaces or `\`
  breaks), bullet and numbered lists with nesting, block quotes, fenced code,
  GitHub tables, rules, `\pagebreak` and images. An image draws only from a
  `data:` URI, as the input is a string with no files beside it; any other
  source prints its alt text.
- Images are PNG or JPEG bytes. JPEGs are embedded as they are. A PNG that is
  8-bit RGB or RGBA, not interlaced and intact is decoded by the addon itself;
  any other PNG is decoded with
  [`bare-png`](https://github.com/holepunchto/bare-png), loaded only when one is
  used. A PNG with no transparency is stored without an alpha mask.
- An image used more than once is stored once: every use draws the same
  embedded copy. `compose` does this for repeated blocks with the same `data`;
  `draw` does it within a document when you pass the same `Buffer` again.

| option          | default       | effect                                                                                            |
| --------------- | ------------- | ------------------------------------------------------------------------------------------------- |
| `pageSize`      | `'A4'`        | `'A4'`, `'A5'`, `'Letter'`, `'Legal'`, or `[width, height]` in points                             |
| `landscape`     | `false`       | turn the page size sideways                                                                       |
| `margin`        | `56.69`       | points on every side (20 mm)                                                                      |
| `font`          | `'Helvetica'` | `'Helvetica'`, `'Times'`, `'Courier'`, TrueType bytes, or `{ regular, bold, italic, boldItalic }` |
| `monoFont`      | `'Courier'`   | the same, for code                                                                                |
| `fallbackFonts` | none          | fonts tried in order for each character `font` cannot draw                                        |
| `emojiFonts`    | none          | colour emoji fonts tried in order for each emoji                                                  |
| `fontSize`      | `11`          | body size in points; headings scale from it                                                       |
| `lineHeight`    | `1.4`         | line spacing as a multiple of the font size                                                       |
| `pageNumbers`   | `false`       | print `n / m` at the foot of each page                                                            |
| `encrypt`       | none          | `{ password, ownerPassword, permissions }`, as for `save`                                         |

The built-in fonts draw Western European text: Latin-1 and the rest of Windows
code page 1252, such as curly quotes, dashes and `€`. For the rest, emoji and
the invisible characters around them (variation selectors, joiners, skin tones,
flags) are left out with any font unless `emojiFonts` has them. With
the built-in fonts, common symbols become their nearest plain form (`→` is
`->`, `≥` is `>=`, `✓` is `v`, other bullets are `•`), accented letters outside
Latin-1 lose their accent (`ő` is `o`, `ł` is `l`), and other symbols are left
out. Letters and digits they cannot draw, such as Chinese or Cyrillic, throw and
name the characters, since dropping them would lose the text; pass TrueType
fonts for them. The watermark follows the same rules. Each style falls back to
`regular` when its own font is not given.

`fallbackFonts` keeps the body in `font` and sends each word it cannot draw to
the first fallback whose character map has all of it, or else each character to
the first that has it, so Latin text stays in Helvetica while Chinese or
Cyrillic comes from, say, a system font. A fallback is read and embedded only
once a character needs it. A fallback PDFium cannot load, such as a variable
CFF2 font, or whose licence forbids embedding (OS/2 `fsType` 2) is skipped, and
no fallback takes a script that needs shaping, such as Arabic or Thai. Only when
no fallback has a character do the rules above apply to it. Every style and the code font share
the fallbacks. A line may break between two Chinese, Japanese or Korean
characters, as that text has no spaces, but not before closing punctuation such
as `。` or after opening punctuation such as `「`.

A font can be TrueType or OpenType bytes, or `{ data, face }` for one face of a
`.ttc` or `.otc` collection (face 0 by default), which is embedded on its own.
An embedded font keeps only the glyphs the document draws, so a pan-Unicode or
CJK font adds kilobytes, not megabytes. Fonts already in a PDF you open are left
as they are, and a document that imported pages keeps every font whole, since an
imported page may draw from a loaded font in a way the cut cannot see. A style
is loaded only when text uses it, apart from the body font, whose metrics set
every line, and a font loaded twice is embedded once. A font whose licence lets
it be embedded only whole (OS/2 `fsType` bit 8) keeps every font of its document
whole.
`pdfium.fontFaces(bytes)` lists each face's `{ family, style, name }`, to pick
one of a collection by language or weight. Where a font draws several characters with one glyph, such as an
ideograph and its Kangxi radical, the text reads back as the plain character.
Glyphs are placed one after another without shaping, so scripts that need
shaping, such as Arabic, or Devanagari conjuncts, do not come out right.

`emojiFonts` draws emoji from the fonts a system keeps for them, such as Apple
Color Emoji or Noto Color Emoji, passed as bytes or `{ data, face }` and read in
place, so a large collection is not copied. An emoji keeps its colour, takes the
size of the text around it, and is still text to a reader: it can be selected,
searched and copied out, sequence and all. Each emoji is shaped as a whole, so a
family, a flag, a keycap or a skin tone that the font draws as one glyph comes
out as one, and one it does not is drawn as its parts. Three kinds of glyph are
drawn: a PNG bitmap (`sbix`, as in Apple Color Emoji, and `CBDT`, as in Noto
Color Emoji), stored once however often it is used at about 10 kB an emoji;
layers of flat colour (`COLR` version 0, as in Twemoji and Windows 10's Segoe UI
Emoji), kept as vectors; and a plain outline, as in the monochrome Noto Emoji,
filled with the colour of the text. Gradient glyphs (`COLR` version 1, the only
kind in the `NotoColorEmoji.ttf` of Android 13 and later, and in Fedora's) and
SVG glyphs are not drawn, so pass a font of another kind first or as well:
Android ships `NotoColorEmojiLegacy.ttf` and `NotoColorEmojiFlags.ttf` as
bitmaps. The fonts
are tried in order, and the first that draws all of an emoji draws it; an emoji
none of them has is left out as before. A character that Unicode shows as text
unless asked, such as `©` or `✔`, stays with `font` or a fallback that draws it
and goes to the emoji fonts only when none does, or when the emoji selector
follows it. A line may break before or after an emoji but not inside one. A font
whose licence forbids embedding or subsetting (OS/2 `fsType` 2 or bit 8) is
skipped, and one that allows only its bitmaps (bit 9) gives no outlines. Only
the outlines of TrueType (`glyf`) fonts are read. The watermark still leaves
emoji out. An emoji font is large, 190 MB for Apple's, so read one only for text
that has emoji.

`composeAsync` saves on the worker thread; the layout itself runs on the calling
thread.

The pieces `compose` is built from are there to draw on any page:

```js
const doc = pdfium.create()
doc.addPage({ width: 595.28, height: 841.89 }) // => the new page's index; `at` inserts
const font = doc.loadFont('Helvetica-Bold') // a built-in font name, or TrueType bytes
doc.loadEmojiFont(emojiBytes) // text drawn from here on draws its emoji with this font

doc.measureText('Total', font, 12) // => width in points
doc.fontMetrics(font, 12) // => { ascent, descent }

doc.draw(0, [
  { type: 'text', text: 'Total', font, size: 12, x: 72, y: 720, color: [0, 0, 0] },
  { type: 'rect', x: 72, y: 700, width: 200, height: 1, fill: [0, 0, 0] },
  { type: 'line', x1: 72, y1: 690, x2: 272, y2: 690, color: [150, 150, 150], lineWidth: 0.5 },
  { type: 'image', image: jpegBytes, x: 72, y: 500, width: 200, height: 150 },
  { type: 'link', uri: 'https://example.com', x: 72, y: 480, width: 80, height: 14 }
])
```

Coordinates are PDF points from the bottom-left corner of the page, and `y` for
text is its baseline. A rectangle takes `fill`, `stroke` and `lineWidth`, and
text and fills take `opacity`. A link is an invisible area that opens its `uri`;
characters outside ASCII are percent-encoded, as a PDF link holds ASCII only. The built-in fonts are Helvetica, Times and
Courier in regular, bold, italic (oblique) and bold italic. `loadEmojiFont`
takes what `emojiFonts` does, and each call adds a font to try after the ones
before it; `measureText` counts the emoji they draw. An emoji takes the
`opacity` of its text, and its `color` only where the glyph has none of its
own. `drawAsync` runs the drawing on the worker thread.

### Types

`index.d.ts` ships with the package. Buffers are typed as `Uint8Array`, so
consumers do not need `@types/node`.

## Build

PDFium is built by its own GN build and linked into the addon through
[`cmake-gn`](https://github.com/holepunchto/cmake-gn), the way
[`libjs`](https://github.com/holepunchto/libjs) links V8. Every prebuild is a
single `.bare`, or `.wasm` for WASI. Building needs
[`depot_tools`](https://commondatastorage.googleapis.com/chrome-infra-docs/flat/depot_tools/docs/html/depot_tools_tutorial.html#_setting_up)
and the Bare toolchain (`npm i -g bare-make`).

`DEPS` pins PDFium, which pins everything it builds with. Fetch it with gclient
into a directory of its own, with this repository checked out as
`pdfium/bare-pdfium` inside it. gclient refuses a symlink there, so clone or
copy it in:

```sh
mkdir -p pdfium/pdfium && cd pdfium
git clone https://github.com/tetherto/bare-pdfium.git pdfium/bare-pdfium
gclient config --name pdfium/bare-pdfium --unmanaged --custom-var checkout_configuration=minimal https://github.com/tetherto/bare-pdfium.git
gclient sync --no-history --shallow
ln -s pdfium/buildtools buildtools
```

For android, ios or win targets, first add `target_os = ["<os>"]` to `.gclient`,
and for android also `"checkout_android": True` to its `custom_vars`. On Windows,
use a junction (`mklink /j`) instead of `ln -s` and set
`DEPOT_TOOLS_WIN_TOOLCHAIN=0`.

Then apply the patches in [`patches/`](patches). Two fix PDFium's standalone
build for targets it does not build itself. `encrypt-metadata` encrypts the
XMP `/Metadata` stream when an encrypted document is saved, which PDFium skips.
`form-expansion-budget` caps the form XObjects one page may expand to 100000,
since a self-referencing form otherwise grows exponentially within PDFium's
nesting limit. `page-object-number` adds `FPDFPage_GetObjectNumber`, which
lets edits find a page listed twice in the page tree. `lazy-shared-object-scan`
makes regenerating a page's content walk the document's object tree only when
the page's content streams might be shared, instead of on every page, which made
`watermark` and `draw` across many pages quadratic. `xobject-resource-names`
gives an image or form drawn many times on a page one resource name, where each
drawing took a new one found by counting up from 1, which made a page of emoji
or of one repeated image quadratic and its resources as long as its content. `tounicode-one-per-glyph` names a glyph
that several characters share by the plain character in a new font's
`ToUnicode`, rather than a control code or a radical, and lets text in a new
font find any character the font's own character map draws. `harfbuzz-atexit`
lets HarfBuzz, which cuts embedded fonts to their glyphs and shapes emoji, free
its lazily made globals at exit. `page-resource-check` stops the
`lazy-shared-object-scan` check from aborting on a page tree entry that is not
a page. `jpeg-source-copy` has the JPEG decoder correct a broken header or
trailer in its own copy of the image, never in the bytes it was given, which
`stream-in-place` makes the document's, and refuse to decode again an image
whose rows no longer fit the buffer made for them.

Five patches add entry points the binding calls: `page-insert` adds
`FPDFPage_Insert`, which adds a page without loading it,
`page-without-content` adds `FPDF_LoadPageWithoutContent` for the calls that
only read a page's dictionary, `shared-fonts` loads font dictionaries that
are equal once per document and writes one per document, `png-inflate` adds
`FPDF_InflateSegments` and `FPDF_Crc32` for the binding's PNG decoder, and
`rendered-bitmap-rgba` adds `FPDFImageObj_GetRenderedBitmapRGBA`.

The rest make PDFium faster and leave what it reads, renders and extracts as
it was: `aes-armv8`, `clone-visited`, `encoding-lookup`, `faster-font-load`,
`faster-text-layer`, `flate-rows`, `font-embedding`, `font-tables`,
`glyph-lookup`, `object-parser`, `object-tree-traversal`, `opaque-span`,
`page-image-streaming`, `parse-and-write-paths`, `quicker-create`,
`recent-objects`, `short-compare`, `stretch-rows`, `text-blend`,
`xref-entries` and `xref-storage`. The commit that added each one says what it
changes. Some trade something for the time they save:

- `deflate-level` compresses the streams PDFium writes at zlib level 3 instead
  of 6. Content streams come out about 5% larger.
- `recent-fonts` and `recent-glyphs` keep some font data after the documents
  using it close, so the next document neither reads the files nor draws the
  glyphs again: the system font files PDFium loaded last, up to 4 MB, and the
  glyphs it rasterised from system and built-in fonts together with the font
  files those glyphs come from, up to 8 MB. A font file larger than its limit
  is never kept.
- `stream-data-on-demand` and `stream-in-place` read a stream's bytes from the
  document's source when they are used, in place when the document was opened
  from memory, instead of copying every stream at parse time. A stream
  therefore needs its document's source for as long as it lives, which holds
  for every stream the binding hands out.
- `read-ahead-inflate` and `stream-encoding-threads` use more than one thread:
  an image of 256 KB or more is inflated on a second thread while its rows are
  converted and scaled, with at most eight such threads at once in the
  process, and a save compresses a new document's streams of 32 KB or more on
  up to eight threads. The binding likewise decodes the PNG images of one
  `draw` or `compose` call on up to eight threads. An inflating thread is
  joined once its image's last rows are read or the page drawing it is
  released; the others join before the call returns.

Then build PDFium for a target from
[`gn/target/`](gn/target). Revert the patches with `git apply --reverse` before the next
`gclient sync`, which needs a clean tree:

```sh
cd pdfium
git apply bare-pdfium/patches/*.patch
gn gen out/<target> --args='import("//bare-pdfium/gn/pdfium.gni") import("//bare-pdfium/gn/mode/release.gni") import("//bare-pdfium/gn/target/<target>.gni")'
autoninja -C out/<target> pdfium buildtools/third_party/libc++:libc++
```

For linux and android targets, also build `buildtools/third_party/libc++abi:libc++abi`,
which Chromium keeps out of `libc++` there and the addon links in alongside it.
On Windows, build only `pdfium`, as PDFium uses the MSVC STL there. Chromium's
`build/` needs the Windows SDK it pins (10.0.28000), which Visual Studio 2022
does not install by default. Finally,
point the addon at the build, using absolute paths. Linux builds also take the
sysroot PDFium was built against, which
`python3 build/linux/sysroot_scripts/install-sysroot.py --arch=<arch>` installs as
`build/linux/debian_bullseye_<amd64|arm64>-sysroot`:

```sh
cd <path to bare-pdfium>
npm install
bare-make generate -D GN_DIR=<root>/pdfium -D GN_OUT_DIR=<root>/pdfium/out/<target>
bare-make build
bare-make install    # writes prebuilds/<target>/
npm test
```

GN has no WASI toolchain, so for `wasi-wasm32` it only describes the build, and
CMake compiles PDFium from that description with the WASI toolchain, which needs
Node.js and the WASI sysroot (`npm i -g wasi-sysroot`). Nothing is built with
`autoninja`:

```sh
gn gen out/wasi-wasm32 --ide=json --root-pattern=//:pdfium --args='import("//bare-pdfium/gn/pdfium.gni") import("//bare-pdfium/gn/mode/release.gni") import("//bare-pdfium/gn/target/wasi-wasm32.gni")'
cd <path to bare-pdfium>
bare-make generate --platform wasi --arch wasm32 -D GN_DIR=<root>/pdfium -D GN_OUT_DIR=<root>/pdfium/out/wasi-wasm32
bare-make build
bare-make install    # writes prebuilds/wasi-wasm32/
TEST_HOST=wasi-wasm32 npm test
```

`npm test` reports coverage, and `npm run lint` runs Prettier and
[`lunte`](https://github.com/holepunchto/lunte); format C with the repository's
`.clang-format`. CI also builds a debug Linux addon and Bare with AddressSanitizer
and runs the tests under LeakSanitizer, with `test/leaks.txt` suppressing leaks
known in the JavaScript engine.

`npm run bench` times every operation on fixed documents and prints the median
of seven rounds for each. `--lib <dir>` times another build of the library
against the same documents, `--filter <regexp>` picks operations, `--rounds <n>`
sets the number of rounds and `--out <file>` writes the timings as JSON. The
documents are generated on the first run and kept in `bench/fixtures/`.
`bare bench/compare.js <dir>` prints a table from the `base-*.json` and
`new-*.json` timings in a directory. The Benchmark workflow does both on Linux,
macOS and Windows against a published version: start it by hand from the
Actions tab. It reports the table in each job's summary and never fails on the
numbers.

`.github/actions/pdfium` runs these steps in CI. `test/render.js` compares renders
against the expected PNGs from PDFium's own pixel tests, byte for byte.

### Updating PDFium

1. Pin the PDFium that Chrome's current Stable release ships as
   `pdfium_revision` in `DEPS`, keeping its comment in step. Chrome publishes it
   for each release:

   ```sh
   curl -s 'https://chromiumdash.appspot.com/fetch_releases?channel=Stable&platform=Linux&num=1'
   ```

   `hashes.pdfium` is the PDFium commit and `version` the Chrome release. Stable
   moves every four weeks and picks up security fixes between releases.

2. `gclient sync`, rebuild, and regenerate the reference renders:

   ```sh
   bare scripts/pdfium-fixtures.js <root>/pdfium
   ```

   Review any page the fixture script reports as dropped before accepting it.

## Prebuilds

`.github/workflows/prebuild.yml` builds prebuilds for every target
(linux x64/arm64, android arm64/arm/x64/ia32, darwin x64/arm64, ios arm64 +
simulators, win32 x64/arm64, wasi wasm32) via the holepunch `compile-prebuilds` actions, then
merges them. Run it from the Actions tab (`workflow_dispatch`).
`.github/workflows/publish.yml` runs when a `v*` tag is pushed: it builds the same
set and publishes it to npm through trusted publishing (no npm token), then
creates a GitHub release. Tag the commit whose `package.json` has that version. A
tag newer than npm's current `latest` publishes as `latest`; an older one
publishes as `release-<major>.<minor>`.

## Licensing

This wrapper is Apache-2.0. The bundled PDFium (shipped in `prebuilds/`) is
BSD-3-Clause and Apache-2.0 (© The PDFium Authors) and statically links further
permissive components, along with LLVM's libc++ outside Windows and its libc++abi and libunwind on
Linux, Android and WASI, where it also links wasi-libc. See `NOTICE.md`
— a shipping application must carry these attributions.

## Why not pdf.js?

pdf.js's canvas-free serverless build does text extraction only — it has no
canvas factory and cannot rasterize a page. Wiring a Bare Canvas2D into pdf.js is
far more surface area than binding PDFium's page renderer directly.
