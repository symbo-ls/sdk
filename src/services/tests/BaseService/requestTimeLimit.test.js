import test from 'tape'
import http from 'node:http'
import sinon from 'sinon'
import * as entry from '../../../index.js'
import { BaseService, __inflightGetsForTests } from '../../BaseService.js'
import { WorkspaceProjectService } from '../../WorkspaceProjectService.js'

// A request whose connection died without a word waited for as long as the
// browser kept the line: the Save of a comment stayed "on its way", and every
// later identical read joined the same dead request. One time limit for each
// request ends it, with the code REQUEST_TIMEOUT.

const LIMIT = 150000

// Like fetch: never settles by itself, rejects when its signal is aborted.
const never = (signal) => new Promise((resolve, reject) => {
  const stop = () => reject(signal.reason)
  if (signal?.aborted) stop()
  else signal?.addEventListener('abort', stop, { once: true })
})

const withClock = async (respond, fn) => {
  const original = globalThis.fetch
  const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const stub = sinon.stub().callsFake(async (url, init = {}) => respond(url, init, stub.callCount))
  globalThis.fetch = stub
  try {
    await fn({ clock, stub })
  } finally {
    globalThis.fetch = original
    clock.restore()
    __inflightGetsForTests.clear()
  }
}

const makeBase = (options, Class = BaseService) => {
  const svc = new Class({ options })
  svc._apiUrl = 'https://api.test'
  svc._ready = true
  return svc
}

// The state of a call now: its error, its value, or 'waits'.
const watch = (promise) => {
  const seen = { state: 'waits' }
  promise.then(
    (value) => Object.assign(seen, { state: 'answered', value }),
    (error) => Object.assign(seen, { state: 'failed', error })
  )
  return seen
}

const json = (payload, status = 200) => new Response(JSON.stringify(payload), { status })

test('a write without an answer ends at the limit, with an own code and one fetch', async (t) => {
  await withClock((url, init) => never(init.signal), async ({ clock, stub }) => {
    const seen = watch(makeBase()._request('/comments', { method: 'POST', body: '{"a":1}' }))
    await clock.tickAsync(LIMIT - 1)
    t.equal(seen.state, 'waits', 'not before the limit')
    await clock.tickAsync(1)
    t.equal(seen.state, 'failed')
    t.equal(seen.error?.code, 'REQUEST_TIMEOUT')
    t.equal(seen.error?.status, undefined, 'no HTTP status: the server said nothing')
    t.match(String(seen.error?.message), /150 seconds.*may still be saved/, 'a write names the open end')
    await clock.tickAsync(LIMIT)
    t.equal(stub.callCount, 1, 'never sent again')
    t.ok(stub.firstCall.args[1].signal?.aborted, 'the connection is given back')
  })
  t.end()
})

test('a read without an answer ends too, is not asked again, and does not speak of saving', async (t) => {
  await withClock((url, init) => never(init.signal), async ({ clock, stub }) => {
    const seen = watch(makeBase()._request('/comments'))
    await clock.tickAsync(LIMIT)
    t.equal(seen.error?.code, 'REQUEST_TIMEOUT')
    t.doesNotMatch(String(seen.error?.message), /saved/)
    await clock.tickAsync(LIMIT)
    t.equal(stub.callCount, 1)
  })
  t.end()
})

test('a dead read does not hold later identical reads', async (t) => {
  await withClock((url, init, n) => (n === 1 ? never(init.signal) : json({ n })), async ({ clock }) => {
    const base = makeBase()
    const first = watch(base._request('/comments'))
    const joined = watch(base._request('/comments'))
    await clock.tickAsync(LIMIT)
    t.equal(first.error?.code, 'REQUEST_TIMEOUT')
    t.equal(joined.error?.code, 'REQUEST_TIMEOUT', 'who shares the request shares its end')
    const later = watch(base._request('/comments'))
    await clock.tickAsync(0)
    t.deepEqual(later.value, { n: 2 }, 'the next read is a new request')
  })
  t.end()
})

test('an answer in time is as before, and leaves no timer', async (t) => {
  await withClock(() => json({ ok: 1 }), async ({ clock }) => {
    t.deepEqual(await makeBase()._request('/x', { method: 'POST', body: '{}' }), { ok: 1 })
    t.deepEqual(await makeBase()._requestExternal('https://api.test/y'), { ok: 1 })
    t.equal(clock.countTimers(), 0)
  })
  await withClock(() => json({ message: 'no' }, 409), async ({ clock }) => {
    const seen = watch(makeBase()._request('/x', { method: 'POST', body: '{}' }))
    await clock.tickAsync(0)
    t.equal(seen.error?.status, 409)
    t.equal(clock.countTimers(), 0, 'nor does a refusal')
  })
  t.end()
})

test('a body that stops in the middle ends at the limit, counted from its start', async (t) => {
  const stuck = (url, init) => {
    const body = new ReadableStream({
      start (c) {
        c.enqueue(new TextEncoder().encode('{"a":'))
        init.signal?.addEventListener('abort', () => c.error(init.signal.reason), { once: true })
      }
    })
    return new Promise((resolve) => setTimeout(() => resolve(new Response(body)), 100000))
  }
  for (const [name, call] of [
    ['_request', (b) => b._request('/x')],
    ['_requestExternal', (b) => b._requestExternal('https://api.test/x')]
  ]) {
    await withClock(stuck, async ({ clock }) => {
      const seen = watch(call(makeBase()))
      await clock.tickAsync(100000 + LIMIT - 1)
      t.equal(seen.state, 'waits', `${name}: the head came, the count starts again`)
      await clock.tickAsync(1)
      t.equal(seen.error?.code, 'REQUEST_TIMEOUT', name)
    })
  }
  t.end()
})

// A head at once, and then a body that never comes.
const headOnly = (status) => (url, init) => new Response(new ReadableStream({
  start (c) { init.signal?.addEventListener('abort', () => c.error(init.signal.reason), { once: true }) }
}), { status })

test('a refusal whose body never comes keeps its status: the server did answer', async (t) => {
  for (const [name, call] of [
    ['_request', (b) => b._request('/x', { method: 'POST', body: '{}' })],
    ['_requestExternal', (b) => b._requestExternal('https://api.test/x', { method: 'POST', body: '{}' })]
  ]) {
    await withClock(headOnly(500), async ({ clock }) => {
      const seen = watch(call(makeBase()))
      await clock.tickAsync(LIMIT)
      t.equal(seen.error?.status, 500, name)
      t.equal(seen.error?.code, undefined, name)
    })
  }
  t.end()
})

test('a file or a Response in the hands of the caller has no limit after its head', async (t) => {
  for (const responseType of ['response', 'blob', 'arrayBuffer']) {
    await withClock(() => new Response('bytes'), async ({ clock, stub }) => {
      const seen = watch(makeBase()._request('/f', { responseType }))
      await clock.tickAsync(LIMIT * 2)
      t.equal(seen.state, 'answered', responseType)
      t.notOk(stub.firstCall.args[1].signal?.aborted, `${responseType}: its body stays readable`)
      t.equal(clock.countTimers(), 0)
    })
  }
  t.end()
})

test('the signal of the caller still ends the request, before the head and in the body', async (t) => {
  await withClock((url, init) => never(init.signal), async ({ clock }) => {
    const mine = new AbortController()
    const seen = watch(makeBase()._request('/x', { signal: mine.signal }))
    await clock.tickAsync(10)
    mine.abort()
    await clock.tickAsync(0)
    t.equal(seen.state, 'failed')
    t.notEqual(seen.error?.code, 'REQUEST_TIMEOUT', 'a cancel is not a time limit')
    t.equal(clock.countTimers(), 0)
  })
  await withClock(() => new Response('bytes'), async ({ stub }) => {
    const mine = new AbortController()
    await makeBase()._request('/f', { responseType: 'response', signal: mine.signal })
    mine.abort()
    t.ok(stub.firstCall.args[1].signal.aborted, 'a download can be stopped after its head')
  })
  await withClock(() => json({}), async ({ stub }) => {
    const mine = new AbortController()
    await makeBase()._request('/x', { signal: mine.signal })
    await makeBase()._requestExternal('https://api.test/x', { signal: mine.signal })
    mine.abort()
    t.deepEqual(stub.args.map(([, init]) => init.signal.aborted), [false, false], 'a finished request lets go of the signal')
  })
  await withClock((url, init) => never(init.signal), async ({ clock }) => {
    const seen = watch(makeBase()._request('/x', { signal: AbortSignal.abort() }))
    await clock.tickAsync(0)
    t.equal(seen.state, 'failed', 'a signal that is over already')
  })
  t.end()
})

test('a large body has more time to go up: one second for each 32 KB', async (t) => {
  const kb = 1024
  const file = new FormData()
  file.append('file', new Blob([new Uint8Array(320 * kb)]))
  for (const [name, body, more] of [
    ['text', 'x'.repeat(320 * kb), 10240],
    ['form', file, 10240],
    ['bytes', new Uint8Array(32 * kb), 1024]
  ]) {
    await withClock((url, init) => never(init.signal), async ({ clock }) => {
      const seen = watch(makeBase()._request('/up', { method: 'POST', body }))
      await clock.tickAsync(LIMIT + more - 1)
      t.equal(seen.state, 'waits', name)
      await clock.tickAsync(1)
      t.equal(seen.error?.code, 'REQUEST_TIMEOUT', name)
    })
  }
  await withClock((url, init) => never(init.signal), async ({ clock }) => {
    const seen = watch(makeBase()._request('/up', { method: 'POST', body: new ReadableStream(), duplex: 'half' }))
    await clock.tickAsync(LIMIT * 20)
    t.equal(seen.state, 'waits', 'a stream has no size, so no limit')
  })
  t.end()
})

test('the limit comes from the call, then from the SDK option `timeout`', async (t) => {
  for (const [name, options, timeoutMs, ends] of [
    ['option of the SDK', { timeout: 5000 }, undefined, 5000],
    ['the call wins', { timeout: 5000 }, 7000, 7000],
    ['0 = no limit', { timeout: 0 }, undefined, null],
    ['Infinity = no limit', {}, Infinity, null],
    ['longer than a timer can count = no limit', {}, 2 ** 31, null]
  ]) {
    await withClock((url, init) => never(init.signal), async ({ clock, stub }) => {
      const seen = watch(makeBase(options)._request('/x', { method: 'POST', body: '{}', ...(timeoutMs === undefined ? {} : { timeoutMs }) }))
      await clock.tickAsync(ends ? ends - 1 : LIMIT * 3)
      t.equal(seen.state, 'waits', name)
      t.notOk('timeoutMs' in stub.firstCall.args[1], 'fetch does not get the option')
      if (!ends) return
      await clock.tickAsync(1)
      t.equal(seen.error?.code, 'REQUEST_TIMEOUT', name)
      t.match(String(seen.error?.message), new RegExp(`${ends / 1000} seconds`), 'the message names the real time')
    })
  }
  t.equal(new entry.SDK({ apiUrl: 'https://api.test' })._options.timeout, LIMIT, 'the default of the SDK')
  t.end()
})

test('_requestExternal has the same limit', async (t) => {
  await withClock((url, init) => never(init.signal), async ({ clock, stub }) => {
    const seen = watch(makeBase()._requestExternal('https://api.test/x', { method: 'POST', body: { a: 1 }, timeoutMs: 9000 }))
    await clock.tickAsync(8999)
    t.equal(seen.state, 'waits')
    await clock.tickAsync(1)
    t.equal(seen.error?.code, 'REQUEST_TIMEOUT')
    t.match(String(seen.error?.message), /may still be saved/)
    t.equal(stub.callCount, 1)
    t.notOk('timeoutMs' in stub.firstCall.args[1])
  })
  t.end()
})

test('an end at the limit is tracked once', async (t) => {
  for (const respond of [(url, init) => never(init.signal), headOnly(200)]) {
    await withClock(respond, async ({ clock }) => {
      const base = makeBase()
      base._trackServiceError = sinon.spy()
      watch(base._request('/x', { methodName: 'm' }))
      await clock.tickAsync(LIMIT)
      t.equal(base._trackServiceError.callCount, 1)
      t.equal(base._trackServiceError.firstCall?.args[0].code, 'REQUEST_TIMEOUT')
    })
  }
  t.end()
})

test('a file sent to or read from the storage has the limit', async (t) => {
  await withClock((url, init) => never(init.signal), async ({ clock }) => {
    const svc = makeBase({}, WorkspaceProjectService)
    svc._resolveAuthHeader = async () => null
    const up = watch(svc.storage.upload('b', new FormData()))
    const down = watch(svc.storage.download('b', 'p'))
    await clock.tickAsync(LIMIT - 1)
    t.deepEqual([up.state, down.state], ['waits', 'waits'])
    await clock.tickAsync(1)
    t.deepEqual([up.error?.code, down.error?.code], ['REQUEST_TIMEOUT', 'REQUEST_TIMEOUT'])
  })
  await withClock((url, init) => new Promise((resolve) => setTimeout(() => resolve(headOnly(200)(url, init)), 100000)), async ({ clock }) => {
    const svc = makeBase({}, WorkspaceProjectService)
    svc._resolveAuthHeader = async () => null
    const up = watch(svc.storage.upload('b', new FormData()))
    const down = watch(svc.storage.download('b', 'p'))
    await clock.tickAsync(100000 + LIMIT - 1)
    t.deepEqual([up.state, down.state], ['waits', 'waits'], 'the count starts again at the head')
    await clock.tickAsync(1)
    t.deepEqual([up.error?.code, down.error?.code], ['REQUEST_TIMEOUT', 'REQUEST_TIMEOUT'], 'a cut body is no good answer')
  })
  t.end()
})

test('with a real server that never answers', async (t) => {
  const server = http.createServer((req) => setTimeout(() => req.destroy(), 2000).unref())
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const base = makeBase()
    base._apiUrl = `http://127.0.0.1:${server.address().port}`
    const began = Date.now()
    const error = await base._request('/x', { method: 'POST', body: '{}', timeoutMs: 200 }).catch((e) => e)
    t.equal(error.code, 'REQUEST_TIMEOUT')
    t.ok(Date.now() - began < 1900)
  } finally {
    server.closeAllConnections()
    server.close()
  }
  t.end()
})

test('isRequestTimeout finds the code in a wrapped error', async (t) => {
  const { isRequestTimeout } = entry
  const inner = Object.assign(new Error('x'), { code: 'REQUEST_TIMEOUT' })
  t.ok(isRequestTimeout(inner))
  t.ok(isRequestTimeout(new Error('Failed to save', { cause: new Error('y', { cause: inner }) })))
  const ring = new Error('ring')
  ring.cause = ring
  for (const other of [null, undefined, 'REQUEST_TIMEOUT', ring, new Error('x', { cause: { code: 'NETWORK_UNREACHABLE' } })]) {
    t.equal(isRequestTimeout(other), false)
  }
  t.end()
})
