// R103 MED-2 — createCrossAppAuth().hydrateAuthFromIframeBridge() writes an
// access-token COPY (symbols_bridge_access_token, symbols_bridge_expires_at)
// into localStorage beside the session. clearTokens() removed only the
// manager's own keys, so the bearer copy outlived logout() and
// clearLocalSession(), and a session-bridge responder on the origin still
// read it as a fallback. The writer's own key list (DEFAULT_TOKEN_KEYS) is
// the list checked here, so a key the helper adds later is checked too.
//
// Fixtures only: made-up token strings; window/localStorage are stand-ins put
// back after each test; fetch is a stub that answers OK for logout.
import test from 'tape'
import { TokenManager } from '../../../utils/TokenManager.js'
import { AuthService } from '../../AuthService.js'
import { DEFAULT_TOKEN_KEYS } from '../../../crossAppAuth.js'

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

// A browser-like page: window.localStorage / window.sessionStorage, and the
// bare `localStorage` global the bridge helper writes to.
const withBrowserStorage = async (fn) => {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const prevLocal = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const local = makeStore()
  const session = makeStore()
  Object.defineProperty(globalThis, 'window', {
    value: { localStorage: local, sessionStorage: session },
    configurable: true,
    writable: true
  })
  Object.defineProperty(globalThis, 'localStorage', { value: local, configurable: true, writable: true })
  try {
    await fn({ local })
  } finally {
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow)
    else delete globalThis.window
    if (prevLocal) Object.defineProperty(globalThis, 'localStorage', prevLocal)
    else delete globalThis.localStorage
  }
}

const makeManager = () => {
  const tm = new TokenManager({ apiUrl: 'http://api.fixture.test', storageType: 'localStorage' })
  tm.scheduleRefresh = () => {}
  return tm
}

// What the bridge helper leaves in localStorage after a handover.
const writeBridgeCopy = (local) => {
  local.setItem('symbols_bridge_access_token', 'fixture-bridge-copy')
  local.setItem('symbols_bridge_expires_at', String(Date.now() + 3600 * 1000))
}

test('clearTokens() removes the bridge access-token copy with the session', async t => {
  await withBrowserStorage(async ({ local }) => {
    const tm = makeManager()
    tm.setTokens({ access_token: 'fixture-access-1', refresh_token: 'fixture-refresh-1', expires_in: 3600 })
    writeBridgeCopy(local)
    t.equal(local.getItem('symbols_bridge_access_token'), 'fixture-bridge-copy', 'precondition: the copy is stored')
    tm.clearTokens()
    for (const key of DEFAULT_TOKEN_KEYS) {
      t.equal(local.getItem(key), null, `${key} removed`)
    }
    t.equal(local.getItem('symbols_refresh_token'), null, 'symbols_refresh_token removed')
  })
  t.end()
})

test('logout() and clearLocalSession() remove the bridge copy too', async t => {
  await withBrowserStorage(async ({ local }) => {
    const original = globalThis.fetch
    globalThis.fetch = async () => ({ ok: true, status: 200, statusText: 'OK', json: async () => ({ success: true }) })
    try {
      for (const how of ['logout', 'clearLocalSession']) {
        const svc = new AuthService()
        svc._requireReady = () => {}
        svc._apiUrl = 'http://api.fixture.test'
        const tm = makeManager()
        tm.setTokens({ access_token: 'fixture-access-1', refresh_token: 'fixture-refresh-1', expires_in: 3600 })
        svc._tokenManager = tm
        writeBridgeCopy(local)
        await svc[how]()
        t.equal(local.getItem('symbols_bridge_access_token'), null, `${how}(): symbols_bridge_access_token removed`)
        t.equal(local.getItem('symbols_bridge_expires_at'), null, `${how}(): symbols_bridge_expires_at removed`)
      }
    } finally {
      globalThis.fetch = original
    }
  })
  t.end()
})

test('CONTROL — clearTokens() leaves keys that are not the session alone', async t => {
  await withBrowserStorage(async ({ local }) => {
    const tm = makeManager()
    tm.setTokens({ access_token: 'fixture-access-1', refresh_token: 'fixture-refresh-1', expires_in: 3600 })
    local.setItem('plugin_auth_session', 'fixture-pending-sign-in')
    local.setItem('symbols_theme', 'dark')
    tm.clearTokens()
    t.equal(local.getItem('plugin_auth_session'), 'fixture-pending-sign-in', 'plugin_auth_session stays')
    t.equal(local.getItem('symbols_theme'), 'dark', 'an unrelated symbols_ key stays')
  })
  t.end()
})
