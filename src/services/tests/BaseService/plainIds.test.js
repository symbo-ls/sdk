import test from 'tape'
import sinon from 'sinon'
import { BaseService, __inflightGetsForTests } from '../../BaseService.js'
import { WorkspaceProjectService } from '../../WorkspaceProjectService.js'
import { ProjectService } from '../../ProjectService.js'

// An id is one part of an address. A value that fetch() would rewrite (dots,
// a slash the other way, a `#`, a control character, nothing at all) is
// refused before a request leaves.
const NOT_PLAIN = ['.', '..', '%2e', '%2E%2e', '.%2e', ' ', '.. ', '#', 'a#b', '\\', 'a\\b', '..\t', '\n', 'a\u0001']
const PLAIN = ['6aadb5e0d03299e6a0719dcc', 'a.b', '...', '.env', 'v1..2', 'own%2Fer', 'ქართული', 'a b', '%252e']

const withFetch = async (fn) => {
  const original = globalThis.fetch
  const stub = sinon.stub().callsFake(async () => ({
    ok: true, status: 200, json: async () => ({ success: true, data: {} }), text: async () => '{"success":true,"data":{}}'
  }))
  globalThis.fetch = stub
  try {
    await fn(stub)
  } finally {
    globalThis.fetch = original
    __inflightGetsForTests.clear()
  }
}
const make = (Service) => {
  const svc = new Service()
  svc._apiUrl = 'https://api.test'
  svc._ready = true
  svc._context = { activeWorkspaceId: 'ws-1' }
  return svc
}
const refused = async (run) => {
  try {
    await run()
    return false
  } catch (error) {
    return /not a plain id/.test(error.message)
  }
}

test('an id that is not a plain id is refused, at the end and in the middle, and nothing is sent', async (t) => {
  await withFetch(async (fetch) => {
    const svc = make(BaseService)
    for (const id of NOT_PLAIN) {
      t.ok(await refused(() => svc._request(`/things/${id}`, { method: 'DELETE' })), `at the end: ${JSON.stringify(id)}`)
      t.ok(await refused(() => svc._request(`/things/${id}/parts/1`)), `in the middle: ${JSON.stringify(id)}`)
      t.ok(await refused(() => svc._request(`/things/${id}?hard=true`)), `before a query: ${JSON.stringify(id)}`)
    }
    t.ok(await refused(() => svc._request('/things/')), 'an empty id at the end')
    t.equal(fetch.callCount, 0, 'no request left')
  })
  t.end()
})

test('a refused address does not start a token refresh', async (t) => {
  await withFetch(async () => {
    const svc = make(BaseService)
    let asked = 0
    svc._tokenManager = { ensureValidToken: async () => { asked += 1; return 'tok' }, getAuthHeader: () => 'Bearer tok', hasTokens: () => true }
    await svc._request('/things/a')
    t.ok(asked > 0, 'a call that goes out asks for the token')
    asked = 0
    t.ok(await refused(() => svc._request('/things/..')))
    t.equal(asked, 0)
  })
  t.end()
})

test('a plain id goes out as it is, and a query may hold anything', async (t) => {
  await withFetch(async (fetch) => {
    const svc = make(BaseService)
    for (const id of PLAIN) await svc._request(`/things/${id}/parts/${id}`, { method: 'DELETE' })
    await svc._request('/things?next=/../x&back=\\&mark=..#', { method: 'POST' })
    await svc._request('/things')
    t.equal(fetch.callCount, PLAIN.length + 2, 'each one left')
    PLAIN.forEach((id, i) => {
      const sent = fetch.getCall(i).args[0]
      t.equal(sent, `https://api.test/core/things/${id}/parts/${id}`, `the text of the address: ${id}`)
      t.equal(new URL(sent).pathname.split('/').length, 6, `the address keeps its parts: ${id}`)
    })
  })
  t.end()
})

test('through the methods: a record, a project', async (t) => {
  await withFetch(async (fetch) => {
    const records = make(WorkspaceProjectService).records
    for (const id of ['..', '.', '']) {
      t.ok(await refused(() => records.get(id)), `records.get ${JSON.stringify(id)}`)
      t.ok(await refused(() => records.update(id, { data: {} })), `records.update ${JSON.stringify(id)}`)
      t.ok(await refused(() => records.remove(id)), `records.remove ${JSON.stringify(id)}`)
    }
    t.ok(await refused(() => make(ProjectService).removeProject('..')), 'removeProject')
    t.equal(fetch.callCount, 0, 'no request left')
  })
  t.end()
})
