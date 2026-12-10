const os = require('bare-os')
const { DirectorySync } = require('bare-directory')
const { HostDirectory } = require('bare-wasi/host')

// The openFile tests read their PDFs from the temporary directory.
const tmp = os.tmpdir()
const directory = new HostDirectory(DirectorySync.open(tmp, { rights: ['lookup', 'read'] }))

module.exports = () => ({ version: 'preview1', preopens: { [tmp]: directory } })
