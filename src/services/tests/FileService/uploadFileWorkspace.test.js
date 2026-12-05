import test from 'tape'
import sinon from 'sinon'
import { FileService } from '../../FileService.js'

// uploadFile's workspace-file options: { visibility: 'workspace', workspaceId,
// minRole }. A workspace file belongs to a workspace, not a project: the
// context project is not added, a projectId is refused, and bad values throw
// before any request.

const WS = '65c0000000000000000000b1'
const CTX_PROJECT = '65c0000000000000000000d1'

const sandbox = sinon.createSandbox()

const makeService = () => {
  const svc = new FileService({ context: { project: { id: CTX_PROJECT } } })
  sandbox.stub(svc, '_requireReady').returns()
  const request = sandbox.stub(svc, '_request').resolves({ success: true, data: { id: 'f' } })
  return { svc, request }
}

const blob = () => new Blob(['%PDF'], { type: 'application/pdf' })

test('uploadFile: a workspace file sends visibility, workspaceId and minRole, and no project', async (t) => {
  const { svc, request } = makeService()
  await svc.uploadFile(blob(), { visibility: 'workspace', workspaceId: WS, minRole: 'admin' })
  const [endpoint, init] = request.firstCall.args
  const form = init.body
  t.equal(endpoint, '/files/upload')
  t.equal(form.get('visibility'), 'workspace')
  t.equal(form.get('workspaceId'), WS)
  t.equal(form.get('minRole'), 'admin')
  t.equal(form.get('projectId'), null, 'the context project is not attached')
  sandbox.restore()
  t.end()
})

test('uploadFile: bad workspace-file options throw before any request', async (t) => {
  const cases = [
    [{ visibility: 'workspace', minRole: 'admin' }, /workspaceId/],
    [{ visibility: 'workspace', workspaceId: 'abc', minRole: 'admin' }, /workspaceId/],
    [{ visibility: 'workspace', workspaceId: { $ne: null }, minRole: 'admin' }, /workspaceId/],
    [{ visibility: 'workspace', workspaceId: WS }, /minRole/],
    [{ visibility: 'workspace', workspaceId: WS, minRole: 'root' }, /minRole/],
    [{ visibility: 'workspace', workspaceId: WS, minRole: 'admin', projectId: CTX_PROJECT }, /no projectId/],
    [{ visibility: 'public', minRole: 'admin' }, /minRole needs/]
  ]
  for (const [options, rx] of cases) {
    const { svc, request } = makeService()
    try {
      await svc.uploadFile(blob(), options)
      t.fail(`${JSON.stringify(options)} must throw`)
    } catch (err) {
      t.match(err.message, rx, JSON.stringify(options))
    }
    t.equal(request.callCount, 0, 'no request')
    sandbox.restore()
  }
  t.end()
})

test('uploadFile: other uploads are unchanged (context project attached, no workspace fields)', async (t) => {
  const { svc, request } = makeService()
  await svc.uploadFile(blob(), { visibility: 'private', workspaceId: WS })
  const form = request.firstCall.args[1].body
  t.equal(form.get('projectId'), CTX_PROJECT, 'context project as before')
  t.equal(form.get('visibility'), 'private')
  t.equal(form.get('workspaceId'), null, 'workspaceId is only sent for a workspace file')
  t.equal(form.get('minRole'), null)
  sandbox.restore()
  t.end()
})

test('uploadImage / uploadDocument pass the workspace-file options through', async (t) => {
  const { svc, request } = makeService()
  const pdf = new Blob(['%PDF'], { type: 'application/pdf' })
  await svc.uploadDocument(pdf, { visibility: 'workspace', workspaceId: WS, minRole: 'editor' })
  const form = request.firstCall.args[1].body
  t.equal(form.get('minRole'), 'editor')
  t.equal(form.get('workspaceId'), WS)
  sandbox.restore()
  t.end()
})

test('uploadProjectFile refuses a workspace file before any request', async (t) => {
  const { svc, request } = makeService()
  try {
    await svc.uploadProjectFile(blob(), { key: 'a.pdf', visibility: 'workspace', workspaceId: WS, minRole: 'admin' })
    t.fail('must throw')
  } catch (err) {
    t.match(err.message, /project file/)
  }
  t.equal(request.callCount, 0)
  sandbox.restore()
  t.end()
})
