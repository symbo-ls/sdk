// R103 MED-1 — a refresh or a session re-ask that is IN FLIGHT when the
// session is cleared (sign-out, clearLocalSession) must not write tokens back
// when its answer arrives. Before the fence, _rotateWith() called setTokens()
// on the late answer: storage held a live session again while the UI showed
// "signed out", and a reload restored it. The re-ask path (_reacquire ->
// adoptAccessToken) had the same gap. A late REFUSAL must not clear a session
// that started after the clear either.
//
// Fixtures only: made-up token strings. fetch is a stub whose answer the test
// releases by hand (nothing leaves the process); no refresh timer runs
// (scheduleRefresh is stubbed on each instance).
import test from 'tape'
import { TokenManager } from '../../../utils/TokenManager.js'

const STORAGE_KEYS = [
  'symbols_access_token',
  'symbols_refresh_token',
  'symbols_expires_at',
  'symbols_expires_in',
  'symbols_session_source'
]

const makeManager = () => {
  const tm = new TokenManager({ storageType: 'memory', apiUrl: 'http://api.fixture.test' })
  tm.scheduleRefresh = () => {}
  return tm
}

// Let pending promise callbacks run until `cond()` holds (bounded).
const until = async (cond, max = 200) => {
  for (let i = 0; i < max && !cond(); i++) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

// A fetch whose answer the test releases by hand.
const withDeferredFetch = async (fn) => {
  const original = globalThis.fetch
  const calls = []
  const pending = []
  globalThis.fetch = (url, init = {}) => {
    calls.push({ url: String(url), init })
    return new Promise((resolve) => pending.push(resolve))
  }
  try {
    await fn({ calls, answer: (res) => pending.shift()(res) })
  } finally {
    globalThis.fetch = original
  }
}

const okPair = (tag) => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  json: async () => ({
    success: true,
    data: {
      tokens: {
        accessToken: `fixture-access-${tag}`,
        refreshToken: `fixture-refresh-${tag}`,
        accessTokenExp: { expiresIn: 3600 }
      }
    }
  })
})

const refused = () => ({
  ok: false,
  status: 401,
  statusText: 'Unauthorized',
  json: async () => ({ message: 'fixture refusal', reason: 'revoked' })
})

const signedOut = (t, tm, label) => {
  t.equal(tm.tokens.accessToken, null, `${label}: no access token in memory`)
  t.equal(tm.getRefreshToken(), null, `${label}: no refresh token in memory`)
  for (const key of STORAGE_KEYS) {
    t.equal(tm.storage.getItem(key), null, `${label}: ${key} not written back`)
  }
}

test('a refresh answer that arrives after clearTokens() is dropped: nothing is written back', async t => {
  const tm = makeManager()
  tm.setTokens({ access_token: 'fixture-access-1', refresh_token: 'fixture-refresh-1', expires_in: 3600 })
  await withDeferredFetch(async ({ calls, answer }) => {
    const pending = tm.refreshTokens().catch((e) => e)
    await until(() => calls.length === 1)
    t.equal(calls.length, 1, 'the refresh request is in flight')
    tm.clearTokens()
    answer(okPair('2'))
    await pending
  })
  signedOut(t, tm, 'after the late answer')
  t.notOk(tm.hasTokens(), 'still signed out')
  t.end()
})

test('ensureValidToken(): a refresh in flight when the session is cleared answers no token', async t => {
  const tm = makeManager()
  // 30 s left: inside the 60 s refresh buffer, so the call refreshes first.
  tm.setTokens({ access_token: 'fixture-access-1', refresh_token: 'fixture-refresh-1', expires_in: 30 })
  let out
  await withDeferredFetch(async ({ calls, answer }) => {
    const pending = tm.ensureValidToken().catch((e) => e)
    await until(() => calls.length === 1)
    t.equal(calls.length, 1, 'the refresh request is in flight')
    tm.clearTokens()
    answer(okPair('2'))
    out = await pending
  })
  t.equal(out, null, 'no token for a cleared session')
  signedOut(t, tm, 'after the late answer')
  t.end()
})

test('a late refusal does not clear a session that started after the clear', async t => {
  const tm = makeManager()
  tm.setTokens({ access_token: 'fixture-access-1', refresh_token: 'fixture-refresh-1', expires_in: 30 })
  let out
  await withDeferredFetch(async ({ calls, answer }) => {
    const pending = tm.ensureValidToken().catch((e) => e)
    await until(() => calls.length === 1)
    tm.clearTokens()
    tm.setTokens({ access_token: 'fixture-access-new', refresh_token: 'fixture-refresh-new', expires_in: 3600 })
    answer(refused())
    out = await pending
    t.equal(calls.length, 1, 'no second request')
  })
  t.equal(out, 'fixture-access-new', 'the caller gets the new session token')
  t.equal(tm.tokens.accessToken, 'fixture-access-new', 'the new session stays in memory')
  t.equal(tm.getRefreshToken(), 'fixture-refresh-new', 'its refresh token stays')
  t.equal(tm.storage.getItem('symbols_refresh_token'), 'fixture-refresh-new', 'its refresh token stays in storage')
  t.end()
})

test('a session re-ask answer that arrives after clearTokens() is not adopted', async t => {
  const tm = makeManager()
  t.ok(tm.adoptAccessToken({ access_token: 'fixture-bridge-1', expires_in: 3600 }), 'precondition: an access-only session')
  let release = null
  tm.setSessionReacquirer(() => new Promise((resolve) => { release = resolve }))
  let token
  await withDeferredFetch(async ({ calls }) => {
    const pending = tm.reacquireSession()
    await until(() => typeof release === 'function')
    t.equal(typeof release, 'function', 'the re-ask is in flight')
    tm.clearTokens()
    release({ access_token: 'fixture-bridge-2', expires_in: 3600 })
    token = await pending
    t.deepEqual(calls, [], 'no network call')
  })
  t.equal(token, null, 'no token for a cleared session')
  signedOut(t, tm, 'after the late re-ask answer')
  t.end()
})

test('CONTROL — a refresh with no clear still stores the new pair', async t => {
  const tm = makeManager()
  tm.setTokens({ access_token: 'fixture-access-1', refresh_token: 'fixture-refresh-1', expires_in: 3600 })
  await withDeferredFetch(async ({ calls, answer }) => {
    const pending = tm.refreshTokens()
    await until(() => calls.length === 1)
    answer(okPair('2'))
    await pending
  })
  t.equal(tm.tokens.accessToken, 'fixture-access-2', 'new access token in memory')
  t.equal(tm.storage.getItem('symbols_refresh_token'), 'fixture-refresh-2', 'new refresh token in storage')
  t.end()
})

test('CONTROL — a re-ask with no clear still adopts the answer', async t => {
  const tm = makeManager()
  tm.adoptAccessToken({ access_token: 'fixture-bridge-1', expires_in: 3600 })
  tm.setSessionReacquirer(async () => ({ access_token: 'fixture-bridge-2', expires_in: 3600 }))
  const token = await tm.reacquireSession()
  t.equal(token, 'fixture-bridge-2', 'the answer is adopted')
  t.equal(tm.storage.getItem('symbols_access_token'), 'fixture-bridge-2', 'and stored')
  t.end()
})
