// R103 — a public AuthService.clearLocalSession(): the local half of
// logout(), with NO server call. A sign-out waits a bounded time for
// POST /core/auth/logout; when that request hangs past the wait, the tab
// must still drop its session, or a reload restores it from storage.
// destroy() is no substitute: it stops the refresh timer and leaves the
// stored tokens in place.
//
// Fixtures only: every token is a made-up string. globalThis.fetch is
// replaced by a recorder that refuses every call, so any network attempt
// shows up as a recorded call AND a failure.
import test from 'tape'
import { AuthService } from '../../AuthService.js'
import { TokenManager } from '../../../utils/TokenManager.js'

const STORAGE_KEYS = [
  'symbols_access_token',
  'symbols_refresh_token',
  'symbols_expires_at',
  'symbols_expires_in',
  'symbols_session_source'
]

const makeStore = () => {
  const d = new Map()
  return {
    getItem: k => (d.has(k) ? d.get(k) : null),
    setItem: (k, v) => d.set(k, String(v)),
    removeItem: k => d.delete(k),
    clear: () => d.clear(),
    key: i => [...d.keys()][i] ?? null,
    get length () { return d.size }
  }
}

const makeService = () => {
  const svc = new AuthService()
  svc._requireReady = () => {}
  svc._apiUrl = 'http://api.fixture.test'
  const tm = new TokenManager({ storageType: 'memory', apiUrl: 'http://api.fixture.test' })
  // No refresh timer: nothing may refresh (a network call) behind the test.
  tm.scheduleRefresh = () => {}
  tm.setTokens({ access_token: 'fixture-access-1', refresh_token: 'fixture-refresh-1', expires_in: 3600 })
  svc._tokenManager = tm
  return { svc, tm }
}

const withNoNetwork = async (fn) => {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    throw new Error('no network in this test')
  }
  try {
    await fn(calls)
  } finally {
    globalThis.fetch = original
  }
}

// The app-scope key lives in the tab's sessionStorage (AuthService reads
// globalThis.sessionStorage); Node has none, so a stand-in is installed and
// the original descriptor (if any) is put back.
const withTabStorage = async (fn) => {
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  const store = makeStore()
  Object.defineProperty(globalThis, 'sessionStorage', {
    value: store,
    configurable: true,
    writable: true,
    enumerable: true
  })
  try {
    await fn(store)
  } finally {
    if (prev) Object.defineProperty(globalThis, 'sessionStorage', prev)
    else delete globalThis.sessionStorage
  }
}

test('clearLocalSession — removes the stored tokens, forgets the app scope, emits SIGNED_OUT, no network call', async t => {
  await withTabStorage(async (tab) => {
    await withNoNetwork(async (calls) => {
      const { svc, tm } = makeService()
      tab.setItem('symbols_app_scope', JSON.stringify({ app: 'fixture/app', scope: ['read'] }))
      tm.setPersonaToken('fixture-persona-1')
      svc._currentUser = { id: 'fixture-user-1' }
      const events = []
      const off = svc.onAuthStateChange((event, session) => events.push({ event, session }))

      t.equal(tm.storage.getItem('symbols_access_token'), 'fixture-access-1', 'precondition: access token stored')
      t.equal(tm.storage.getItem('symbols_refresh_token'), 'fixture-refresh-1', 'precondition: refresh token stored')
      t.equal(tm.storage.getItem('symbols_session_source'), 'own', 'precondition: session source stored')
      t.ok(svc.isAuthenticated(), 'precondition: signed in')

      const out = svc.clearLocalSession()

      t.notOk(out && typeof out.then === 'function', 'synchronous: nothing to wait for')
      t.deepEqual(calls, [], 'no network call')
      t.equal(tm.tokens.accessToken, null, 'access token gone from memory')
      t.equal(tm.getRefreshToken(), null, 'refresh token gone from memory')
      for (const key of STORAGE_KEYS) {
        t.equal(tm.storage.getItem(key), null, `${key} gone from storage`)
      }
      t.equal(tm.getPersonaToken(), null, 'persona overlay dropped with the session')
      t.equal(tm.getAccessToken(), null, 'no credential is left to send')
      t.equal(tab.getItem('symbols_app_scope'), null, 'app-scope session key removed')
      t.equal(svc._currentUser, null, 'session user dropped')
      t.notOk(svc.isAuthenticated(), 'isAuthenticated() answers false')
      t.equal(svc.getSession(), null, 'getSession() answers null')

      const signedOut = events.filter(e => e.event === 'SIGNED_OUT')
      t.equal(signedOut.length, 1, 'SIGNED_OUT emitted once')
      t.equal(signedOut[0]?.session, null, 'SIGNED_OUT carries no session')
      off()
    })
  })
  t.end()
})

test('clearLocalSession — a second call is harmless and still makes no network call', async t => {
  await withTabStorage(async () => {
    await withNoNetwork(async (calls) => {
      const { svc, tm } = makeService()
      svc.clearLocalSession()
      svc.clearLocalSession()
      t.deepEqual(calls, [], 'no network call')
      t.equal(tm.tokens.accessToken, null, 'still signed out')
    })
  })
  t.end()
})

test('clearLocalSession — no TokenManager yet: no throw, SIGNED_OUT still emitted', async t => {
  await withNoNetwork(async (calls) => {
    const svc = new AuthService()
    let signedOut = 0
    svc._emitAuth = (event) => { if (event === 'SIGNED_OUT') signedOut++ }
    t.doesNotThrow(() => svc.clearLocalSession(), 'no throw without a TokenManager')
    t.equal(signedOut, 1, 'SIGNED_OUT emitted once')
    t.deepEqual(calls, [], 'no network call')
  })
  t.end()
})
