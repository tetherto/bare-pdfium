const fs = require('bare-fs')
const path = require('bare-path')

const VERSION = '1'

const WORDS = [
  'revenue',
  'growth',
  'quarter',
  'region',
  'irrigation',
  'forecast',
  'margin',
  'operating',
  'customers',
  'pipeline',
  'northern',
  'southern',
  'investment',
  'the',
  'of',
  'and',
  'in',
  'to',
  'with',
  'for',
  'across',
  'during',
  'report',
  'summary',
  'analysis',
  'increase',
  'decline',
  'steady',
  'annual',
  'figures',
  'department',
  'logistics',
  'inventory',
  'schedule',
  'delivery',
  'contract',
  'renewal',
  'baseline',
  'estimate',
  'variance'
]

function random(seed) {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4294967296
  }
}

function words(rand, count) {
  const out = []
  for (let i = 0; i < count; i++) out.push(WORDS[Math.floor(rand() * WORDS.length)])
  return out.join(' ')
}

function sentence(rand, count) {
  const text = words(rand, count)
  return text[0].toUpperCase() + text.slice(1) + '.'
}

function rawPdf(build) {
  const bodies = []
  const reserve = () => bodies.push(null)
  const set = (number, body) => {
    bodies[number - 1] = body
    return number
  }
  const add = (body) => set(reserve(), body)
  const stream = (dict, data) =>
    add(`<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`)
  const trailer = build({ reserve, set, add, stream }) || ''

  const parts = ['%PDF-1.7\n']
  const offsets = []
  let length = parts[0].length
  bodies.forEach((body, i) => {
    offsets.push(length)
    const part = `${i + 1} 0 obj\n${body}\nendobj\n`
    parts.push(part)
    length += part.length
  })
  let xref = `xref\n0 ${bodies.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) xref += `${String(offset).padStart(10, '0')} 00000 n \n`
  parts.push(
    xref,
    `trailer\n<< /Size ${bodies.length + 1} /Root 1 0 R ${trailer}>>\nstartxref\n${length}\n%%EOF`
  )
  return Buffer.from(parts.join(''), 'latin1')
}

function textContent(rand, title, lines) {
  let content = `BT /F2 16 Tf 50 790 Td (${title}) Tj ET\nBT /F1 10 Tf 50 765 Td 13 TL\n`
  for (let i = 0; i < lines; i++) content += `(${sentence(rand, 12)}) Tj T*\n`
  return content + 'ET'
}

function textPdf(pages = 120, lines = 54) {
  const rand = random(1)
  return rawPdf(({ reserve, set, add, stream }) => {
    const catalog = reserve()
    const tree = reserve()
    const body = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
    const bold = add('<< /Type /Font /Subtype /Type1 /BaseFont /Times-Bold >>')
    const kids = []
    for (let i = 0; i < pages; i++) {
      const content = stream('', textContent(rand, `Chapter ${i + 1} ${words(rand, 3)}`, lines))
      kids.push(
        add(
          `<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 595 842] /Contents ${content} 0 R /Resources << /Font << /F1 ${body} 0 R /F2 ${bold} 0 R >> >> >>`
        )
      )
    }
    set(catalog, `<< /Type /Catalog /Pages ${tree} 0 R >>`)
    set(
      tree,
      `<< /Type /Pages /Kids [${kids.map((kid) => `${kid} 0 R`).join(' ')}] /Count ${pages} >>`
    )
  })
}

function navPdf(pages = 100, linksPerPage = 20, chapters = 10, sections = 29) {
  const rand = random(2)
  return rawPdf(({ reserve, set, add, stream }) => {
    const catalog = reserve()
    const tree = reserve()
    const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
    const kids = []
    for (let i = 0; i < pages; i++) kids.push(reserve())
    for (let i = 0; i < pages; i++) {
      const content = stream('', textContent(rand, `Section ${i + 1}`, 20).replace('/F2', '/F1'))
      const annots = []
      for (let k = 0; k < linksPerPage; k++) {
        const y = 40 + k * 30
        const target =
          k % 2 === 0
            ? `/A << /S /URI /URI (https://example.com/docs/${i}/${k}?ref=${words(rand, 1)}) >>`
            : `/Dest [${kids[(i * 7 + k) % pages]} 0 R /Fit]`
        annots.push(
          add(
            `<< /Type /Annot /Subtype /Link /Rect [400 ${y} 540 ${y + 14}] /Border [0 0 0] ${target} >>`
          )
        )
      }
      set(
        kids[i],
        `<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 595 842] /Contents ${content} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> /Annots [${annots.map((annot) => `${annot} 0 R`).join(' ')}] >>`
      )
    }

    const outlines = reserve()
    const tops = []
    for (let c = 0; c < chapters; c++) tops.push(reserve())
    for (let c = 0; c < chapters; c++) {
      const children = []
      for (let s = 0; s < sections; s++) children.push(reserve())
      for (let s = 0; s < sections; s++) {
        const page = kids[(c * sections + s) % pages]
        set(
          children[s],
          `<< /Title (${c + 1}.${s + 1} ${sentence(rand, 4)}) /Parent ${tops[c]} 0 R ${s > 0 ? `/Prev ${children[s - 1]} 0 R ` : ''}${s < sections - 1 ? `/Next ${children[s + 1]} 0 R ` : ''}/Dest [${page} 0 R /Fit] >>`
        )
      }
      set(
        tops[c],
        `<< /Title (Chapter ${c + 1} ${words(rand, 3)}) /Parent ${outlines} 0 R ${c > 0 ? `/Prev ${tops[c - 1]} 0 R ` : ''}${c < chapters - 1 ? `/Next ${tops[c + 1]} 0 R ` : ''}/First ${children[0]} 0 R /Last ${children[sections - 1]} 0 R /Count ${sections} /Dest [${kids[(c * sections) % pages]} 0 R /Fit] >>`
      )
    }
    set(
      outlines,
      `<< /Type /Outlines /First ${tops[0]} 0 R /Last ${tops[chapters - 1]} 0 R /Count ${chapters * (sections + 1)} >>`
    )

    const info = add(
      '<< /Title (Annual operations report) /Author (Operations) /Subject (Benchmark fixture) /Keywords (revenue, growth, regions, forecast) /Creator (bench/fixtures.js) /Producer (bare-pdfium bench) /CreationDate (D:20260102030405Z) /ModDate (D:20260203040506Z) >>'
    )
    set(
      catalog,
      `<< /Type /Catalog /Pages ${tree} 0 R /Outlines ${outlines} 0 R /PageLabels << /Nums [0 << /S /r >> 8 << /S /D >> 60 << /P (A-) /S /D >>] >> >>`
    )
    set(
      tree,
      `<< /Type /Pages /Kids [${kids.map((kid) => `${kid} 0 R`).join(' ')}] /Count ${pages} >>`
    )
    return `/Info ${info} 0 R `
  })
}

function formPdf(pages = 10) {
  const rand = random(3)
  return rawPdf(({ reserve, set, add, stream }) => {
    const catalog = reserve()
    const tree = reserve()
    const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
    const on = stream('/Type /XObject /Subtype /Form /BBox [0 0 15 15]', '0 g 2 2 11 11 re f')
    const off = stream('/Type /XObject /Subtype /Form /BBox [0 0 15 15]', '')
    const states = (name) => `/AP << /N << /${name} ${on} 0 R /Off ${off} 0 R >> >>`
    const fields = []
    const kids = []
    for (let p = 0; p < pages; p++) {
      const page = reserve()
      const widget = `/Type /Annot /Subtype /Widget /P ${page} 0 R /F 4`
      const annots = []
      const field = (body) => {
        const number = add(body)
        fields.push(number)
        annots.push(number)
      }
      for (let i = 0; i < 8; i++) {
        const y = 780 - i * 30
        field(
          `<< ${widget} /FT /Tx /T (text_${p}_${i}) /V (${words(rand, 2)}) /Rect [60 ${y} 300 ${y + 20}] /DA (/Helv 12 Tf 0 g) >>`
        )
      }
      for (let i = 0; i < 4; i++) {
        const y = 520 - i * 25
        field(
          `<< ${widget} /FT /Btn /T (check_${p}_${i}) /Rect [60 ${y} 75 ${y + 15}] /V /Off /AS /Off ${states('Yes')} >>`
        )
      }
      for (let i = 0; i < 2; i++) {
        const group = reserve()
        const y = 400 - i * 25
        const buttons = ['a', 'b', 'c'].map((name, k) =>
          add(
            `<< ${widget} /Parent ${group} 0 R /Rect [${60 + k * 30} ${y} ${75 + k * 30} ${y + 15}] /AS /Off ${states(name)} >>`
          )
        )
        set(
          group,
          `<< /FT /Btn /Ff 49152 /T (radio_${p}_${i}) /V /Off /Kids [${buttons.map((button) => `${button} 0 R`).join(' ')}] >>`
        )
        fields.push(group)
        annots.push(...buttons)
      }
      field(
        `<< ${widget} /FT /Ch /Ff 131072 /T (combo_${p}) /Opt [(S) (M) (L) (XL)] /Rect [60 320 200 340] /DA (/Helv 12 Tf 0 g) >>`
      )
      field(
        `<< ${widget} /FT /Ch /T (list_${p}) /Opt [(red) (green) (blue) (black)] /Rect [60 220 200 300] /DA (/Helv 12 Tf 0 g) >>`
      )
      const content = stream('', textContent(rand, `Form page ${p + 1}`, 6).replace('/F2', '/F1'))
      set(
        page,
        `<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 595 842] /Contents ${content} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> /Annots [${annots.map((annot) => `${annot} 0 R`).join(' ')}] >>`
      )
      kids.push(page)
    }
    set(
      catalog,
      `<< /Type /Catalog /Pages ${tree} 0 R /AcroForm << /Fields [${fields.map((field) => `${field} 0 R`).join(' ')}] /DA (/Helv 0 Tf 0 g) /DR << /Font << /Helv ${font} 0 R >> >> >> >>`
    )
    set(
      tree,
      `<< /Type /Pages /Kids [${kids.map((kid) => `${kid} 0 R`).join(' ')}] /Count ${pages} >>`
    )
  })
}

function formValues(pages = 10) {
  const values = {}
  for (let p = 0; p < pages; p++) {
    for (let i = 0; i < 8; i += 2) values[`text_${p}_${i}`] = `Ada Lovelace ${p}-${i}`
    for (let i = 0; i < 4; i += 2) values[`check_${p}_${i}`] = true
    values[`radio_${p}_0`] = 'b'
    values[`combo_${p}`] = 'M'
    values[`list_${p}`] = 'blue'
  }
  return values
}

function picture(png, width, height, seed) {
  const rand = random(seed)
  const data = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      const noise = Math.floor(rand() * 24)
      data[i] = ((x * 255) / width + noise) & 255
      data[i + 1] = ((y * 255) / height + noise) & 255
      data[i + 2] = (((x + y) * 127) / (width + height) + seed * 40 + noise) & 255
      data[i + 3] = 255
    }
  }
  return png.encode({ width, height, data })
}

function reportBlocks(png, sections = 24) {
  const rand = random(4)
  const blocks = [{ type: 'heading', level: 1, text: 'Annual operations report' }]
  const paragraph = () =>
    `${sentence(rand, 22)} Revenue grew **${Math.floor(rand() * 30)}%** in the *${words(rand, 1)}* region, see [the regional notes](https://example.com/notes/${Math.floor(rand() * 1000)}). ${sentence(rand, 30)} ${sentence(rand, 18)}`
  for (let s = 0; s < sections; s++) {
    blocks.push({ type: 'heading', level: 2, text: `${s + 1}. ${sentence(rand, 4)}` })
    for (let i = 0; i < 4; i++) blocks.push({ type: 'paragraph', text: paragraph() })
    blocks.push({
      type: 'list',
      items: [
        sentence(rand, 8),
        { text: sentence(rand, 6), items: [sentence(rand, 5), sentence(rand, 5)] },
        sentence(rand, 9)
      ]
    })
    const rows = []
    for (let r = 0; r < 12; r++) {
      rows.push([
        words(rand, 2),
        `$${(rand() * 9).toFixed(1)}M`,
        `${Math.floor(rand() * 40)}%`,
        sentence(rand, 5)
      ])
    }
    blocks.push({ type: 'table', header: ['Region', 'Revenue', 'Growth', 'Notes'], rows })
    blocks.push({
      type: 'code',
      text: `const total = ${words(rand, 1)} + ${words(rand, 1)}\nreturn total * ${rand().toFixed(3)}`
    })
    blocks.push({ type: 'quote', text: sentence(rand, 16) })
    if (s % 3 === 0) {
      blocks.push({
        type: 'image',
        data: picture(png, 480, 320, s % 4),
        width: 300,
        caption: sentence(rand, 6)
      })
    }
    if (s % 6 === 5) blocks.push({ type: 'rule' })
  }
  return blocks
}

function markdown(sections = 8) {
  const rand = random(5)
  let text = '# Field notes\n\n'
  for (let s = 0; s < sections; s++) {
    text += `## ${s + 1}. ${sentence(rand, 4)}\n\n`
    for (let i = 0; i < 3; i++) {
      text += `${sentence(rand, 24)} Revenue grew **${Math.floor(rand() * 30)}%** in the *${words(rand, 1)}* region, see [the notes](https://example.com/notes/${s}) or https://example.com/raw/${i}. ${sentence(rand, 26)}\n\n`
    }
    text += `- ${sentence(rand, 7)}\n- ${sentence(rand, 6)}\n  - ${sentence(rand, 4)}\n  - ${sentence(rand, 4)}\n- ${sentence(rand, 8)}\n\n`
    text += '| Region | Revenue | Growth | Notes |\n| --- | --- | --- | --- |\n'
    for (let r = 0; r < 10; r++) {
      text += `| ${words(rand, 2)} | $${(rand() * 9).toFixed(1)}M | ${Math.floor(rand() * 40)}% | ${sentence(rand, 5)} |\n`
    }
    text += `\n\`\`\`\nconst total = ${words(rand, 1)} + ${words(rand, 1)}\nreturn total\n\`\`\`\n\n> ${sentence(rand, 14)}\n\n`
    if (s % 4 === 3) text += '---\n\n'
  }
  return text
}

function scanPdf(pdfium, png, pages = 12) {
  const rand = random(6)
  const doc = pdfium.create()
  try {
    const font = doc.loadFont('Helvetica')
    for (let p = 0; p < pages; p++) {
      doc.addPage({ width: 595, height: 842 })
      doc.draw(p, [
        {
          type: 'image',
          image: picture(png, 640, 880, p % 4),
          x: 20,
          y: 60,
          width: 555,
          height: 762
        },
        {
          type: 'image',
          image: picture(png, 160, 120, (p + 1) % 4),
          x: 40,
          y: 80,
          width: 120,
          height: 90
        },
        { type: 'text', text: sentence(rand, 8), font, size: 10, x: 40, y: 30 }
      ])
    }
    return doc.save()
  } finally {
    doc.close()
  }
}

const TRUETYPE = [
  '/System/Library/Fonts/Supplemental/Arial.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  'C:\\Windows\\Fonts\\arial.ttf'
]

function truetype() {
  for (const candidate of TRUETYPE) {
    try {
      return fs.readFileSync(candidate)
    } catch {}
  }
  return null
}

function build(pdfium, png) {
  const report = pdfium.compose(reportBlocks(png), { pageNumbers: true })
  return {
    text: textPdf(),
    nav: navPdf(),
    form: formPdf(),
    report,
    scan: scanPdf(pdfium, png),
    encrypted: pdfium.encrypt(report, 'secret', { ownerPassword: 'owner' })
  }
}

function load(dir, pdfium, png) {
  const names = ['text', 'nav', 'form', 'report', 'scan', 'encrypted']
  const stamp = path.join(dir, 'VERSION')
  let fresh = false
  try {
    fresh = fs.readFileSync(stamp, 'utf8') === VERSION
  } catch {}
  if (!fresh) {
    fs.mkdirSync(dir, { recursive: true })
    const built = build(pdfium, png)
    for (const name of names) fs.writeFileSync(path.join(dir, `${name}.pdf`), built[name])
    fs.writeFileSync(stamp, VERSION)
  }
  const fixtures = { paths: {} }
  for (const name of names) {
    fixtures.paths[name] = path.join(dir, `${name}.pdf`)
    fixtures[name] = fs.readFileSync(fixtures.paths[name])
  }
  fixtures.markdown = markdown()
  fixtures.blocks = reportBlocks(png, 6)
  fixtures.values = formValues()
  fixtures.truetype = truetype()
  fixtures.pictures = [0, 1, 2].map((seed) => picture(png, 320, 240, seed))
  return fixtures
}

module.exports = { load }
