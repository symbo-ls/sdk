import test from 'tape'
import { SDK } from '../../../index.js'

// R103: a session restore after a reload reads isAuthenticated() and the
// local session clear from the auth service first and the SDK root second;
// a declarative caller goes through sdk.execute('auth.session', op). All
// three forms must reach the same AuthService methods on a REAL SDK (no
// stub service), and none may touch the network.
//
// Fixtures only: made-up token strings. The TokenManager is the page-wide
// singleton, so the test puts back what it changed on it (the instance
// scheduleRefresh override) and leaves it signed out.

const signIn = (tm, tag) => {
  tm.setTokens({
    access_token: `fixture-access-${tag}`,
    refresh_token: `fixture-refresh-${tag}`,
    expires_in: 3600
  })
}

test('R103 — isAuthenticated + clearLocalSession reach the auth service, the SDK root and sdk.execute, with no network call', async t => {
  const sdk = new SDK({ apiUrl: 'http://api.fixture.test' })
  await sdk.initialize({})
  const auth = sdk.getService('auth')
  const tm = sdk._tokenManager

  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    throw new Error('no network in this test')
  }
  // No refresh timer on the shared singleton while the test holds tokens.
  tm.scheduleRefresh = () => {}
  let signedOut = 0
  const off = auth.onAuthStateChange((event) => { if (event === 'SIGNED_OUT') signedOut++ })

  try {
    // isAuthenticated: service, root, execute.
    signIn(tm, 'a')
    t.equal(auth.isAuthenticated(), true, 'auth service: isAuthenticated() true when signed in')
    t.equal(typeof sdk.isAuthenticated, 'function', 'SDK root has isAuthenticated()')
    t.equal(sdk.isAuthenticated(), true, 'SDK root: isAuthenticated() true')
    t.equal(sdk.execute('auth.session', 'isAuthenticated'), true, "sdk.execute('auth.session', 'isAuthenticated') true")

    // clearLocalSession through the auth service.
    t.equal(typeof auth.clearLocalSession, 'function', 'auth service has clearLocalSession()')
    auth.clearLocalSession()
    t.equal(tm.storage.getItem('symbols_access_token'), null, 'auth service clear: stored access token gone')
    t.equal(tm.storage.getItem('symbols_refresh_token'), null, 'auth service clear: stored refresh token gone')
    t.equal(sdk.isAuthenticated(), false, 'SDK root: isAuthenticated() false after the clear')
    t.equal(sdk.execute('auth.session', 'isAuthenticated'), false, "sdk.execute isAuthenticated false after the clear")

    // clearLocalSession through the SDK root.
    signIn(tm, 'b')
    t.equal(typeof sdk.clearLocalSession, 'function', 'SDK root has clearLocalSession()')
    sdk.clearLocalSession()
    t.equal(tm.storage.getItem('symbols_access_token'), null, 'root clear: stored access token gone')
    t.equal(tm.storage.getItem('symbols_refresh_token'), null, 'root clear: stored refresh token gone')

    // clearLocalSession through sdk.execute.
    signIn(tm, 'c')
    sdk.execute('auth.session', 'clearLocalSession')
    t.equal(tm.storage.getItem('symbols_access_token'), null, 'execute clear: stored access token gone')
    t.equal(tm.storage.getItem('symbols_refresh_token'), null, 'execute clear: stored refresh token gone')
    t.equal(auth.isAuthenticated(), false, 'auth service: signed out')

    t.equal(signedOut, 3, 'SIGNED_OUT emitted once per clear (3 forms)')
    t.deepEqual(calls, [], 'no network call in any form')
  } finally {
    off()
    tm.clearTokens()
    delete tm.scheduleRefresh
    globalThis.fetch = originalFetch
  }
  t.end()
})

test('R103 — the auth.session route keeps its list/subscribe ops and adds the two local ops', t => {
  const sdk = new SDK({ apiUrl: 'http://api.fixture.test' })
  const route = sdk.execute.getRoute('auth.session')
  t.equal(route?.service, 'auth', 'auth.session routes to the auth service')
  t.equal(route?.methods?.list, 'getSession', 'list -> getSession (unchanged)')
  t.equal(route?.methods?.subscribe, 'onAuthStateChange', 'subscribe -> onAuthStateChange (unchanged)')
  t.equal(route?.methods?.isAuthenticated, 'isAuthenticated', 'isAuthenticated -> isAuthenticated')
  t.equal(route?.methods?.clearLocalSession, 'clearLocalSession', 'clearLocalSession -> clearLocalSession')
  t.end()
})
