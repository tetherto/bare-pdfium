const test = require('brittle')
const os = require('bare-os')
const path = require('bare-path')
const { spawnSync } = require('bare-subprocess')
const { wasm } = require('./host')

// a host may seal addon loading once it boots, so every addon must load with the module
test(
  'fallback fonts, images and encryption work once addon loading is sealed',
  { skip: wasm },
  (t) => {
    const fixture = path.join(__dirname, 'fixtures', 'sealed.js')
    const { status, stderr } = spawnSync(os.execPath(), [fixture])
    t.is(status, 0, stderr.toString())
  }
)
