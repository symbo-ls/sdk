import test from 'tape'
import sinon from 'sinon'
import { WorkspaceService } from '../../WorkspaceService.js'
import { createEntityDispatcher } from '../../EntityDispatcher.js'
import { SERVICE_METHODS } from '../../../utils/services.js'

// leaveWorkspace — POST /core/workspaces/:workspaceId/leave. The caller ends
// their own membership of ONE workspace (the organization has its own leave).
// Self only: the user is the token's, never a body or path id. Refusals: 409
// `last_owner_cannot_leave`, 409 `no_direct_membership`, 404
// `workspace_not_found`. Paths stay literal at the call site (drift analyzer).

const sandbox = sinon.createSandbox()

const makeService = () => {
  const svc = new WorkspaceService()
  sandbox.stub(svc, '_requireReady').resolves()
  return svc
}

test.onFinish(() => sandbox.restore())

test('leaveWorkspace POSTs /workspaces/:workspaceId/leave with no body', async t => {
  const svc = makeService()
  const data = { workspaceId: 'ws1', remainingRole: null }
  const stub = sandbox.stub(svc, '_request').resolves({ success: true, data })
  const out = await svc.leaveWorkspace('ws1')
  const [path, opts] = stub.firstCall.args
  t.equal(path, '/workspaces/ws1/leave', 'literal path')
  t.equal(opts.method, 'POST', 'POST')
  t.equal(opts.methodName, 'leaveWorkspace', 'methodName')
  t.equal(opts.body, undefined, 'no body: the server leaves the caller only')
  t.deepEqual(out, data, 'the envelope data comes back')
  sandbox.restore()
  t.end()
})

test('leaveWorkspace needs a workspace id and sends nothing without one', async t => {
  const svc = makeService()
  const stub = sandbox.stub(svc, '_request')
  try {
    await svc.leaveWorkspace()
    t.fail('should reject')
  } catch (error) {
    t.match(error.message, /workspaceId is required/)
  }
  t.equal(stub.callCount, 0, 'no request')
  sandbox.restore()
  t.end()
})

test('leaveWorkspace passes the 409 refusal through with its code', async t => {
  const svc = makeService()
  const body = { success: false, error: 'last_owner_cannot_leave', code: 'last_owner_cannot_leave', message: 'You are the last owner of this workspace.' }
  const refusal = new Error(body.message, { cause: body })
  refusal.status = 409
  sandbox.stub(svc, '_request').rejects(refusal)
  try {
    await svc.leaveWorkspace('ws1')
    t.fail('leave should reject')
  } catch (error) {
    t.match(error.message, /last owner/)
    t.equal(error.cause?.cause?.code ?? error.cause?.code, 'last_owner_cannot_leave', 'the code survives')
  }
  sandbox.restore()
  t.end()
})

test('leaveWorkspace is flat-exposed and reachable through execute', async t => {
  t.equal(SERVICE_METHODS.leaveWorkspace, 'workspace', 'sdk.leaveWorkspace')
  const svc = makeService()
  const stub = sandbox.stub(svc, '_request').resolves({ success: true, data: {} })
  const execute = createEntityDispatcher({ getService: (name) => (name === 'workspace' ? svc : null) })
  await execute('workspace', 'leave', { workspaceId: 'ws1' })
  await execute('workspace', 'leave', { id: 'ws2' })
  t.deepEqual(stub.getCalls().map((c) => [c.args[0], c.args[1].method]), [
    ['/workspaces/ws1/leave', 'POST'],
    ['/workspaces/ws2/leave', 'POST']
  ])
  sandbox.restore()
  t.end()
})
