import test from 'tape'
import sinon from 'sinon'
import { BaseService } from '../../BaseService.js'

// `opts.refusedWaitsMs` of `_sseSubscribe`: a stream that the server REFUSES
// (any status that is not 200) is asked for again after the waits of the
// caller, and after the last one not again until the next page load. A lost
// network, and every caller without the option, keep the short waits.
//
// How the two differ in a browser: after a refusal `readyState` is CLOSED (2)
// when `error` fires, after a lost network it is CONNECTING (0). `close()` sets
// CLOSED too, so the fake below does the same: a helper that reads the state
// after its own `close()` takes every lost network for a refusal, and the
// cases with a lost network fail.

const CONNECTING = 0
const OPEN = 1
const CLOSED = 2
const MINUTE = 60 * 1000
const WAITS = [1, 2, 5, 15, 30].map((minutes) => minutes * MINUTE)

const sandbox = sinon.createSandbox()
const realEventSource = global.EventSource

class FakeEventSource {
  constructor (url) {
    this.url = url
    this.readyState = CONNECTING
    this._listeners = {}
    FakeEventSource.instances.push(this)
  }

  addEventListener (name, fn) {
    (this._listeners[name] = this._listeners[name] || []).push(fn)
  }

  _emit (name) {
    for (const fn of this._listeners[name] || []) fn({})
  }

  refuse () {
    this.readyState = CLOSED
    this._emit('error')
  }

  loseNetwork () {
    this.readyState = CONNECTING
    this._emit('error')
  }

  open () {
    this.readyState = OPEN
    this._emit('open')
  }

  close () {
    this.readyState = CLOSED
    this.closed = true
  }
}
FakeEventSource.instances = []

const last = () => FakeEventSource.instances[FakeEventSource.instances.length - 1]
const openings = () => FakeEventSource.instances.length

async function setup (opts, { random = 0 } = {}) {
  FakeEventSource.instances = []
  global.EventSource = FakeEventSource
  const clock = sandbox.useFakeTimers()
  sandbox.stub(Math, 'random').returns(random)
  const svc = new BaseService({})
  svc._apiUrl = 'https://api.test'
  const unsubscribe = svc._sseSubscribe('/storefront/ws1/events', {}, () => {}, { anonymous: true, ...opts })
  await clock.tickAsync(0)
  return { clock, unsubscribe }
}

function teardown (t) {
  sandbox.restore()
  global.EventSource = realEventSource
  t.end()
}

// The next opening comes at `ms` and not one millisecond before it.
async function opensAfter (t, clock, ms, name) {
  const before = openings()
  await clock.tickAsync(ms - 1)
  t.equal(openings(), before, `${name}: no opening before ${ms} ms`)
  await clock.tickAsync(1)
  t.equal(openings(), before + 1, `${name}: one opening at ${ms} ms`)
}

test('a refused line waits 1, 2, 5, 15 and 30 minutes, then it is not opened again', async (t) => {
  const { clock, unsubscribe } = await setup({ refusedWaitsMs: WAITS })
  t.equal(openings(), 1, 'the first opening')
  for (const [i, ms] of WAITS.entries()) {
    last().refuse()
    await opensAfter(t, clock, ms, `refusal ${i + 1}`)
  }
  last().refuse()
  await clock.tickAsync(24 * 60 * MINUTE)
  // Counted before the next check: a printed line can leave a write job on the fake clock.
  const timers = clock.countTimers()
  t.equal(openings(), 1 + WAITS.length, 'no opening in the next 24 hours')
  t.equal(timers, 0, 'no timer is left')
  unsubscribe()
  teardown(t)
})

test('a lost network keeps the short waits, also with the option', async (t) => {
  const { clock, unsubscribe } = await setup({ refusedWaitsMs: WAITS })
  for (const ms of [1000, 2000, 4000, 8000, 8000]) {
    last().loseNetwork()
    await opensAfter(t, clock, ms, 'lost network')
  }
  unsubscribe()
  teardown(t)
})

test('a line that opens starts both counts again', async (t) => {
  const { clock, unsubscribe } = await setup({ refusedWaitsMs: WAITS })
  last().refuse()
  await opensAfter(t, clock, WAITS[0], 'refusal 1')
  last().refuse()
  await opensAfter(t, clock, WAITS[1], 'refusal 2')
  last().loseNetwork()
  await opensAfter(t, clock, 1000, 'lost network 1')
  last().loseNetwork()
  await opensAfter(t, clock, 2000, 'lost network 2')
  last().open()
  // The server ends each line after 10 minutes: the browser says CONNECTING.
  last().loseNetwork()
  await opensAfter(t, clock, 1000, 'the end of an open line')
  last().refuse()
  await opensAfter(t, clock, WAITS[0], 'the first refusal after an open line')
  unsubscribe()
  teardown(t)
})

test('without the option a refused line keeps the short waits', async (t) => {
  const { clock, unsubscribe } = await setup({})
  for (const ms of [1000, 2000, 4000, 8000, 8000, 8000]) {
    last().refuse()
    await opensAfter(t, clock, ms, 'refused')
  }
  unsubscribe()
  teardown(t)
})

test('unsubscribe during a long wait ends it', async (t) => {
  const { clock, unsubscribe } = await setup({ refusedWaitsMs: WAITS })
  last().refuse()
  await clock.tickAsync(500)
  unsubscribe()
  await clock.tickAsync(24 * 60 * MINUTE)
  const timers = clock.countTimers()
  t.equal(openings(), 1, 'no opening after unsubscribe')
  t.equal(timers, 0, 'no timer is left')
  teardown(t)
})

test('lines that are refused together do not ask together: up to a fifth is added', async (t) => {
  const { clock, unsubscribe } = await setup({ refusedWaitsMs: WAITS }, { random: 0.999 })
  last().refuse()
  await clock.tickAsync(71 * 1000)
  t.equal(openings(), 1, 'no opening after 71 seconds')
  await clock.tickAsync(1000)
  t.equal(openings(), 2, 'one opening before 72 seconds are over')
  unsubscribe()
  teardown(t)
})

// Fires `error` once more on a line that has ended, and gives back what the
// listener threw (null: nothing).
function errorAgain (line) {
  try {
    line._emit('error')
    return null
  } catch (err) {
    return err
  }
}

for (const { road, opts, end, wait } of [
  { road: 'refused', opts: { refusedWaitsMs: WAITS }, end: 'refuse', wait: WAITS[0] },
  { road: 'lost network', opts: { refusedWaitsMs: WAITS }, end: 'loseNetwork', wait: 1000 },
  { road: 'refused, without the option', opts: {}, end: 'refuse', wait: 1000 }
]) {
  test(`only the line of now can start a wait (${road})`, async (t) => {
    const { clock, unsubscribe } = await setup(opts)
    const ended = last()
    ended[end]()
    const second = errorAgain(ended)
    const waits = clock.countTimers()
    t.equal(second, null, 'a second error of the ended line throws nothing')
    t.equal(waits, 1, 'one wait, not two')
    await opensAfter(t, clock, wait, road)

    const now = last()
    now.open()
    const late = errorAgain(ended)
    const waitsLater = clock.countTimers()
    t.equal(late, null, 'a late error of the ended line throws nothing')
    t.notOk(now.closed, 'the open line stays open')
    t.equal(waitsLater, 0, 'no wait starts beside an open line')
    unsubscribe()
    teardown(t)
  })
}
