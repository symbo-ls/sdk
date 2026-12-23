import test from 'tape'
import sinon from 'sinon'
import { WorkspaceProjectService } from '../../WorkspaceProjectService.js'

const sandbox = sinon.createSandbox()
const address = async (filter, options) => {
  const svc = new WorkspaceProjectService()
  sandbox.stub(svc, '_requireReady').resolves()
  svc._context = { activeWorkspaceId: 'ws-1' }
  const request = sandbox.stub(svc, '_request').resolves({ success: true, data: [], pagination: {} })
  await svc.records.list(filter, options)
  sandbox.restore()
  return new URL(request.firstCall.args[0], 'https://api.test')
}

test('records.list: `where` goes out as one exact filter on a field of `data`', async (t) => {
  const url = await address({ collection: 'product_attribute_values' }, { limit: 100, where: { attributeId: 'a&b=c' } })
  t.equal(url.pathname, '/workspaces/ws-1/records')
  t.deepEqual([...url.searchParams], [
    ['collection', 'product_attribute_values'],
    ['limit', '100'],
    ['where[data.attributeId]', 'a&b=c'],
  ])
  t.end()
})

test('records.list: only the own fields of `where` go out', async (t) => {
  const where = Object.assign(Object.create({ other: 'x' }), { attributeId: '1', productId: '2' })
  const url = await address({ collection: 'c' }, { where })
  t.deepEqual([...url.searchParams], [['collection', 'c'], ['where[data.attributeId]', '1'], ['where[data.productId]', '2']])
  t.end()
})

test('records.list: without `where` the address is what it was', async (t) => {
  t.equal((await address({ collection: 'x' }, { limit: 5 })).search, '?collection=x&limit=5')
  t.equal((await address({ collection: 'x' }, { limit: 5, where: null })).search, '?collection=x&limit=5')
  t.equal((await address(null, undefined)).search, '')
  t.end()
})
