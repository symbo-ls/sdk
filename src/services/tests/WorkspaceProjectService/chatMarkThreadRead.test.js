import test from 'tape'
import sinon from 'sinon'
import { WorkspaceProjectService } from '../../WorkspaceProjectService.js'
import { createEntityDispatcher } from '../../EntityDispatcher.js'

// Per-thread read marker — the SDK half of the server route
// POST /chat/channels/:id/members/:userId/thread-read:
//   (a) chat.markThreadRead posts { threadRootId, lastReadAt } to the
//       per-member route, with channel id and email encoded;
//   (b) sdk.execute('workspaceProject.chat.members', 'markThreadRead', …)
//       maps flat args to it, defaulting lastReadAt to now.

const sandbox = sinon.createSandbox()

const makeService = () => {
  const svc = new WorkspaceProjectService()
  sandbox.stub(svc, '_requireReady').resolves()
  return svc
}

test('chat.markThreadRead POSTs { threadRootId, lastReadAt } to …/members/:userId/thread-read', async (t) => {
  t.plan(4)
  const svc = makeService()
  const wsStub = sandbox.stub(svc, '_ws').resolves({ data: [] })
  await svc.chat.markThreadRead('chan/1', 'ana%41@x.com', 'm-9', '2026-12-01T10:00:00.000Z')
  const [methodName, endpoint, opts] = wsStub.firstCall.args
  t.equal(methodName, 'chat.markThreadRead', 'methodName tag')
  t.equal(
    endpoint,
    '/chat/channels/chan%2F1/members/ana%2541%40x.com/thread-read',
    'channel id and email are encoded once'
  )
  t.equal(opts.method, 'POST', 'POST')
  t.deepEqual(opts.body, { threadRootId: 'm-9', lastReadAt: '2026-12-01T10:00:00.000Z' })
  sandbox.restore()
  t.end()
})

test("sdk.execute('workspaceProject.chat.members', 'markThreadRead') maps flat args", async (t) => {
  t.plan(4)
  const calls = []
  const execute = createEntityDispatcher({
    getService: () => ({
      chat: {
        markThreadRead: (...args) => {
          calls.push(args)
          return Promise.resolve({ data: [] })
        }
      }
    })
  })
  await execute('workspaceProject.chat.members', 'markThreadRead', {
    channelId: 'c1',
    userId: 'a@b.com',
    threadRootId: 'm-1',
    lastReadAt: '2026-12-01T10:00:00.000Z'
  })
  const before = Date.now()
  await execute('workspaceProject.chat.members', 'markThreadRead', {
    channelId: 'c2',
    userId: 'a@b.com',
    threadRootId: 'm-2'
  })
  t.deepEqual(calls[0], ['c1', 'a@b.com', 'm-1', '2026-12-01T10:00:00.000Z'])
  t.deepEqual(calls[1].slice(0, 3), ['c2', 'a@b.com', 'm-2'])
  t.equal(typeof calls[1][3], 'string', 'lastReadAt defaults to an ISO string')
  t.ok(Date.parse(calls[1][3]) >= before - 1000, 'the default is now')
  t.end()
})

// "Mark as read" reads the channel's threads in the SAME request:
//   (c) chat.markRead sends { lastReadAt, threads: true } only when asked;
//       a plain read and "Mark as unread" send { lastReadAt } as before;
//   (d) the dispatcher passes `threads` through (true only for true).
test('chat.markRead adds threads: true to the body only when asked', async (t) => {
  const svc = makeService()
  const wsStub = sandbox.stub(svc, '_ws').resolves({ data: [] })
  await svc.chat.markRead('c1', 'a@b.com', '2026-12-01T10:00:00.000Z', true)
  await svc.chat.markRead('c1', 'a@b.com', '2026-12-01T10:00:00.000Z')
  const [name, endpoint, opts] = wsStub.firstCall.args
  t.equal(name, 'chat.markRead', 'methodName tag')
  t.equal(endpoint, '/chat/channels/c1/members/a%40b.com/read', 'the read route')
  t.deepEqual(opts.body, { lastReadAt: '2026-12-01T10:00:00.000Z', threads: true })
  t.deepEqual(wsStub.secondCall.args[2].body, { lastReadAt: '2026-12-01T10:00:00.000Z' })
  sandbox.restore()
  t.end()
})

test("sdk.execute('workspaceProject.chat.members', 'markRead') passes threads", async (t) => {
  const calls = []
  const execute = createEntityDispatcher({
    getService: () => ({
      chat: {
        markRead: (...args) => {
          calls.push(args)
          return Promise.resolve({ data: [] })
        }
      }
    })
  })
  const at = '2026-12-01T10:00:00.000Z'
  await execute('workspaceProject.chat.members', 'markRead', { channelId: 'c1', userId: 'a@b.com', lastReadAt: at, threads: true })
  await execute('workspaceProject.chat.members', 'markRead', { channelId: 'c1', userId: 'a@b.com', lastReadAt: at })
  await execute('workspaceProject.chat.members', 'markRead', { channelId: 'c1', userId: 'a@b.com', lastReadAt: at, threads: 'yes' })
  t.deepEqual(calls[0], ['c1', 'a@b.com', at, true])
  t.deepEqual(calls[1], ['c1', 'a@b.com', at, false])
  t.deepEqual(calls[2], ['c1', 'a@b.com', at, false], 'only true counts')
  t.end()
})
