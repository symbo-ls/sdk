import test from 'tape'
import sinon from 'sinon'
import { StorefrontService } from '../../StorefrontService.js'
import { PartyPortalService } from '../../PartyPortalService.js'

// A storefront-customer token leaves the SDK in ONE Authorization header.
// fetch rejects a header value with a control character (CR, LF, NUL) or a
// byte outside Latin-1, and its TypeError quotes the value; the SDK wraps that
// message ("Request failed: ...") into the thrown error and the error tracking.
// So the SDK accepts only a non-empty run of visible ASCII (a JWT / base64url
// token) and refuses anything else BEFORE a request is built, with a fixed
// message that never carries the value. A missing token keeps its old meaning
// (no header) where the token is optional.

const sandbox = sinon.createSandbox()
const WS = '6aee1fc92f79c854c992389c'
const TOK = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc-_DEF09'
const FIXED = 'customerToken must be a token string'

const BAD = [
  ['CR LF (a header split try)', 'tok\r\nX-Evil: 1'],
  ['LF', 'tok\nrest'],
  ['NUL', 'tok\u0000rest'],
  ['a space inside', 'tok rest'],
  ['whitespace only', ' \t '],
  ['non-ASCII', 'tök'],
  ['a number', 42],
  ['an object', { token: TOK }],
  ['an array', [TOK]]
]

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const real = (Service) => {
  const svc = new Service({})
  svc._apiUrl = 'https://api.test'
  svc._ready = true
  svc._tokenManager = {
    ensureValidToken: sandbox.stub().resolves('platform-jwt'),
    getAuthHeader: () => 'Bearer platform-jwt'
  }
  return svc
}

// The error of a call, whether it throws at once or rejects later.
const errorOf = async (fn) => {
  try {
    await fn()
    return null
  } catch (error) {
    return error
  }
}

// fetch as the platform runs it for headers: the real Headers class checks
// every value and throws the TypeError that quotes it (Node/undici, browsers).
// So without the guard the value reaches _request's catch, the wrapped error
// and the error tracking, and the checks below go red.
const realHeaderFetch = () =>
  sandbox.stub(globalThis, 'fetch').callsFake(async (url, init = {}) => {
    new Headers(init.headers) // eslint-disable-line no-new
    return json(200, { success: true, data: {} })
  })

const refuses = async (t, label, fn, value, fixed = FIXED) => {
  const fetch = realHeaderFetch()
  const tracked = sandbox.spy()
  const error = await errorOf(() => fn(tracked))
  t.ok(error, `${label}: refused`)
  t.equal(error && error.message, fixed, `${label}: the fixed message`)
  if (typeof value === 'string' && value.trim()) {
    t.notOk(String(error && error.message).includes(value), `${label}: the message carries no part of the value`)
  }
  t.equal(fetch.callCount, 0, `${label}: no request is sent`)
  t.equal(tracked.callCount, 0, `${label}: nothing reaches the error tracking`)
  sandbox.restore()
}

const withTracking = (svc, tracked) => {
  svc._trackServiceError = tracked
  return svc
}

test('verifyStorefrontCustomerOtp: a malformed customer token is refused before any request', async (t) => {
  for (const [label, value] of BAD) {
    await refuses(t, label, (tracked) =>
      withTracking(real(StorefrontService), tracked)
        .verifyStorefrontCustomerOtp(WS, { email: 'a@b.test', code: '123456' }, value), value)
  }
  t.end()
})

test('verifyStorefrontCustomerOtp: a missing token still sends no Authorization header', async (t) => {
  for (const value of [undefined, null, '']) {
    const svc = real(StorefrontService)
    const fetch = sandbox.stub(globalThis, 'fetch').resolves(json(200, { success: true, data: { verified: true } }))
    await svc.verifyStorefrontCustomerOtp(WS, { email: 'a@b.test', code: '123456' }, value)
    const [, init] = fetch.firstCall.args
    t.equal(init.headers.Authorization, undefined, `${JSON.stringify(value)}: no Authorization header`)
    t.equal(svc._tokenManager.ensureValidToken.callCount, 0, `${JSON.stringify(value)}: the platform session is never touched`)
    sandbox.restore()
  }
  t.end()
})

test('verifyStorefrontCustomerOtp: a well-formed token leaves as the bearer, unchanged', async (t) => {
  const svc = real(StorefrontService)
  const fetch = sandbox.stub(globalThis, 'fetch').resolves(json(200, { success: true, data: { verified: true } }))
  await svc.verifyStorefrontCustomerOtp(WS, { email: 'a@b.test', code: '123456' }, TOK)
  const [url, init] = fetch.firstCall.args
  t.equal(url, `https://api.test/core/storefront/${WS}/auth/verify-otp`)
  t.equal(init.headers.Authorization, `Bearer ${TOK}`)
  sandbox.restore()
  t.end()
})

test('getStorefrontCustomerMe and the order-key path refuse a malformed token', async (t) => {
  for (const [label, value] of BAD) {
    await refuses(t, `me, ${label}`, (tracked) =>
      withTracking(real(StorefrontService), tracked).getStorefrontCustomerMe(WS, value), value)
    await refuses(t, `order status, ${label}`, (tracked) =>
      withTracking(real(StorefrontService), tracked).getStorefrontOrderStatus(WS, 'o1', 'k1', { customerToken: value }), value)
  }
  t.end()
})

const ORDER_FIXED = 'order key must be a key string'

test('the guest order key header refuses a malformed key before any request', async (t) => {
  for (const [label, value] of BAD) {
    await refuses(t, `order key, ${label}`, (tracked) =>
      withTracking(real(StorefrontService), tracked).getStorefrontOrderStatus(WS, 'o1', value), value, ORDER_FIXED)
    await refuses(t, `order key + token, ${label}`, (tracked) =>
      withTracking(real(StorefrontService), tracked).getStorefrontOrderStatus(WS, 'o1', value, { customerToken: TOK }), value, ORDER_FIXED)
  }
  t.end()
})

test('the order-key path with a key and no token sends only the key header', async (t) => {
  const svc = real(StorefrontService)
  const fetch = sandbox.stub(globalThis, 'fetch').resolves(json(200, { success: true, data: { status: 'paid' } }))
  await svc.getStorefrontOrderStatus(WS, 'o1', 'k1')
  const [, init] = fetch.firstCall.args
  t.equal(init.headers.Authorization, undefined, 'no Authorization header')
  t.equal(init.headers['X-Storefront-Order-Key'], 'k1', 'the order key header')
  sandbox.restore()
  t.end()
})

test('PartyPortalService outside methods refuse a malformed token', async (t) => {
  for (const [label, value] of BAD) {
    await refuses(t, `portal me, ${label}`, (tracked) =>
      withTracking(real(PartyPortalService), tracked).getPortalMe(WS, value), value)
    await refuses(t, `portal propose, ${label}`, (tracked) =>
      withTracking(real(PartyPortalService), tracked)
        .proposePortalChange(WS, value, { kind: 'product.create', fields: { name: 'N' } }), value)
  }
  t.end()
})
