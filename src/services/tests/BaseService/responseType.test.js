import test from 'tape'
import sinon from 'sinon'
import { BaseService, __inflightGetsForTests } from '../../BaseService.js'

// `_request` used to end every success in `response.json()`, so no SDK method
// could read a binary body: a PDF or a DOCX rejected with a JSON parse error.
// `options.responseType` picks the read: 'json' (default, unchanged), 'text',
// 'arrayBuffer', 'blob', or 'response' (the Response itself). An error status
// is read the same way for every type.

// A PDF-like body: bytes that are neither UTF-8 nor JSON.
const PDF = new Uint8Array([
  0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a, 0x00, 0xff
])

const pdfResponse = () =>
  new Response(PDF, { status: 200, headers: { 'content-type': 'application/pdf' } })
const jsonResponse = (payload, status = 200) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  })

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

const makeBase = () => {
  const svc = new BaseService()
  svc._apiUrl = 'https://api.test'
  svc._ready = true
  return svc
}

const bytesOf = (buf) => Array.from(new Uint8Array(buf))

test('default (no responseType) is the old JSON read: parsed payload, 204 → null', async (t) => {
  await withFetch(() => jsonResponse({ success: true, data: { a: 1 } }), async () => {
    t.deepEqual(await makeBase()._request('/x'), { success: true, data: { a: 1 } })
  })
  await withFetch(() => new Response(null, { status: 204 }), async () => {
    t.equal(await makeBase()._request('/x', { method: 'DELETE' }), null)
  })
  t.end()
})

test('default JSON read of a binary body still rejects as before (no silent change)', async (t) => {
  await withFetch(pdfResponse, async () => {
    try {
      await makeBase()._request('/files/x/download')
      t.fail('a PDF body must not parse as JSON')
    } catch (err) {
      t.ok(err instanceof SyntaxError, `the parse error reaches the caller as itself: ${err.name}`)
    }
  })
  t.end()
})

test("responseType 'arrayBuffer' returns the exact bytes of a PDF-like body", async (t) => {
  await withFetch(pdfResponse, async () => {
    const buf = await makeBase()._request('/files/x/download', { responseType: 'arrayBuffer' })
    t.ok(buf instanceof ArrayBuffer, 'an ArrayBuffer')
    t.deepEqual(bytesOf(buf), Array.from(PDF), 'byte for byte')
  })
  t.end()
})

test("responseType 'blob' returns a Blob with the response type", async (t) => {
  await withFetch(pdfResponse, async () => {
    const blob = await makeBase()._request('/files/x/download', { responseType: 'blob' })
    t.equal(blob.type, 'application/pdf')
    t.deepEqual(bytesOf(await blob.arrayBuffer()), Array.from(PDF))
  })
  t.end()
})

test("responseType 'text' returns the body text, unparsed", async (t) => {
  await withFetch(() => new Response('# notes\n{not json', { status: 200 }), async () => {
    t.equal(await makeBase()._request('/x', { responseType: 'text' }), '# notes\n{not json')
  })
  t.end()
})

test("responseType 'response' returns the Response, body unread, headers readable", async (t) => {
  await withFetch(pdfResponse, async () => {
    const res = await makeBase()._request('/files/x/download', { responseType: 'response' })
    t.ok(res instanceof Response)
    t.equal(res.bodyUsed, false, 'body left for the caller')
    t.equal(res.headers.get('content-type'), 'application/pdf')
  })
  t.end()
})

test('an error status rejects the same way for every type: status + server message', async (t) => {
  for (const responseType of ['json', 'text', 'arrayBuffer', 'blob', 'response']) {
    await withFetch(
      () => jsonResponse({ success: false, error: 'File not found', message: 'File not found' }, 404),
      async () => {
        try {
          await makeBase()._request('/files/x/download', { responseType })
          t.fail(`${responseType}: a 404 must reject`)
        } catch (err) {
          t.equal(err.status, 404, `${responseType}: status 404`)
          t.equal(err.message, 'File not found', `${responseType}: server message`)
        }
      }
    )
  }
  t.end()
})

test('responseType is not sent to fetch, and an unknown one is refused before any request', async (t) => {
  await withFetch(pdfResponse, async (fetch) => {
    await makeBase()._request('/x', { responseType: 'arrayBuffer' })
    t.equal('responseType' in fetch.firstCall.args[1], false, 'not a fetch init key')
    try {
      await makeBase()._request('/x', { responseType: 'stream' })
      t.fail('unknown type must throw')
    } catch (err) {
      t.match(err.message, /Unknown responseType/)
    }
    t.equal(fetch.callCount, 1, 'the refused call never fetched')
  })
  t.end()
})

test('identical concurrent binary GETs are NOT shared (each reads its own body); JSON GETs still are', async (t) => {
  await withFetch(pdfResponse, async (fetch) => {
    const svc = makeBase()
    const [a, b] = await Promise.all([
      svc._request('/files/x/download', { responseType: 'arrayBuffer' }),
      svc._request('/files/x/download', { responseType: 'arrayBuffer' })
    ])
    t.equal(fetch.callCount, 2, 'two round-trips')
    t.deepEqual(bytesOf(a), Array.from(PDF))
    t.deepEqual(bytesOf(b), Array.from(PDF))
  })
  await withFetch(() => jsonResponse({ ok: 1 }), async (fetch) => {
    const svc = makeBase()
    await Promise.all([svc._request('/y'), svc._request('/y')])
    t.equal(fetch.callCount, 1, 'JSON dedupe unchanged')
  })
  t.end()
})
