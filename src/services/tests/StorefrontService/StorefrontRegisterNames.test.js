import test from 'tape'
import sinon from 'sinon'
import { StorefrontService } from '../../StorefrontService.js'

// registerStorefrontCustomer threads optional `firstName` / `lastName` into
// the POST body ONLY when the caller gives them. Without them the body must
// stay exactly what it was before (same keys, same order, same JSON), so
// existing callers see no change on the wire.

const sandbox = sinon.createSandbox()
const WS = '6aee1fc92f79c854c992389c'

const makeService = () => {
  const svc = new StorefrontService()
  sandbox.stub(svc, '_requireReady').returns(undefined)
  const call = sandbox.stub(svc, '_call').resolves({})
  return { svc, call }
}

const BASE = {
  phone: '+995500000001',
  email: 'nino@example.test',
  fullName: 'Nino Beridze',
  password: 'Str0ng!Pass',
  birthDate: '1990-01-01',
  identificationNumber: '01001000001'
}

test('registerStorefrontCustomer: firstName + lastName reach the body when given', async (t) => {
  const { svc, call } = makeService()
  await svc.registerStorefrontCustomer(WS, { ...BASE, firstName: 'Nino', lastName: 'Beridze' })
  const [name, path, opts] = call.firstCall.args
  t.equal(name, 'registerStorefrontCustomer')
  t.equal(path, `/storefront/${WS}/auth/register`)
  t.equal(opts.method, 'POST')
  t.equal(opts.body.firstName, 'Nino', 'firstName in body')
  t.equal(opts.body.lastName, 'Beridze', 'lastName in body')
  t.deepEqual(opts.body, { ...BASE, firstName: 'Nino', lastName: 'Beridze' }, 'full body')
  sandbox.restore()
  t.end()
})

test('registerStorefrontCustomer: only one name given → only that key is added', async (t) => {
  const { svc, call } = makeService()
  await svc.registerStorefrontCustomer(WS, { ...BASE, firstName: 'Nino' })
  const { body } = call.firstCall.args[2]
  t.equal(body.firstName, 'Nino')
  t.notOk(Object.prototype.hasOwnProperty.call(body, 'lastName'), 'no lastName key')
  sandbox.restore()
  t.end()
})

test('registerStorefrontCustomer: body unchanged when no names are given', async (t) => {
  const { svc, call } = makeService()
  await svc.registerStorefrontCustomer(WS, { ...BASE })
  const { body } = call.firstCall.args[2]
  t.deepEqual(Object.keys(body), ['phone', 'email', 'fullName', 'password', 'birthDate', 'identificationNumber'], 'same keys, same order')
  t.deepEqual(body, BASE, 'same values')
  t.equal(JSON.stringify(body), JSON.stringify(BASE), 'same JSON on the wire')
  sandbox.restore()
  t.end()
})

test('registerStorefrontCustomer: partial payload keeps today\'s undefined keys and adds no name keys', async (t) => {
  const { svc, call } = makeService()
  await svc.registerStorefrontCustomer(WS, { phone: '+995500000001', fullName: 'Nino', password: 'Str0ng!Pass' })
  const { body } = call.firstCall.args[2]
  t.deepEqual(Object.keys(body), ['phone', 'email', 'fullName', 'password', 'birthDate', 'identificationNumber'], 'same six keys')
  t.equal(JSON.stringify(body), '{"phone":"+995500000001","fullName":"Nino","password":"Str0ng!Pass"}', 'same JSON as before')
  sandbox.restore()
  t.end()
})
