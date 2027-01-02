// What #crypto resolves to in the WebAssembly build, as bare-crypto has no
// wasi-wasm32 build. Mapping it here keeps it, and the native addons it brings,
// out of the modules a WebAssembly import resolves.
module.exports = null
