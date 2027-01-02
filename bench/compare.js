const fs = require('bare-fs')
const path = require('bare-path')

function flag(name, fallback) {
  const index = Bare.argv.indexOf(`--${name}`)
  return index === -1 ? fallback : Bare.argv[index + 1]
}

function best(dir, prefix) {
  const times = new Map()
  let runs = 0
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.startsWith(`${prefix}-`) || !name.endsWith('.json')) continue
    runs++
    const results = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
    for (const [op, result] of Object.entries(results)) {
      const known = times.get(op)
      if (typeof result.median !== 'number') {
        if (known === undefined) times.set(op, null)
      } else if (known === undefined || known === null || result.median < known) {
        times.set(op, result.median)
      }
    }
  }
  return { times, runs }
}

function cell(time) {
  return typeof time === 'number' ? time.toFixed(2) : 'failed'
}

const dir = path.resolve(Bare.argv[2])
const label = flag('label', null)
const base = best(dir, 'base')
const current = best(dir, 'new')

let faster = 0
let slower = 0
const rows = []
for (const [op, after] of current.times) {
  const before = base.times.get(op)
  let change = ''
  if (typeof before === 'number' && typeof after === 'number') {
    const gain = (1 - after / before) * 100
    if (gain > 0) faster++
    else slower++
    change = `${gain.toFixed(1)}%`
  }
  rows.push(`| ${op} | ${cell(before)} | ${cell(after)} | ${change} |`)
}

const lines = [
  `### Benchmark${label ? `: ${label}` : ''}`,
  '',
  `Best median of ${base.runs} baseline and ${current.runs} current runs, in milliseconds. ` +
    `${faster} operations are faster and ${slower} slower.`,
  '',
  '| Operation | Baseline | Current | Faster by |',
  '| --- | ---: | ---: | ---: |',
  ...rows
]
console.log(lines.join('\n'))
