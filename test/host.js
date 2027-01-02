const os = require('bare-os')

// TEST_HOST=wasi-wasm32 runs the suite against the WebAssembly prebuild.
const wasm = os.getEnv('TEST_HOST') === 'wasi-wasm32'
const options = wasm ? { with: { host: 'wasi-wasm32', wasi: './wasi.js' } } : {}

// Bare reads the attributes only when they are written inline, so with literal
// specifiers here it links the native addons, then throws ADDON_HOST_INCOMPATIBLE.
const pdfium = '..'
const binding = '../binding'
const png = 'bare-png'

exports.wasm = wasm
exports.pdfium = require(pdfium, options)
exports.binding = require(binding, options)
exports.png = require(png, options)
