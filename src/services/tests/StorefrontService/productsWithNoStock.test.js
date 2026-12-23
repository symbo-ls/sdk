import test from 'tape'
import sinon from 'sinon'
import { StorefrontService } from '../../StorefrontService.js'

const sandbox = sinon.createSandbox()
const address = async (...args) => {
  const svc = new StorefrontService()
  sandbox.stub(svc, '_requireReady').returns(undefined)
  const call = sandbox.stub(svc, '_call').resolves([])
  await svc.listStorefrontProducts(...args)
  sandbox.restore()
  return call.firstCall.args[1]
}

test('listStorefrontProducts: includeOutOfStock: true goes out as the text true, beside the other options', async (t) => {
  t.equal(
    await address('ws1', { category: 'c1', limit: 300, page: 2, includeOutOfStock: true }),
    '/storefront/ws1/products?category=c1&limit=300&page=2&includeOutOfStock=true'
  )
  t.equal(await address('ws1', { includeOutOfStock: true }), '/storefront/ws1/products?includeOutOfStock=true')
  t.end()
})

test('listStorefrontProducts: any other value, and no value, leaves the address as it was', async (t) => {
  for (const includeOutOfStock of [undefined, null, false, 'true', 'false', 1, 0, '', {}, [true]]) {
    t.equal(
      await address('ws1', { limit: 300, includeOutOfStock }),
      '/storefront/ws1/products?limit=300',
      JSON.stringify(includeOutOfStock)
    )
  }
  t.equal(await address('ws1'), '/storefront/ws1/products')
  t.end()
})
