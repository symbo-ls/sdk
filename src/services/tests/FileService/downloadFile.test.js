import test from 'tape'
import sinon from 'sinon'
import { FileService } from '../../FileService.js'
import { __inflightGetsForTests } from '../../BaseService.js'

// files.downloadFile(fileId, { as }) — the signed-in BINARY read of
// GET /core/files/:id/download. It sends the bearer, reads the body as bytes
// (no JSON parse) and returns them with the content type. Runs the REAL
// _request against a stubbed global fetch that answers real Response objects.

const FILE_ID = '65c0000000000000000000c1'
const PDF = new Uint8Array([
  0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a, 0x00, 0xff
])

const makeService = () => {
  const svc = new FileService()
  svc._apiUrl = 'https://api.test'
  svc._ready = true
  svc._tokenManager = {
    ensureValidToken: async () => 'tok',
    getAuthHeader: () => 'Bearer tok'
  }
  return svc
}

const withFetch = async (respond, fn) => {
  const original = globalThis.fetch
  const stub = sinon.stub().callsFake(async () => respond())
  globalThis.fetch = stub
  try {
    await fn(stub)
  } finally {
    globalThis.fetch = original
    __inflightGetsForTests.clear()
  }
}

const pdfResponse = () =>
  new Response(PDF, { status: 200, headers: { 'content-type': 'application/pdf' } })

const bytesOf = (buf) => Array.from(new Uint8Array(buf))

test('downloadFile: GET /core/files/:id/download with the bearer; a Blob, its type and size', async (t) => {
  await withFetch(pdfResponse, async (fetch) => {
    const out = await makeService().downloadFile(FILE_ID)
    const [url, init] = fetch.firstCall.args
    t.equal(url, `https://api.test/core/files/${FILE_ID}/download`, 'the signed-in route, never /public/')
    t.equal(init.method, 'GET')
    t.equal(init.headers.Authorization, 'Bearer tok', 'the bearer is sent')
    t.ok(out.data instanceof Blob, 'a Blob by default')
    t.equal(out.contentType, 'application/pdf')
    t.equal(out.size, PDF.length)
    t.deepEqual(bytesOf(await out.data.arrayBuffer()), Array.from(PDF), 'byte for byte')
  })
  t.end()
})

test("downloadFile: as 'arrayBuffer' returns the exact bytes", async (t) => {
  await withFetch(pdfResponse, async () => {
    const out = await makeService().downloadFile(FILE_ID, { as: 'arrayBuffer' })
    t.ok(out.data instanceof ArrayBuffer)
    t.deepEqual(bytesOf(out.data), Array.from(PDF))
    t.equal(out.size, PDF.length)
    t.equal(out.contentType, 'application/pdf')
  })
  t.end()
})

test('downloadFile: a 404 (missing, or not readable) rejects with status 404 and the server message', async (t) => {
  await withFetch(
    () =>
      new Response(JSON.stringify({ success: false, error: 'File not found', message: 'File not found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' }
      }),
    async (fetch) => {
      try {
        await makeService().downloadFile(FILE_ID)
        t.fail('must reject')
      } catch (err) {
        t.equal(err.status, 404)
        t.equal(err.message, 'File not found')
      }
      t.equal(fetch.callCount, 1, 'a 404 is not retried')
    }
  )
  t.end()
})

test('downloadFile: a missing content type reads as application/octet-stream', async (t) => {
  await withFetch(
    () => new Response(PDF, { status: 200, headers: {} }),
    async () => {
      const out = await makeService().downloadFile(FILE_ID, { as: 'arrayBuffer' })
      t.equal(out.contentType, 'application/octet-stream')
    }
  )
  t.end()
})

test('downloadFile: a bad id or a bad `as` throws before any request', async (t) => {
  await withFetch(pdfResponse, async (fetch) => {
    for (const id of [undefined, '', 'f1', '../../auth/me', `${FILE_ID}/x`, 42]) {
      try {
        await makeService().downloadFile(id)
        t.fail(`${id} must throw`)
      } catch (err) {
        t.equal(err.message, 'fileId must be a file id', String(id))
      }
    }
    try {
      await makeService().downloadFile(FILE_ID, { as: 'text' })
      t.fail('bad as must throw')
    } catch (err) {
      t.match(err.message, /`as` must be/)
    }
    t.equal(fetch.callCount, 0, 'nothing was fetched')
  })
  t.end()
})

test('downloadFile: an AbortSignal reaches fetch', async (t) => {
  await withFetch(pdfResponse, async (fetch) => {
    const controller = new AbortController()
    await makeService().downloadFile(FILE_ID, { signal: controller.signal })
    const { signal } = fetch.firstCall.args[1]
    t.equal(signal.aborted, false)
    controller.abort()
    t.equal(signal.aborted, true, 'the caller can stop the download, after its head too')
  })
  t.end()
})

// Security read S1: the bearer GET never follows a redirect (the signed-in download route never
// redirects; a redirect is refused rather than followed with the token's request).
test('downloadFile: the bearer request refuses redirects', async (t) => {
  await withFetch(pdfResponse, async (fetch) => {
    await makeService().downloadFile(FILE_ID)
    t.equal(fetch.firstCall.args[1].redirect, 'error')
  })
  t.end()
})
