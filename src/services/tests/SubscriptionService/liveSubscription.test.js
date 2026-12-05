import test from 'tape'
import sinon from 'sinon'
import { SubscriptionService } from '../../SubscriptionService.js'
import { PlanService } from '../../PlanService.js'
import { SERVICE_METHODS } from '../../../utils/services.js'

// Symbols Live — one site's (project's) hosting plan. The server routes
// (server `domains/billing/routes/live.js`, mounted at /core/live):
//   GET  /live/projects/:projectId
//   POST /live/projects/:projectId/checkout  { planKey, pricingKey, successUrl?, cancelUrl? }
//   POST /live/projects/:projectId/change    { planKey, pricingKey }
//   POST /live/projects/:projectId/cancel
//   POST /live/projects/:projectId/payment-method { returnUrl? }
// and the public Live list GET /plans/pricing?product=live. This suite pins
// the SDK's request shaping (endpoint, method, body, envelope unwrap,
// required args, the server's refusal reaching the caller). Transport is
// mocked at `_request`.

const sandbox = sinon.createSandbox()
const PROJECT = '64b7f0c2a1b2c3d4e5f6071a'

const makeService = () => {
  const svc = new SubscriptionService()
  sandbox.stub(svc, '_requireReady').returns(undefined)
  return svc
}

// The error `_request` throws on a non-2xx answer.
function httpError (status, body) {
  const err = new Error(body.message, { cause: body })
  err.status = status
  return err
}

test('teardown-before', (t) => {
  sandbox.restore()
  t.end()
})

test('the Live methods are flat-exposed: subscription service, getLivePlans on plan', (t) => {
  t.plan(6)
  for (const name of [
    'createLiveCheckout',
    'getLiveSubscription',
    'changeLiveSubscription',
    'cancelLiveSubscription',
    'createLivePaymentUpdate'
  ]) {
    t.equal(SERVICE_METHODS[name], 'subscription', name)
  }
  t.equal(SERVICE_METHODS.getLivePlans, 'plan')
})

test('createLiveCheckout POSTs planKey + pricingKey to /live/projects/:id/checkout and unwraps', async (t) => {
  const svc = makeService()
  const request = sandbox.stub(svc, '_request').resolves({
    success: true,
    data: { url: 'https://checkout.stripe.example/c/1', sessionId: 'cs_1' }
  })
  const data = await svc.createLiveCheckout(PROJECT, {
    planKey: 'live_50',
    pricingKey: 'annual',
    successUrl: 'https://app.example.test/ok',
    cancelUrl: 'https://app.example.test/back'
  })
  const [endpoint, init] = request.firstCall.args
  t.equal(endpoint, `/live/projects/${PROJECT}/checkout`)
  t.equal(init.method, 'POST')
  t.equal(init.methodName, 'createLiveCheckout')
  t.deepEqual(JSON.parse(init.body), {
    planKey: 'live_50',
    pricingKey: 'annual',
    successUrl: 'https://app.example.test/ok',
    cancelUrl: 'https://app.example.test/back'
  })
  t.deepEqual(data, { url: 'https://checkout.stripe.example/c/1', sessionId: 'cs_1' })
  sandbox.restore()
  t.end()
})

test('createLiveCheckout defaults pricingKey to monthly', async (t) => {
  const svc = makeService()
  const request = sandbox.stub(svc, '_request').resolves({ success: true, data: {} })
  await svc.createLiveCheckout(PROJECT, { planKey: 'live_20' })
  t.deepEqual(JSON.parse(request.firstCall.args[1].body), {
    planKey: 'live_20',
    pricingKey: 'monthly'
  })
  sandbox.restore()
  t.end()
})

test('createLiveCheckout / changeLiveSubscription refuse a missing projectId or planKey (no request sent)', async (t) => {
  const svc = makeService()
  const request = sandbox.stub(svc, '_request')
  const cases = [
    () => svc.createLiveCheckout('', { planKey: 'live_20' }),
    () => svc.createLiveCheckout(PROJECT, {}),
    () => svc.createLiveCheckout(PROJECT),
    () => svc.changeLiveSubscription(PROJECT, {}),
    () => svc.changeLiveSubscription(undefined, { planKey: 'live_20' }),
    () => svc.getLiveSubscription(),
    () => svc.cancelLiveSubscription(),
    () => svc.createLivePaymentUpdate()
  ]
  for (const run of cases) {
    try {
      await run()
      t.fail('should throw')
    } catch (err) {
      t.match(err.message, /(projectId|planKey) is required/)
    }
  }
  t.equal(request.called, false, 'no request for a bad call')
  sandbox.restore()
  t.end()
})

test('getLiveSubscription GETs /live/projects/:id and returns the plan or null', async (t) => {
  const svc = makeService()
  const request = sandbox.stub(svc, '_request')
  request.onFirstCall().resolves({
    success: true,
    data: { projectId: PROJECT, planKey: 'live_20', status: 'active', entitled: true }
  })
  request.onSecondCall().resolves({ success: true, data: null })
  const plan = await svc.getLiveSubscription(PROJECT)
  const [endpoint, init] = request.firstCall.args
  t.equal(endpoint, `/live/projects/${PROJECT}`)
  t.equal(init.method, 'GET')
  t.equal(init.body, undefined, 'a read sends no body')
  t.equal(plan.planKey, 'live_20')
  t.equal(await svc.getLiveSubscription(PROJECT), null, 'no Live plan → null')
  sandbox.restore()
  t.end()
})

test('changeLiveSubscription POSTs to /live/projects/:id/change', async (t) => {
  const svc = makeService()
  const request = sandbox.stub(svc, '_request').resolves({
    success: true,
    data: { planKey: 'live_100', pricingKey: 'monthly' }
  })
  const data = await svc.changeLiveSubscription(PROJECT, { planKey: 'live_100' })
  const [endpoint, init] = request.firstCall.args
  t.equal(endpoint, `/live/projects/${PROJECT}/change`)
  t.equal(init.method, 'POST')
  t.deepEqual(
    JSON.parse(init.body),
    { planKey: 'live_100' },
    'an omitted period is not sent: the server keeps the one the plan has'
  )
  t.equal(data.planKey, 'live_100')

  await svc.changeLiveSubscription(PROJECT, { planKey: 'live_100', pricingKey: 'annual' })
  t.deepEqual(JSON.parse(request.secondCall.args[1].body), {
    planKey: 'live_100',
    pricingKey: 'annual'
  })
  sandbox.restore()
  t.end()
})

test('cancelLiveSubscription POSTs to /live/projects/:id/cancel with no body', async (t) => {
  const svc = makeService()
  const request = sandbox.stub(svc, '_request').resolves({
    success: true,
    data: { planKey: 'live_20', cancelAtPeriodEnd: true }
  })
  const data = await svc.cancelLiveSubscription(PROJECT)
  const [endpoint, init] = request.firstCall.args
  t.equal(endpoint, `/live/projects/${PROJECT}/cancel`)
  t.equal(init.method, 'POST')
  t.equal(init.body, undefined)
  t.equal(data.cancelAtPeriodEnd, true)
  sandbox.restore()
  t.end()
})

test('createLivePaymentUpdate POSTs to /live/projects/:id/payment-method and returns the url', async (t) => {
  const svc = makeService()
  const request = sandbox.stub(svc, '_request').resolves({
    success: true,
    data: { url: 'https://billing.stripe.example/p/1' }
  })
  const data = await svc.createLivePaymentUpdate(PROJECT, {
    returnUrl: 'https://symbols.app/back'
  })
  const [endpoint, init] = request.firstCall.args
  t.equal(endpoint, `/live/projects/${PROJECT}/payment-method`)
  t.equal(init.method, 'POST')
  t.deepEqual(JSON.parse(init.body), { returnUrl: 'https://symbols.app/back' })
  t.equal(data.url, 'https://billing.stripe.example/p/1')

  await svc.createLivePaymentUpdate(PROJECT)
  t.deepEqual(JSON.parse(request.secondCall.args[1].body), {}, 'no returnUrl, no key')
  sandbox.restore()
  t.end()
})

test('a project id is encoded into the path', async (t) => {
  const svc = makeService()
  const request = sandbox.stub(svc, '_request').resolves({ success: true, data: null })
  await svc.getLiveSubscription('a/b?c')
  t.equal(request.firstCall.args[0], '/live/projects/a%2Fb%3Fc')
  sandbox.restore()
  t.end()
})

test("the server's refusal reaches the caller with its status and code", async (t) => {
  const svc = makeService()
  sandbox.stub(svc, '_request').rejects(
    httpError(409, {
      success: false,
      error: 'live_subscription_exists',
      message: 'This site already has a Symbols Live plan'
    })
  )
  try {
    await svc.createLiveCheckout(PROJECT, { planKey: 'live_20' })
    t.fail('should throw')
  } catch (err) {
    t.equal(err.status, 409)
    t.equal(err.cause?.error, 'live_subscription_exists')
  }
  sandbox.restore()
  t.end()
})

test('an envelope with success false throws its message', async (t) => {
  const svc = makeService()
  sandbox.stub(svc, '_request').resolves({ success: false, message: 'nope' })
  try {
    await svc.cancelLiveSubscription(PROJECT)
    t.fail('should throw')
  } catch (err) {
    t.equal(err.message, 'nope')
  }
  sandbox.restore()
  t.end()
})

test('getLivePlans GETs /plans/pricing?product=live, signed out too', async (t) => {
  const svc = new PlanService()
  const request = sandbox.stub(svc, '_request').resolves({
    success: true,
    data: [{ planKey: 'live_20' }, { planKey: 'live_50' }, { planKey: 'live_100' }]
  })
  const plans = await svc.getLivePlans()
  const [endpoint, init] = request.firstCall.args
  t.equal(endpoint, '/plans/pricing?product=live')
  t.equal(init.method, 'GET')
  t.deepEqual(
    plans.map((p) => p.planKey),
    ['live_20', 'live_50', 'live_100']
  )
  sandbox.restore()
  t.end()
})
