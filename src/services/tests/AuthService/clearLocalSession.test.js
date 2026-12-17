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

test('clearLocalSession — SIGNED_OUT exactly once per clear; a second call is harmless and makes no network call', async t => {
  await withTabStorage(async () => {
    await withNoNetwork(async (calls) => {
      const { svc, tm } = makeService()
      const events = []
      const off = svc.onAuthStateChange((event) => events.push(event))
      const count = () => events.filter(e => e === 'SIGNED_OUT').length
      svc.clearLocalSession()
      t.equal(count(), 1, 'first clear: exactly one SIGNED_OUT')
      svc.clearLocalSession()
      t.equal(count(), 2, 'second clear: exactly one more SIGNED_OUT')
      t.deepEqual(events.filter(e => e !== 'INITIAL_SESSION' && e !== 'SIGNED_OUT'), [], 'no other event')
      t.deepEqual(calls, [], 'no network call')
      t.equal(tm.tokens.accessToken, null, 'still signed out')
      off()
    })
  })
  t.end()
})

// ── A logout() whose request is still out when the caller clears locally ──
// The caller stops waiting for POST /core/auth/logout and calls
// clearLocalSession(). The request keeps running (its revoke is what stops the
// copies other tabs hold). When it settles, the sign-out is already done
// locally: no second clear, no second SIGNED_OUT, and above all no clear of a
// session signed in since then.

// A fetch whose answer the test releases by hand.
const withDeferredFetch = async (fn) => {
  const original = globalThis.fetch
  const calls = []
  const pending = []
  globalThis.fetch = (url, init = {}) => {
    calls.push({ url: String(url), init })
    return new Promise((resolve, reject) => pending.push({ resolve, reject }))
  }
  try {
    await fn({ calls, answer: (res) => pending.shift().resolve(res), fail: (err) => pending.shift().reject(err) })
  } finally {
    globalThis.fetch = original
  }
}

const until = async (cond, max = 200) => {
  for (let i = 0; i < max && !cond(); i++) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

const logoutOk = () => ({ ok: true, status: 200, statusText: 'OK', json: async () => ({ success: true }) })

test('logout() settling after clearLocalSession(): the request still revokes, SIGNED_OUT stays at one', async t => {
  await withTabStorage(async () => {
    await withDeferredFetch(async ({ calls, answer }) => {
      const { svc, tm } = makeService()
      const events = []
      const off = svc.onAuthStateChange((event) => events.push(event))
      const pending = svc.logout().catch((e) => e)
      await until(() => calls.length === 1)
      t.equal(calls.length, 1, 'the logout request is out')
      t.ok(calls[0].url.endsWith('/core/auth/logout'), 'it is POST /core/auth/logout')
      t.equal(JSON.parse(calls[0].init.body).refreshToken, 'fixture-refresh-1', 'it carries the refresh token to revoke')
      svc.clearLocalSession()
      t.equal(tm.tokens.accessToken, null, 'signed out locally at once')
      answer(logoutOk())
      await pending
      t.equal(events.filter(e => e === 'SIGNED_OUT').length, 1, 'exactly one SIGNED_OUT for the one sign-out')
      t.equal(calls.length, 1, 'no second request')
      off()
    })
  })
  t.end()
})

test('logout() failing after clearLocalSession(): SIGNED_OUT stays at one, the error still reaches the caller', async t => {
  await withTabStorage(async () => {
    await withDeferredFetch(async ({ calls, fail }) => {
      const { svc } = makeService()
      let signedOut = 0
      const off = svc.onAuthStateChange((event) => { if (event === 'SIGNED_OUT') signedOut++ })
      const pending = svc.logout().then(() => null, (e) => e)
      await until(() => calls.length === 1)
      svc.clearLocalSession()
      fail(new TypeError('Failed to fetch'))
      const err = await pending
      t.ok(err && /Logout failed/.test(err.message), 'logout() still rejects with Logout failed')
      t.equal(signedOut, 1, 'exactly one SIGNED_OUT for the one sign-out')
      off()
    })
  })
  t.end()
})

test('a sign-in made after clearLocalSession() survives the late logout() answer', async t => {
  await withTabStorage(async () => {
    await withDeferredFetch(async ({ calls, answer }) => {
      const { svc, tm } = makeService()
      const pending = svc.logout().catch((e) => e)
      await until(() => calls.length === 1)
      svc.clearLocalSession()
      tm.setTokens({ access_token: 'fixture-access-new', refresh_token: 'fixture-refresh-new', expires_in: 3600 })
      svc._currentUser = { id: 'fixture-user-new' }
      answer(logoutOk())
      await pending
      t.equal(tm.tokens.accessToken, 'fixture-access-new', 'the new session stays in memory')
      t.equal(tm.storage.getItem('symbols_refresh_token'), 'fixture-refresh-new', 'and in storage')
      t.deepEqual(svc._currentUser, { id: 'fixture-user-new' }, 'the new session user stays')
    })
  })
  t.end()
})

// The fence is per CALL (a count taken when each logout() starts), never a
// time window: a logout() that starts AFTER the new sign-in is a new sign-out
// of the new session, so it clears it and emits its own SIGNED_OUT, even while
// the older logout() is still out.
test('CONTROL — a logout() that starts after the new sign-in clears that session, one SIGNED_OUT', async t => {
  await withTabStorage(async () => {
    await withDeferredFetch(async ({ calls, answer }) => {
      const { svc, tm } = makeService()
      let signedOut = 0
      const off = svc.onAuthStateChange((event) => { if (event === 'SIGNED_OUT') signedOut++ })
      const first = svc.logout().catch((e) => e)
      await until(() => calls.length === 1)
      svc.clearLocalSession()
      t.equal(signedOut, 1, 'the local clear: one SIGNED_OUT')
      tm.setTokens({ access_token: 'fixture-access-new', refresh_token: 'fixture-refresh-new', expires_in: 3600 })
      svc._currentUser = { id: 'fixture-user-new' }

      const second = svc.logout().catch((e) => e)
      await until(() => calls.length === 2)
      t.equal(calls.length, 2, 'the second logout request is out')
      t.equal(JSON.parse(calls[1].init.body).refreshToken, 'fixture-refresh-new', 'it revokes the NEW session')

      answer(logoutOk())
      await first
      t.equal(tm.tokens.accessToken, 'fixture-access-new', 'the first logout settling leaves the new session')
      t.equal(signedOut, 1, 'and emits nothing')

      answer(logoutOk())
      await second
      t.equal(tm.tokens.accessToken, null, 'the second logout clears the new session')
      t.equal(tm.storage.getItem('symbols_refresh_token'), null, 'its refresh token is gone from storage')
      t.equal(svc._currentUser, null, 'its session user is dropped')
      t.equal(signedOut, 2, 'exactly one SIGNED_OUT for the second sign-out')
      off()
    })
  })
  t.end()
})

test('CONTROL — logout() with no local clear in between still clears and emits once', async t => {
  await withTabStorage(async () => {
    await withDeferredFetch(async ({ calls, answer }) => {
      const { svc, tm } = makeService()
      let signedOut = 0
      const off = svc.onAuthStateChange((event) => { if (event === 'SIGNED_OUT') signedOut++ })
      const pending = svc.logout()
      await until(() => calls.length === 1)
      answer(logoutOk())
      await pending
      t.equal(tm.tokens.accessToken, null, 'cleared')
      t.equal(tm.storage.getItem('symbols_refresh_token'), null, 'refresh token gone from storage')
      t.equal(signedOut, 1, 'exactly one SIGNED_OUT')
      off()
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
