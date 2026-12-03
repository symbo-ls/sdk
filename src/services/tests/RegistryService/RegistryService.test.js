import test from 'tape'
import sinon from 'sinon'
import { RegistryService, sirenSegment } from '../../RegistryService.js'

const sandbox = sinon.createSandbox()
const makeService = () => {
  const svc = new RegistryService()
  sandbox.stub(svc, '_requireReady').returns(undefined)
  return svc
}

test('registry.frStatus GETs the status route', async t => {
  t.plan(2)
  const svc = makeService()
  const stub = sandbox.stub(svc, '_call').resolves({ mode: 'live' })
  await svc.frStatus()
  t.equal(stub.firstCall.args[0], 'registry.frStatus', 'name')
  t.equal(stub.firstCall.args[1], '/registry/fr/status', 'path')
  sandbox.restore()
  t.end()
})

test('registry.frSearch encodes q and threads limit', async t => {
  t.plan(2)
  const svc = makeService()
  const stub = sandbox.stub(svc, '_call').resolves({ rows: [] })
  await svc.frSearch('boulangerie dupont', { limit: 5 })
  t.equal(stub.firstCall.args[0], 'registry.frSearch', 'name')
  t.equal(
    stub.firstCall.args[1],
    '/registry/fr/search?q=boulangerie+dupont&limit=5',
    'q encoded, limit threaded'
  )
  sandbox.restore()
  t.end()
})

test('registry.frSearch omits limit when not given', async t => {
  t.plan(1)
  const svc = makeService()
  const stub = sandbox.stub(svc, '_call').resolves({ rows: [] })
  await svc.frSearch('acme')
  t.equal(stub.firstCall.args[1], '/registry/fr/search?q=acme', 'no limit param')
  sandbox.restore()
  t.end()
})

test('registry.frFind builds the filter query: arrays comma-joined, empties dropped, numbers stringified', async t => {
  t.plan(3)
  const svc = makeService()
  const stub = sandbox.stub(svc, '_call').resolves({ rows: [] })
  await svc.frFind({
    naf: ['21.10Z', '21.20Z', '', null, ' 72.11Z ', '72.19Z'],
    section: [],
    department: '',
    region: null,
    category: 'PME',
    revMax: 30000000,
    netMin: -500000,
    page: 2,
    limit: 25
  })
  t.equal(stub.firstCall.args[0], 'registry.frFind', 'name')
  const url = stub.firstCall.args[1]
  t.ok(url.startsWith('/registry/fr/search?'), 'the /fr/search route')
  t.deepEqual(
    Object.fromEntries(new URLSearchParams(url.split('?')[1])),
    {
      naf: '21.10Z,21.20Z,72.11Z,72.19Z',
      category: 'PME',
      revMax: '30000000',
      netMin: '-500000',
      page: '2',
      limit: '25'
    },
    'no q, empty section/department/region dropped, lists joined'
  )
  sandbox.restore()
  t.end()
})

test('registry.frFind threads q + every filter in a stable order', async t => {
  t.plan(1)
  const svc = makeService()
  const stub = sandbox.stub(svc, '_call').resolves({ rows: [] })
  await svc.frFind({
    q: 'oncologie',
    naf: '21.20Z',
    section: ['C', 'M'],
    department: ['69', '2A'],
    region: '84',
    category: ['PME', 'ETI'],
    revMin: '1000000',
    revMax: '30000000',
    netMin: 0,
    netMax: 5000000,
    page: 1,
    limit: 10
  })
  t.equal(
    stub.firstCall.args[1],
    '/registry/fr/search?q=oncologie&naf=21.20Z&section=C%2CM&department=69%2C2A&region=84' +
      '&category=PME%2CETI&revMin=1000000&revMax=30000000&netMin=0&netMax=5000000&page=1&limit=10',
    'all params, zero kept, commas encoded'
  )
  sandbox.restore()
  t.end()
})

test('registry.frFind with no filters still targets /fr/search (the server answers 400)', async t => {
  t.plan(1)
  const svc = makeService()
  const stub = sandbox.stub(svc, '_call').resolves({ rows: [] })
  await svc.frFind()
  t.equal(stub.firstCall.args[1], '/registry/fr/search?', 'no params')
  sandbox.restore()
  t.end()
})

test('registry.frFind resolves the data payload with total/page/pages', async t => {
  t.plan(2)
  const svc = makeService()
  const payload = { rows: [{ siren: '572223394' }], provider: 'gouv', total: 1707, page: 1, pages: 69 }
  const stub = sandbox.stub(svc, '_request').resolves({ success: true, data: payload })
  const result = await svc.frFind({ naf: '21.20Z', category: 'PME', revMax: 30000000 })
  t.deepEqual(result, payload, 'envelope unwrapped')
  t.equal(stub.firstCall.args[1].method, 'GET', 'method GET')
  sandbox.restore()
  t.end()
})

test('registry.frFind throws the server message on a 400 envelope', async t => {
  t.plan(1)
  const svc = makeService()
  sandbox.stub(svc, '_request').resolves({ success: false, message: 'naf: "21.2Z" is not a valid NAF code (e.g. 21.20Z)' })
  try {
    await svc.frFind({ naf: '21.2Z' })
  } catch (err) {
    t.match(err.message, /^naf: /, 'the param is named')
  }
  sandbox.restore()
  t.end()
})

test('registry.frSearch is unchanged (q + limit only)', async t => {
  t.plan(1)
  const svc = makeService()
  const stub = sandbox.stub(svc, '_call').resolves({ rows: [] })
  await svc.frSearch('acme', { limit: 5, naf: '21.20Z' })
  t.equal(stub.firstCall.args[1], '/registry/fr/search?q=acme&limit=5', 'extra opts ignored')
  sandbox.restore()
  t.end()
})

test('registry.frCompany GETs /registry/fr/company/:siren encoded', async t => {
  t.plan(2)
  const svc = makeService()
  const stub = sandbox.stub(svc, '_call').resolves({ company: {} })
  await svc.frCompany('794598813')
  t.equal(stub.firstCall.args[0], 'registry.frCompany', 'name')
  t.equal(stub.firstCall.args[1], '/registry/fr/company/794598813', 'path')
  sandbox.restore()
  t.end()
})

test('registry.frFinancials GETs /registry/fr/company/:siren/financials', async t => {
  t.plan(3)
  const svc = makeService()
  const stub = sandbox.stub(svc, '_call').resolves({ financials: {} })
  await svc.frFinancials(912345675)
  t.equal(stub.firstCall.args[0], 'registry.frFinancials', 'name')
  t.equal(stub.firstCall.args[1], '/registry/fr/company/912345675/financials', 'path')
  await svc.frFinancials(' 912 345 675 ')
  t.equal(stub.secondCall.args[1], '/registry/fr/company/912345675/financials', 'spaces dropped')
  sandbox.restore()
  t.end()
})

test('registry.frFinancials + frLegal reject a SIREN that is not 9 digits, before any request', async t => {
  const bad = ['91/2', '91234567', '9123456750', 'abcdefghi', '', null, undefined, '../../x']
  t.plan(bad.length * 2 * 3 + 1)
  const svc = makeService()
  const call = sandbox.stub(svc, '_call').resolves({})
  const request = sandbox.stub(svc, '_request').resolves({})
  for (const name of ['frFinancials', 'frLegal']) {
    for (const siren of bad) {
      try {
        await svc[name](siren)
        t.fail(`${name}(${siren}) should reject`)
      } catch (err) {
        t.equal(err.code, 'bad_query', `${name}(${String(siren)}) code`)
        t.match(err.message, /9 digits/, 'message')
        t.equal(err.status, undefined, 'a client-side check, no HTTP status')
      }
    }
  }
  t.equal(call.called || request.called, false, 'no request was made')
  sandbox.restore()
  t.end()
})

test('sirenSegment encodes the path segment', t => {
  t.plan(3)
  t.equal(sirenSegment('912345675'), '912345675')
  t.equal(sirenSegment('91/2?x#y'), '91%2F2%3Fx%23y')
  t.equal(sirenSegment(undefined), '')
  t.end()
})

test('registry.frLegal GETs /registry/fr/company/:siren/legal', async t => {
  t.plan(2)
  const svc = makeService()
  const stub = sandbox.stub(svc, '_call').resolves({ legal: {} })
  await svc.frLegal('912345675')
  t.equal(stub.firstCall.args[0], 'registry.frLegal', 'name')
  t.equal(stub.firstCall.args[1], '/registry/fr/company/912345675/legal', 'path')
  sandbox.restore()
  t.end()
})

test('registry.frFinancials resolves the data payload; GET', async t => {
  t.plan(2)
  const svc = makeService()
  const payload = {
    financials: { siren: '912345675', revenue: 18400000, directors: [{ name: 'Odile MARTEL', role: 'Président de SAS', age: 63 }], source: 'pappers' },
    provider: 'pappers',
    cached: false
  }
  const stub = sandbox.stub(svc, '_request').resolves({ success: true, data: payload })
  const result = await svc.frFinancials('912345675')
  t.deepEqual(result, payload, 'envelope unwrapped')
  t.equal(stub.firstCall.args[1].method, 'GET', 'method GET')
  sandbox.restore()
  t.end()
})

test('registry.frFinancials rejects with the server error of a cap 429 (status + cause kept)', async t => {
  t.plan(3)
  const svc = makeService()
  const httpErr = new Error('daily financials cap reached (20 per user per UTC day)', {
    cause: { error: 'daily_cap_reached', message: 'daily financials cap reached (20 per user per UTC day)', retryAfter: 50000 }
  })
  httpErr.status = 429
  sandbox.stub(svc, '_request').rejects(httpErr)
  try {
    await svc.frFinancials('912345675')
  } catch (err) {
    t.equal(err.status, 429, 'status kept')
    t.equal(err.cause.error, 'daily_cap_reached', 'code in cause')
    t.equal(err.cause.retryAfter, 50000, 'seconds to the next UTC day')
  }
  sandbox.restore()
  t.end()
})

test('registry.frLegal resolves the data payload', async t => {
  t.plan(1)
  const svc = makeService()
  const payload = { legal: { siren: '912345675', inScope: true, source: 'insee-sirene' }, provider: 'insee', cached: true }
  sandbox.stub(svc, '_request').resolves({ success: true, data: payload })
  t.deepEqual(await svc.frLegal('912345675'), payload)
  sandbox.restore()
  t.end()
})

// Envelope unwrap — through the REAL _call against a stubbed _request, so the
// consumer contract (the DATA payload, never the { success, data } envelope —
// workspace moduleRegistryBridge.js) stays pinned.

test('registry.frSearch resolves the data payload, not the envelope', async t => {
  t.plan(2)
  const svc = makeService()
  const payload = { rows: [{ siren: '794598813', name: 'ACME' }], provider: 'gouv', cached: true }
  const stub = sandbox.stub(svc, '_request').resolves({ success: true, data: payload })
  const result = await svc.frSearch('acme')
  t.deepEqual(result, payload, '{ rows, provider, cached } unwrapped')
  t.equal(stub.firstCall.args[1].method, 'GET', 'method GET')
  sandbox.restore()
  t.end()
})

test('registry.frCompany resolves the data payload, not the envelope', async t => {
  t.plan(1)
  const svc = makeService()
  const payload = { company: { siren: '794598813', name: 'ACME' }, provider: 'gouv' }
  sandbox.stub(svc, '_request').resolves({ success: true, data: payload })
  const result = await svc.frCompany('794598813')
  t.deepEqual(result, payload, '{ company, provider } unwrapped')
  sandbox.restore()
  t.end()
})

test('registry.frStatus resolves the data payload, not the envelope', async t => {
  t.plan(1)
  const svc = makeService()
  const payload = { mode: 'live', providers: { gouv: true, pappers: false, insee: false } }
  sandbox.stub(svc, '_request').resolves({ success: true, data: payload })
  const result = await svc.frStatus()
  t.deepEqual(result, payload, '{ mode, providers } unwrapped')
  sandbox.restore()
  t.end()
})

test('registry.frSearch throws the server message on a non-success envelope', async t => {
  t.plan(1)
  const svc = makeService()
  sandbox.stub(svc, '_request').resolves({ success: false, message: 'registry search failed' })
  try {
    await svc.frSearch('acme')
  } catch (err) {
    t.equal(err.message, 'registry search failed', 'propagates server message')
  }
  sandbox.restore()
  t.end()
})
