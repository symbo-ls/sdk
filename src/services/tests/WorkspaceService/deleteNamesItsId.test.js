import test from 'tape'
import sinon from 'sinon'
import { OrganizationService } from '../../OrganizationService.js'
import { ProjectService } from '../../ProjectService.js'
import { WorkspaceService } from '../../WorkspaceService.js'

// The delete of a workspace, a project or an organization names its id in the
// body too: the server answers 428 `confirm_required` without it.
const sandbox = sinon.createSandbox()
const calls = async (Service, run) => {
  const svc = new Service()
  svc._ready = true
  sandbox.stub(svc, '_requireReady').returns(undefined)
  const request = sandbox.stub(svc, '_request').resolves({ success: true, data: {} })
  await run(svc)
  sandbox.restore()
  const [endpoint, options] = request.firstCall.args
  return { count: request.callCount, endpoint, method: options.method, body: options.body }
}

for (const [name, Service, run, endpoint] of [
  ['deleteWorkspace', WorkspaceService, (svc) => svc.deleteWorkspace('id-1'), '/workspaces/id-1'],
  ['removeProject', ProjectService, (svc) => svc.removeProject('id-1'), '/projects/id-1'],
  ['deleteOrganization', OrganizationService, (svc) => svc.deleteOrganization('id-1'), '/organizations/id-1'],
  ['deleteOrganization, a dry run', OrganizationService, (svc) => svc.deleteOrganization('id-1', { mode: 'hard', dryRun: true }), null],
]) {
  test(`${name}: the body names the id`, async (t) => {
    const call = await calls(Service, run)
    t.equal(call.count, 1, 'one request')
    t.equal(call.method, 'DELETE')
    if (endpoint) t.equal(call.endpoint, endpoint)
    else t.ok(call.endpoint.startsWith('/organizations/id-1?'), 'the address with its query')
    t.equal(call.body, '{"confirm":"id-1"}', 'the id, and nothing else')
    t.end()
  })
}

test('the confirm leaves as a JSON body, one request for each delete', async (t) => {
  const original = globalThis.fetch
  const sent = []
  globalThis.fetch = async (url, options) => {
    sent.push([new URL(url).pathname, options.method, options.headers['Content-Type'], options.body])
    return { ok: true, status: 200, json: async () => ({ success: true, data: {} }) }
  }
  try {
    for (const [Service, method] of [[WorkspaceService, 'deleteWorkspace'], [ProjectService, 'removeProject'], [OrganizationService, 'deleteOrganization']]) {
      const svc = new Service()
      svc._apiUrl = 'https://api.test'
      svc._ready = true
      await svc[method]('id-1')
    }
  } finally {
    globalThis.fetch = original
  }
  t.deepEqual(sent, ['workspaces', 'projects', 'organizations'].map((parent) => [
    `/core/${parent}/id-1`, 'DELETE', 'application/json', '{"confirm":"id-1"}'
  ]))
  t.end()
})
