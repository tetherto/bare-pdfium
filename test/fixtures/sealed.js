const fs = require('bare-fs')
const path = require('bare-path')
const pdfium = require('../..')

// a 1x1 red PNG as bytes, so nothing here loads bare-png before the seal
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64'
)
const CJK = fs.readFileSync(path.join(__dirname, 'fonts', 'NotoSansSC-Regular.subset.otf'))

Bare.Addon.seal()

const text = pdfium.compose('这是第一句。', { fallbackFonts: [CJK] })
pdfium.encrypt(text, 'pw')

const doc = pdfium.create()
doc.addPage({ width: 100, height: 100 })
doc.draw(0, [{ type: 'image', image: PNG, x: 10, y: 10, width: 20, height: 20 }])
doc.save()
doc.close()
