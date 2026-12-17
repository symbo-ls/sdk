import test from 'tape'
import sinon from 'sinon'
import { PartyPortalService } from '../../PartyPortalService.js'
import { BaseService } from '../../BaseService.js'
import { SERVICE_REGISTRY } from '../../registry.js'
import { SERVICE_METHODS } from '../../../utils/services.js'
import * as services from '../../index.js'
import * as entry from '../../../index.js'

// Party portal: literal routes (the server drift analyzer reads them), query
// strings, bodies, and the identity rule — outside methods carry the
// storefront-customer token and never the platform session; staff methods
// run on the session and never carry a customer header.

const sandbox = sinon.createSandbox()
const WS = '6aee1fc92f79c854c992389c'
const TOK = 'customer.jwt'
const AUTH = { Authorization: `Bearer ${TOK}` }
const BASE = `/storefront/${WS}`

const OUTSIDE = [
  'getPortalMe', 'listPortalProducts', 'getPortalProduct', 'listPortalStock', 'listPortalSales',
  'getPortalStatement', 'listPortalAgreements', 'getPortalAgreement', 'acceptPortalAgreement',
  'listPortalInvoices', 'listPortalTransactions', 'listPortalChangeRequests', 'proposePortalChange',
  'listPortalContent', 'getPortalContent', 'listPortalColleagues', 'invitePortalColleague', 'revokePortalColleague',
  'acceptPortalInvite', 'declinePortalInvite'
]
const STAFF = [
  'getPartyPortalSettings', 'setPartyPortalSettings', 'listPartyPortalAccess', 'invitePartyPortalAccess',
  'revokePartyPortalAccess', 'listPartyPortalChangeRequests', 'approvePartyPortalChangeRequest',
  'rejectPartyPortalChangeRequest', 'listPartyPortalSales', 'getPartyPortalStatement',
  'sendPartyPortalAccessEmail', 'listPartyPortalEmailSends', 'getPartyPortalEmailBrand', 'setPartyPortalEmailBrand'
]

const makeService = () => {
  const svc = new PartyPortalService()
  const call = sandbox.stub(svc, '_call').resolves({})
  return { svc, call }
}

test('outside: every route, query, body, and the customer header', async (t) => {
  const from = '2026-11-01T00:00:00+04:00'
  const to = '2026-12-01T00:00:00+04:00'
  const enc = encodeURIComponent
  const cases = [
    [(s) => s.getPortalMe(WS, TOK), 'getPortalMe', `${BASE}/portal/me`],
    [(s) => s.listPortalProducts(WS, TOK), 'listPortalProducts', `${BASE}/portal/products`],
    [(s) => s.listPortalProducts(WS, TOK, { limit: 20, skip: 40, q: 'dog food' }), 'listPortalProducts',
      `${BASE}/portal/products?limit=20&skip=40&q=dog+food`],
    [(s) => s.getPortalProduct(WS, 'p/1', TOK), 'getPortalProduct', `${BASE}/portal/products/p%2F1`],
    [(s) => s.listPortalStock(WS, TOK, { productId: 'p1', limit: 5 }), 'listPortalStock',
      `${BASE}/portal/stock?productId=p1&limit=5`],
    [(s) => s.listPortalSales(WS, TOK, { from, to, status: ['delivered', 'ready_to_deliver'], limit: 10 }),
      'listPortalSales', `${BASE}/portal/sales?from=${enc(from)}&to=${enc(to)}&status=delivered%2Cready_to_deliver&limit=10`],
    [(s) => s.listPortalSales(WS, TOK, { from: new Date('2026-11-01T00:00:00Z') }), 'listPortalSales',
      `${BASE}/portal/sales?from=2026-11-01T00%3A00%3A00.000Z`],
    [(s) => s.getPortalStatement(WS, TOK, { from, to }), 'getPortalStatement',
      `${BASE}/portal/statement?from=${enc(from)}&to=${enc(to)}`],
    [(s) => s.listPortalAgreements(WS, TOK), 'listPortalAgreements', `${BASE}/portal/agreements`],
    [(s) => s.getPortalAgreement(WS, 'a1', TOK), 'getPortalAgreement', `${BASE}/portal/agreements/a1`],
    [(s) => s.acceptPortalAgreement(WS, 'a1', TOK, {
      signerName: 'Nino',
      signerTitle: 'Director',
      expectUpdatedAt: '2026-12-08T10:00:00.000Z',
      expectTermsHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    }),
    'acceptPortalAgreement', `${BASE}/portal/agreements/a1/accept`, 'POST', {
      signerName: 'Nino',
      signerTitle: 'Director',
      expectUpdatedAt: '2026-12-08T10:00:00.000Z',
      expectTermsHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    }],
    [(s) => s.listPortalInvoices(WS, TOK, { limit: 3, skip: 0 }), 'listPortalInvoices', `${BASE}/portal/invoices?limit=3&skip=0`],
    [(s) => s.listPortalTransactions(WS, TOK), 'listPortalTransactions', `${BASE}/portal/transactions`],
    [(s) => s.listPortalChangeRequests(WS, TOK, { status: 'proposed' }), 'listPortalChangeRequests',
      `${BASE}/portal/change-requests?status=proposed`],
    [(s) => s.proposePortalChange(WS, TOK, { kind: 'product.update', productId: 'p1', fields: { price: 12 }, note: 'n' }),
      'proposePortalChange', `${BASE}/portal/change-requests`, 'POST',
      { kind: 'product.update', productId: 'p1', fields: { price: 12 }, note: 'n' }],
    [(s) => s.proposePortalChange(WS, TOK, { kind: 'stock.set', productId: 'p1', quantityOnHand: 0 }),
      'proposePortalChange', `${BASE}/portal/change-requests`, 'POST', { kind: 'stock.set', productId: 'p1', quantityOnHand: 0 }],
    [(s) => s.listPortalContent(WS, 'announcement', TOK), 'listPortalContent', `${BASE}/portal/content/announcement`],
    [(s) => s.listPortalContent(WS, 'a/b', TOK, { limit: 50, skip: 100 }), 'listPortalContent',
      `${BASE}/portal/content/a%2Fb?limit=50&skip=100`],
    [(s) => s.getPortalContent(WS, 'announcement', 'c/1', TOK), 'getPortalContent', `${BASE}/portal/content/announcement/c%2F1`],
    [(s) => s.listPortalColleagues(WS, TOK), 'listPortalColleagues', `${BASE}/portal/colleagues`],
    [(s) => s.invitePortalColleague(WS, TOK, { email: 'a@b.ge', role: 'owner' }), 'invitePortalColleague',
      `${BASE}/portal/colleagues`, 'POST', { email: 'a@b.ge' }],
    [(s) => s.revokePortalColleague(WS, 'x/1', TOK), 'revokePortalColleague', `${BASE}/portal/colleagues/x%2F1/revoke`, 'POST'],
    [(s) => s.acceptPortalInvite(WS, 'x/1', TOK), 'acceptPortalInvite', `${BASE}/portal/invites/x%2F1/accept`, 'POST'],
    [(s) => s.declinePortalInvite(WS, 'x/1', TOK), 'declinePortalInvite', `${BASE}/portal/invites/x%2F1/decline`, 'POST']
  ]
  const seen = new Set()
  for (const [run, name, path, method, body] of cases) {
    const { svc, call } = makeService()
    await run(svc)
    const [n, p, opts] = call.firstCall.args
    seen.add(n)
    t.equal(n, name, `${name} method name`)
    t.equal(p, path, `${name} path`)
    t.equal(opts.method, method, `${name} http method`)
    t.deepEqual(opts.body, body, `${name} body`)
    t.deepEqual(opts.headers, AUTH, `${name} carries the customer token`)
    sandbox.restore()
  }
  t.deepEqual([...seen].sort(), [...OUTSIDE].sort(), 'every outside method is covered')
  t.end()
})

test('staff: every route, query, body, and no customer header', async (t) => {
  const settings = { enabled: true, productPartyField: 'distributorId' }
  const cases = [
    [(s) => s.getPartyPortalSettings(WS), 'getPartyPortalSettings', `${BASE}/settings/party-portal`, 'GET'],
    [(s) => s.setPartyPortalSettings(WS, settings), 'setPartyPortalSettings', `${BASE}/settings/party-portal`, 'PUT', settings],
    [(s) => s.listPartyPortalAccess(WS), 'listPartyPortalAccess', `${BASE}/party-portal/access`, 'GET'],
    [(s) => s.listPartyPortalAccess(WS, { partyId: 'pa', status: 'active' }), 'listPartyPortalAccess',
      `${BASE}/party-portal/access?partyId=pa&status=active`, 'GET'],
    [(s) => s.invitePartyPortalAccess(WS, { partyId: 'pa', email: 'a@b.ge', role: 'owner' }), 'invitePartyPortalAccess',
      `${BASE}/party-portal/access`, 'POST', { partyId: 'pa', email: 'a@b.ge', role: 'owner' }],
    [(s) => s.invitePartyPortalAccess(WS, { partyId: 'pa', email: '<email>', role: 'member', sendEmail: true, lang: 'ka' }),
      'invitePartyPortalAccess', `${BASE}/party-portal/access`, 'POST',
      { partyId: 'pa', email: '<email>', role: 'member', sendEmail: true, lang: 'ka' }],
    [(s) => s.invitePartyPortalAccess(WS, { partyId: 'pa', email: '<email>', role: 'member', sendEmail: false }),
      'invitePartyPortalAccess', `${BASE}/party-portal/access`, 'POST',
      { partyId: 'pa', email: '<email>', role: 'member', sendEmail: false }],
    [(s) => s.invitePartyPortalAccess(WS, { partyId: 'pa', email: '<email>', role: 'member', lang: 'en' }),
      'invitePartyPortalAccess', `${BASE}/party-portal/access`, 'POST',
      { partyId: 'pa', email: '<email>', role: 'member', lang: 'en' }],
    [(s) => s.sendPartyPortalAccessEmail(WS, 'id/1'), 'sendPartyPortalAccessEmail',
      `${BASE}/party-portal/access/id%2F1/email`, 'POST', {}],
    [(s) => s.sendPartyPortalAccessEmail(WS, 'x', { template: 'partyPortalInvite', lang: 'ka', requestId: 'r', email: '<email>' }),
      'sendPartyPortalAccessEmail', `${BASE}/party-portal/access/x/email`, 'POST',
      { template: 'partyPortalInvite', lang: 'ka', requestId: 'r' }],
    [(s) => s.sendPartyPortalAccessEmail(WS, 'x', { template: 'partyPortalReminder', lang: 'en' }),
      'sendPartyPortalAccessEmail', `${BASE}/party-portal/access/x/email`, 'POST',
      { template: 'partyPortalReminder', lang: 'en' }],
    [(s) => s.listPartyPortalEmailSends(WS), 'listPartyPortalEmailSends', `${BASE}/email-sends`, 'GET'],
    [(s) => s.listPartyPortalEmailSends(WS, {
      template: 'partyPortalInvite', status: 'sent', from: '2026-11-01T00:00:00Z', to: '2026-12-01', limit: 10
    }), 'listPartyPortalEmailSends',
    `${BASE}/email-sends?template=partyPortalInvite&status=sent&from=2026-11-01T00%3A00%3A00Z&to=2026-12-01&limit=10`, 'GET'],
    [(s) => s.getPartyPortalEmailBrand('w/s'), 'getPartyPortalEmailBrand', '/storefront/w%2Fs/settings/email-brand', 'GET'],
    [(s) => s.setPartyPortalEmailBrand(WS, { name: 'Example' }), 'setPartyPortalEmailBrand',
      `${BASE}/settings/email-brand`, 'PUT', { name: 'Example' }],
    [(s) => s.revokePartyPortalAccess(WS, 'x1'), 'revokePartyPortalAccess', `${BASE}/party-portal/access/x1/revoke`, 'POST'],
    [(s) => s.listPartyPortalChangeRequests(WS, { status: 'proposed', partyId: 'pa', limit: 50 }),
      'listPartyPortalChangeRequests', `${BASE}/party-portal/change-requests?status=proposed&partyId=pa&limit=50`, 'GET'],
    [(s) => s.approvePartyPortalChangeRequest(WS, 'c1'), 'approvePartyPortalChangeRequest',
      `${BASE}/party-portal/change-requests/c1/approve`, 'POST'],
    [(s) => s.rejectPartyPortalChangeRequest(WS, 'c1', { reason: 'wrong price' }), 'rejectPartyPortalChangeRequest',
      `${BASE}/party-portal/change-requests/c1/reject`, 'POST', { reason: 'wrong price' }],
    [(s) => s.rejectPartyPortalChangeRequest(WS, 'c1'), 'rejectPartyPortalChangeRequest',
      `${BASE}/party-portal/change-requests/c1/reject`, 'POST', { reason: undefined }],
    [(s) => s.listPartyPortalSales(WS, 'pa', { from: '2026-11-01', to: '2026-12-01', skip: 50 }), 'listPartyPortalSales',
      `${BASE}/party-portal/parties/pa/sales?from=2026-11-01&to=2026-12-01&skip=50`, 'GET'],
    [(s) => s.getPartyPortalStatement(WS, 'pa', { from: '2026-11-01', to: '2026-12-01' }), 'getPartyPortalStatement',
      `${BASE}/party-portal/parties/pa/statement?from=2026-11-01&to=2026-12-01`, 'GET']
  ]
  const seen = new Set()
  for (const [run, name, path, method, body] of cases) {
    const { svc, call } = makeService()
    await run(svc)
    const [n, p, opts] = call.firstCall.args
    seen.add(n)
    t.equal(n, name, `${name} method name`)
    t.equal(p, path, `${name} path`)
    t.equal(opts.method, method, `${name} http method`)
    t.deepEqual(opts.body, body, `${name} body`)
    t.equal(opts.headers, undefined, `${name}: the platform session, never a customer header`)
    sandbox.restore()
  }
  t.deepEqual([...seen].sort(), [...STAFF].sort(), 'every staff method is covered')
  t.end()
})

test('required arguments refuse before any request', (t) => {
  const { svc, call } = makeService()
  const refuse = [
    [() => svc.invitePartyPortalAccess(WS, { partyId: 'pa', email: '<email>', sendEmail: 'true' }), /sendEmail/],
    [() => svc.invitePartyPortalAccess(WS, { partyId: 'pa', email: '<email>', lang: false }), /lang/],
    [() => svc.sendPartyPortalAccessEmail('', 'id'), /workspaceId/],
    [() => svc.sendPartyPortalAccessEmail(WS, ''), /accessId/],
    [() => svc.listPartyPortalEmailSends(''), /workspaceId/],
    [() => svc.getPartyPortalEmailBrand(''), /workspaceId/],
    [() => svc.setPartyPortalEmailBrand('', {}), /workspaceId/],
    [() => svc.setPartyPortalEmailBrand(WS), /brand/],
    [() => svc.getPortalMe(WS), /customerToken/],
    [() => svc.getPortalMe('', TOK), /workspaceId/],
    [() => svc.listPortalProducts(WS, null), /customerToken/],
    [() => svc.getPortalProduct(WS, '', TOK), /productId/],
    [() => svc.getPortalStatement(WS, TOK, { from: '2026-11-01' }), /to is required/],
    [() => svc.getPortalStatement(WS, TOK), /from is required/],
    [() => svc.getPortalAgreement(WS, undefined, TOK), /agreementId/],
    [() => svc.acceptPortalAgreement(WS, 'a1', TOK, {}), /signerName/],
    [() => svc.acceptPortalAgreement(WS, 'a1', undefined, { signerName: 'N' }), /customerToken/],
    [() => svc.acceptPortalAgreement(WS, 'a1', TOK, { signerName: 'N' }), /expectUpdatedAt/],
    [() => svc.proposePortalChange(WS, TOK), /change is required/],
    [() => svc.proposePortalChange(WS, TOK, []), /change is required/],
    [() => svc.proposePortalChange(WS, TOK, { kind: 'party.delete' }), /change\.kind must be one of/],
    [() => svc.proposePortalChange(WS, '', { kind: 'product.create', fields: {} }), /customerToken/],
    [() => svc.listPortalContent(WS, '', TOK), /name is required/],
    [() => svc.listPortalContent(WS, 'announcement'), /customerToken/],
    [() => svc.getPortalContent(WS, 'announcement', '', TOK), /contentId/],
    [() => svc.getPortalContent(WS, 'announcement', 'c1'), /customerToken/],
    [() => svc.listPortalColleagues(WS), /customerToken/],
    [() => svc.invitePortalColleague(WS, TOK), /email/],
    [() => svc.invitePortalColleague(WS, '', { email: 'a@b.ge' }), /customerToken/],
    [() => svc.revokePortalColleague(WS, '', TOK), /colleagueId/],
    [() => svc.revokePortalColleague(WS, 'x1'), /customerToken/],
    [() => svc.acceptPortalInvite(WS, '', TOK), /inviteId/],
    [() => svc.acceptPortalInvite(WS, 'x1'), /customerToken/],
    [() => svc.declinePortalInvite(WS, '', TOK), /inviteId/],
    [() => svc.declinePortalInvite(WS, 'x1'), /customerToken/],
    [() => svc.setPartyPortalSettings(WS), /settings is required/],
    [() => svc.setPartyPortalSettings(WS, []), /settings is required/],
    [() => svc.invitePartyPortalAccess(WS, { email: 'a@b.ge' }), /partyId/],
    [() => svc.invitePartyPortalAccess(WS, { partyId: 'pa' }), /email/],
    [() => svc.revokePartyPortalAccess(WS), /accessId/],
    [() => svc.approvePartyPortalChangeRequest(WS, ''), /changeRequestId/],
    [() => svc.rejectPartyPortalChangeRequest(WS), /changeRequestId/],
    [() => svc.listPartyPortalSales(WS), /partyId/],
    [() => svc.getPartyPortalStatement(WS, 'pa', { to: '2026-12-01' }), /from is required/]
  ]
  for (const [run, rx] of refuse) t.throws(run, rx, String(rx))
  t.equal(call.callCount, 0, 'no request left the SDK')
  sandbox.restore()
  t.end()
})

test('identity rule, flat exposure and registration', async (t) => {
  const base = new BaseService({})
  for (const m of OUTSIDE) {
    t.equal(base._requiresInit(m), false, `${m} never attaches the platform session`)
    t.equal(SERVICE_METHODS[m], 'partyPortal', `${m} is flat-exposed on partyPortal`)
  }
  for (const m of STAFF) {
    t.equal(base._requiresInit(m), true, `${m} needs the platform session`)
    t.equal(SERVICE_METHODS[m], 'partyPortal', `${m} is flat-exposed on partyPortal`)
  }
  const own = Object.getOwnPropertyNames(PartyPortalService.prototype).filter((n) => n !== 'constructor')
  t.deepEqual(own.sort(), [...OUTSIDE, ...STAFF].sort(), 'the class has exactly the contract methods')
  t.equal(SERVICE_REGISTRY.partyPortal.className, 'PartyPortalService', 'registry entry')
  t.equal(await SERVICE_REGISTRY.partyPortal.load(), services.PartyPortalService, 'the registry loads the class')
  t.equal(typeof entry.createPartyPortalService, 'function', 'the factory is on the main entry')
  t.ok(entry.createPartyPortalService({}) instanceof PartyPortalService, 'the factory builds the service')
  t.end()
})

// Through the real _call → _request → fetch: the URL, the header that leaves
// the SDK, the envelope unwrap, and the error a consumer reads.
const realService = () => {
  const svc = new PartyPortalService({})
  svc._apiUrl = 'https://api.test'
  svc._ready = true
  svc._tokenManager = {
    ensureValidToken: sandbox.stub().resolves('platform-jwt'),
    getAuthHeader: () => 'Bearer platform-jwt'
  }
  return svc
}
const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

test('wire: an outside read sends only the customer token and unwraps the envelope', async (t) => {
  const svc = realService()
  const fetch = sandbox.stub(globalThis, 'fetch').resolves(json(200, { success: true, data: { party: { id: 'pa' } } }))
  const out = await svc.getPortalMe(WS, TOK)
  t.deepEqual(out, { party: { id: 'pa' } }, 'data unwrapped')
  const [url, init] = fetch.firstCall.args
  t.equal(url, `https://api.test/core/storefront/${WS}/portal/me`)
  t.equal(init.headers.Authorization, `Bearer ${TOK}`, 'the customer token, not the session')
  t.equal(init.headers['Content-Type'], undefined, 'a read sends no Content-Type (no preflight)')
  t.equal(svc._tokenManager.ensureValidToken.callCount, 0, 'the platform session is never touched')
  sandbox.restore()
  t.end()
})

test('wire: a staff write rides the platform session', async (t) => {
  const svc = realService()
  const fetch = sandbox.stub(globalThis, 'fetch').resolves(json(201, { success: true, data: { access: { id: 'x1' }, existing: false } }))
  const out = await svc.invitePartyPortalAccess(WS, { partyId: 'pa', email: 'a@b.ge' })
  t.deepEqual(out, { access: { id: 'x1' }, existing: false })
  const [url, init] = fetch.firstCall.args
  t.equal(url, `https://api.test/core/storefront/${WS}/party-portal/access`)
  t.equal(init.method, 'POST')
  t.equal(init.headers.Authorization, 'Bearer platform-jwt', 'the session token')
  t.deepEqual(JSON.parse(init.body), { partyId: 'pa', email: 'a@b.ge' }, 'role left out → server default')
  sandbox.restore()
  t.end()
})

test('wire: a refused call throws with err.status and the server body on err.cause', async (t) => {
  const svc = realService()
  sandbox.stub(globalThis, 'fetch').resolves(
    json(400, { error: 'field_not_proposable', message: 'field not proposable', details: ['distributorId'] })
  )
  try {
    await svc.proposePortalChange(WS, TOK, { kind: 'product.update', productId: 'p1', fields: { distributorId: 'x' } })
    t.fail('should throw')
  } catch (err) {
    t.equal(err.status, 400)
    t.equal(err.cause.error, 'field_not_proposable')
    t.deepEqual(err.cause.details, ['distributorId'])
  }
  sandbox.restore()
  t.end()
})
