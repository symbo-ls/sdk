import test from 'tape'
import { AuthService } from '../../AuthService.js'

// A new sign-in replaces the user of the session. At the moment of SIGNED_IN
// the session names the new user, never the user from before.

// The claims as the server signs them (generateTokens): `userId`, and no `sub`.
const tokenOf = id =>
  ['h', Buffer.from(JSON.stringify({ userId: id, email: `${id}@example.com`, role: 'user' })).toString('base64url'), 's'].join('.')

const signedInAs = (id, answer) => {
  const svc = new AuthService()
  let access = tokenOf(id)
  svc._tokenManager = {
    setTokens: tokens => {
      access = tokens.access_token
    },
    hasTokens: () => true,
    getAccessToken: () => access,
    getRefreshToken: () => null
  }
  svc._currentUser = { id, email: `${id}@example.com` }
  svc._request = async () => answer
  const seen = []
  svc.onAuthStateChange((event, session) => seen.push([event, session.user?.id ?? null]))
  return { svc, seen }
}

const before = ['INITIAL_SESSION', 'u-before']
const demo = { success: true, data: { accessToken: tokenOf('u-new'), refreshToken: 'r', userId: 'u-new' } }
const native = user => ({
  success: true,
  data: { tokens: { accessToken: tokenOf('u-new'), refreshToken: 'r' }, ...(user ? { user } : {}) }
})

test('startDemo: SIGNED_IN names the user of the answer', async t => {
  const { svc, seen } = signedInAs('u-before', demo)
  await svc.startDemo({ email: 'new@example.com' })
  t.deepEqual(seen, [before, ['SIGNED_IN', 'u-new']])
  t.end()
})

test('startDemo: an answer without a token leaves the session as it is', async t => {
  const { svc, seen } = signedInAs('u-before', { success: true, data: { isNew: false, signInLinkSent: true } })
  await svc.startDemo({ email: 'old@example.com' })
  t.deepEqual(seen, [before])
  t.equal(svc.getSession().user.email, 'u-before@example.com')
  t.end()
})

test('enterDemo: SIGNED_IN names the user of the answer', async t => {
  const { svc, seen } = signedInAs('u-before', demo)
  await svc.enterDemo()
  t.deepEqual(seen, [before, ['SIGNED_IN', 'u-new']])
  t.end()
})

test('enterDemo: an answer without a token leaves the user as it is', async t => {
  const { svc, seen } = signedInAs('u-before', { success: true, data: { userId: 'u-new' } })
  await svc.enterDemo()
  t.deepEqual(seen, [before, ['SIGNED_IN', 'u-before']])
  t.end()
})

test('a demo answer without a user id names nobody, and not the user from before', async t => {
  for (const method of ['startDemo', 'enterDemo']) {
    const { svc, seen } = signedInAs('u-before', { success: true, data: { accessToken: tokenOf('u-new') } })
    await svc[method]({ email: 'new@example.com' })
    t.deepEqual(seen, [before, ['SIGNED_IN', null]], method)
  }
  t.end()
})

test('exchangeNativeAuthToken: an answer without a user does not name the user from before', async t => {
  const { svc, seen } = signedInAs('u-before', native())
  await svc.exchangeNativeAuthToken('xt', 'state')
  t.deepEqual(seen, [before, ['SIGNED_IN', null]])
  t.end()
})

test('exchangeNativeAuthToken: an answer with a user keeps that user', async t => {
  const { svc, seen } = signedInAs('u-before', native({ id: 'u-new', email: 'new@example.com' }))
  await svc.exchangeNativeAuthToken('xt', 'state')
  t.deepEqual(seen, [before, ['SIGNED_IN', 'u-new']])
  t.equal(svc.getSession().user.email, 'new@example.com')
  t.end()
})
