const os = require('bare-os')
const path = require('bare-path')
const { DirectorySync } = require('bare-directory')
const { HostDirectory } = require('bare-wasi/host')

// The openFile tests read their PDFs from the temporary directory and the fixtures.
const preopens = {}
for (const dir of [os.tmpdir(), path.join(__dirname, 'fixtures')]) {
  preopens[dir] = new HostDirectory(DirectorySync.open(dir, { rights: ['lookup', 'read'] }))
}

module.exports = () => ({ version: 'preview1', preopens })
