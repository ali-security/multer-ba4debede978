/* eslint-env mocha */

var assert = require('assert')
var fs = require('fs')
var http = require('http')

var multer = require('../')
var temp = require('fs-temp')
var rimraf = require('rimraf')

// @see https://github.com/expressjs/multer/issues/344
//
// A file over limits.fileSize used to be reported only once the client had
// sent the whole request body: the truncated file stream was not ended until
// busboy had parsed the rest of the part, and the error then waited for the
// request to end. A client slowly sending a huge file kept the upload, and the
// partial file, alive for as long as it kept sending.
describe('File size limit early abort', function () {
  var boundary = 'EarlyAbortBoundary'
  var chunkSize = 16 * 1024
  var fileSize = 64 * chunkSize
  var limit = 100000

  var server = null
  var sockets = []
  var uploadDir = null

  beforeEach(function (done) {
    temp.mkdir(function (err, dir) {
      if (err) return done(err)

      uploadDir = dir
      done()
    })
  })

  afterEach(function (done) {
    sockets.forEach(function (socket) { socket.destroy() })
    sockets = []

    function cleanup () {
      rimraf(uploadDir, done)
    }

    if (!server) return cleanup()

    server.close(function () { cleanup() })
    server = null
  })

  // Sends one file part of `fileSize` bytes, a chunk every few milliseconds,
  // to a server running `upload`. `check` gets the error the middleware passed
  // to next(), how many bytes the client had written by then, and the size of
  // the whole request body.
  function uploadSlowly (upload, check, done) {
    var head = Buffer.from(
      '--' + boundary + '\r\n' +
      'Content-Disposition: form-data; name="file"; filename="big.bin"\r\n' +
      'Content-Type: application/octet-stream\r\n\r\n'
    )
    var tail = Buffer.from('\r\n--' + boundary + '--\r\n')
    var chunk = Buffer.alloc(chunkSize, 0x41)
    var total = head.length + fileSize + tail.length

    var client = null
    var sent = 0
    var fileBytesSent = 0
    var finished = false

    function finish (err) {
      if (finished) return
      finished = true
      if (client) client.destroy()
      done(err)
    }

    server = http.createServer(function (req, res) {
      upload(req, res, function (err) {
        var sentAtNext = sent

        res.statusCode = err ? 413 : 200
        res.end()

        try {
          check(err, sentAtNext, total)
        } catch (checkErr) {
          return finish(checkErr)
        }

        finish()
      })
    })

    server.on('connection', function (socket) {
      sockets.push(socket)
    })

    server.listen(0, '127.0.0.1', function () {
      client = http.request({
        host: '127.0.0.1',
        port: server.address().port,
        method: 'POST',
        path: '/',
        agent: false,
        headers: {
          'Content-Type': 'multipart/form-data; boundary=' + boundary,
          'Content-Length': total
        }
      })

      // The server answers, and may close the connection, before the client is
      // done sending; that is the point of the test.
      client.on('error', function () {})
      client.on('response', function (res) { res.resume() })

      function writeNext () {
        if (finished) return

        if (fileBytesSent < fileSize) {
          client.write(chunk)
          fileBytesSent += chunk.length
          sent += chunk.length
          return setTimeout(writeNext, 5)
        }

        client.end(tail)
        sent += tail.length
      }

      client.write(head)
      sent += head.length
      writeNext()
    })
  }

  function assertEarlyLimitError (err, sentAtNext, total) {
    assert.ok(err, 'an error was given')
    assert.strictEqual(err.code, 'LIMIT_FILE_SIZE')
    assert.strictEqual(err.field, 'file')
    assert.ok(sentAtNext < total,
      'LIMIT_FILE_SIZE was reported only after the client sent the whole body (' +
      sentAtNext + ' of ' + total + ' bytes)')
  }

  it('should report the limit before the whole file is received (memory storage)', function (done) {
    this.timeout(10000)

    var upload = multer({
      storage: multer.memoryStorage(),
      limits: { fileSize: limit }
    }).single('file')

    uploadSlowly(upload, assertEarlyLimitError, done)
  })

  it('should report the limit and remove the partial file before the whole file is received (disk storage)', function (done) {
    this.timeout(10000)

    var upload = multer({
      storage: multer.diskStorage({ destination: uploadDir }),
      limits: { fileSize: limit }
    }).single('file')

    uploadSlowly(upload, function (err, sentAtNext, total) {
      assertEarlyLimitError(err, sentAtNext, total)

      var files = fs.readdirSync(uploadDir)
      assert.strictEqual(files.length, 0, 'partial file left behind: ' + files.join(', '))
    }, done)
  })

  it('should report the limit early when an async fileFilter accepted the file', function (done) {
    this.timeout(10000)

    var upload = multer({
      storage: multer.diskStorage({ destination: uploadDir }),
      fileFilter: function (req, file, cb) {
        setImmediate(function () { cb(null, true) })
      },
      limits: { fileSize: limit }
    }).single('file')

    uploadSlowly(upload, function (err, sentAtNext, total) {
      assertEarlyLimitError(err, sentAtNext, total)

      var files = fs.readdirSync(uploadDir)
      assert.strictEqual(files.length, 0, 'partial file left behind: ' + files.join(', '))
    }, done)
  })

  it('should report the limit early when it was hit while an async fileFilter was pending', function (done) {
    this.timeout(10000)

    var upload = multer({
      storage: multer.memoryStorage(),
      fileFilter: function (req, file, cb) {
        // The first chunk alone is over the limit, so 'limit' fires before the
        // file is accepted.
        setTimeout(function () { cb(null, true) }, 50)
      },
      limits: { fileSize: 1024 }
    }).single('file')

    uploadSlowly(upload, assertEarlyLimitError, done)
  })
})
