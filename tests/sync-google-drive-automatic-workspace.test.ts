import assert from 'node:assert/strict'
import test from 'node:test'
import { discoverOrCreateGoogleDriveAutomaticWorkspace } from '../src/main/database/sync-google-drive-automatic-workspace.ts'

const token = 'google_access_token_value_long_enough_for_validation'
const workspaceId = '33333333-3333-4333-8333-333333333333'
const fileId = 'drive_workspace_123456789'

function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}
function workspace(id = workspaceId, file = fileId): Record<string, unknown> {
  return {
    id: file,
    name: 'brotherhood-movie-center-workspace-v1.json',
    mimeType: 'application/json',
    trashed: false,
    createdTime: '2026-12-25T10:00:00.000Z',
    appProperties: { productId: 'brotherhood-movie-center', protocolVersion: '1', workspaceId: id }
  }
}

function manifest(id = workspaceId): Record<string, unknown> {
  return {
    productId: 'brotherhood-movie-center',
    protocolVersion: 1,
    workspaceId: id,
    createdAt: '2026-12-25T10:00:00.000Z'
  }
}

test('automatic workspace discovery returns the existing hidden account workspace without creating another', async () => {
  let calls = 0
  const found = await discoverOrCreateGoogleDriveAutomaticWorkspace({
    accessToken: token,
    fetcher: async (input, init) => {
      calls += 1
      const url = new URL(String(input))
      if (url.pathname.endsWith('/' + fileId)) {
        assert.equal(url.searchParams.get('alt'), 'media')
        return response(manifest())
      }
      assert.equal(url.searchParams.get('spaces'), 'appDataFolder')
      assert.match(url.searchParams.get('q') ?? '', /'appDataFolder' in parents/)
      assert.equal(init?.method, undefined)
      return response({ files: [workspace()] })
    }
  })
  assert.equal(calls, 2)
  assert.equal(found.fileId, fileId)
  assert.equal(found.workspaceId, workspaceId)
})

test('automatic workspace creation uses Drive appDataFolder and verifies the created workspace', async () => {
  let listCalls = 0
  let uploadBody = ''
  const found = await discoverOrCreateGoogleDriveAutomaticWorkspace({
    accessToken: token,
    fetcher: async (_input, init) => {
      const url = new URL(String(_input))
      if (url.pathname.endsWith('/' + fileId) && url.searchParams.get('alt') === 'media') {
        const createdWorkspaceId = /"workspaceId":"([0-9a-f-]{36})"/.exec(uploadBody)?.[1]
        assert.ok(createdWorkspaceId)
        return response(manifest(createdWorkspaceId))
      }
      if (init?.method === 'POST') {
        uploadBody = Buffer.from(init.body as Uint8Array).toString('utf8')
        assert.match(new Headers(init.headers).get('content-type') ?? '', /^multipart\/related; boundary=bmc_workspace_/)
        assert.match(uploadBody, /"parents":\["appDataFolder"\]/)
        const createdWorkspaceId = /"workspaceId":"([0-9a-f-]{36})"/.exec(uploadBody)?.[1]
        assert.ok(createdWorkspaceId)
        return response(workspace(createdWorkspaceId))
      }
      listCalls += 1
      if (listCalls === 1) return response({ files: [] })
      const createdWorkspaceId = /"workspaceId":"([0-9a-f-]{36})"/.exec(uploadBody)?.[1]
      assert.ok(createdWorkspaceId)
      return response({ files: [workspace(createdWorkspaceId)] })
    }
  })
  assert.equal(listCalls, 2)
  assert.equal(found.fileId, fileId)
  assert.match(uploadBody, /"protocolVersion":1/)
})

test('automatic workspace discovery refuses duplicate workspaces rather than selecting one', async () => {
  await assert.rejects(discoverOrCreateGoogleDriveAutomaticWorkspace({
    accessToken: token,
    fetcher: async () => response({ files: [workspace(), workspace(workspaceId, 'drive_workspace_987654321')] })
  }), /More than one Brotherhood Movie Center cloud workspace/)
})

test('automatic workspace discovery rejects malformed workspace metadata', async () => {
  await assert.rejects(discoverOrCreateGoogleDriveAutomaticWorkspace({
    accessToken: token,
    fetcher: async () => response({ files: [{ ...workspace(), appProperties: { productId: 'other-app' } }] })
  }), /metadata failed validation/)
})

test('automatic workspace setup detects a concurrent creator instead of silently forking', async () => {
  let listCalls = 0
  await assert.rejects(discoverOrCreateGoogleDriveAutomaticWorkspace({
    accessToken: token,
    fetcher: async (_input, init) => {
      if (init?.method === 'POST') {
        const uploadBody = Buffer.from(init.body as Uint8Array).toString('utf8')
        const createdWorkspaceId = /"workspaceId":"([0-9a-f-]{36})"/.exec(uploadBody)?.[1]
        assert.ok(createdWorkspaceId)
        return response(workspace(createdWorkspaceId))
      }
      listCalls += 1
      return response({ files: listCalls === 1 ? [] : [workspace(), workspace(workspaceId, 'drive_workspace_987654321')] })
    }
  }), /workspace creation was concurrent or ambiguous/)
})

test('automatic workspace discovery does not expose Google response bodies on authorization failure', async () => {
  await assert.rejects(discoverOrCreateGoogleDriveAutomaticWorkspace({
    accessToken: token,
    fetcher: async () => new Response('private-token-data', { status: 401 })
  }), /authorization expired or was revoked/)
})

test('automatic workspace discovery rejects incomplete paginated listings', async () => {
  await assert.rejects(discoverOrCreateGoogleDriveAutomaticWorkspace({
    accessToken: token,
    fetcher: async () => response({ files: [], nextPageToken: 'more-results' })
  }), /incomplete result/)
})

test('automatic workspace discovery rejects a manifest that disagrees with Drive appProperties', async () => {
  await assert.rejects(discoverOrCreateGoogleDriveAutomaticWorkspace({
    accessToken: token,
    fetcher: async (input) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/' + fileId)) return response(manifest('44444444-4444-4444-8444-444444444444'))
      return response({ files: [workspace()] })
    }
  }), /does not match its verified Drive metadata/)
})

test('automatic workspace reconnect allows the same saved workspace', async () => {
  const { assertGoogleDriveAutomaticWorkspaceMatchesSaved } = await import('../src/main/database/sync-google-drive-automatic-workspace.ts')
  assert.doesNotThrow(() => assertGoogleDriveAutomaticWorkspaceMatchesSaved(workspaceId, workspaceId))
})

test('automatic workspace reconnect allows first-time setup', async () => {
  const { assertGoogleDriveAutomaticWorkspaceMatchesSaved } = await import('../src/main/database/sync-google-drive-automatic-workspace.ts')
  assert.doesNotThrow(() => assertGoogleDriveAutomaticWorkspaceMatchesSaved(undefined, workspaceId))
})

test('automatic workspace reconnect refuses to replace a different saved workspace', async () => {
  const { assertGoogleDriveAutomaticWorkspaceMatchesSaved } = await import('../src/main/database/sync-google-drive-automatic-workspace.ts')
  assert.throws(() => assertGoogleDriveAutomaticWorkspaceMatchesSaved(workspaceId, '44444444-4444-4444-8444-444444444444'), /already connected to a different Google Drive workspace/)
})

test('automatic workspace reconnect rejects a different account before reading its manifest', async () => {
  let calls = 0
  await assert.rejects(discoverOrCreateGoogleDriveAutomaticWorkspace({
    accessToken: token,
    expectedWorkspaceId: workspaceId,
    fetcher: async () => {
      calls += 1
      return response({ files: [workspace('44444444-4444-4444-8444-444444444444')] })
    }
  }), /already connected to a different Google Drive workspace/)
  assert.equal(calls, 1)
})

test('automatic workspace reconnect does not create a replacement when the saved workspace is missing', async () => {
  let uploads = 0
  await assert.rejects(discoverOrCreateGoogleDriveAutomaticWorkspace({
    accessToken: token,
    expectedWorkspaceId: workspaceId,
    fetcher: async (_input, init) => {
      if (init?.method === 'POST') uploads += 1
      return response({ files: [] })
    }
  }), /saved Google Drive workspace was not found/)
  assert.equal(uploads, 0)
})


test('a delayed overlapping connection cannot replace the workspace saved by the first connection', async () => {
  const { assertGoogleDriveAutomaticWorkspaceMatchesSaved } = await import('../src/main/database/sync-google-drive-automatic-workspace.ts')
  const otherWorkspaceId = '44444444-4444-4444-8444-444444444444'
  // Both requests may discover a workspace before either acquires the settings gate.
  const firstRequestWorkspace = workspaceId
  const delayedRequestWorkspace = otherWorkspaceId
  let savedWorkspace: string | undefined
  assert.doesNotThrow(() => assertGoogleDriveAutomaticWorkspaceMatchesSaved(savedWorkspace, firstRequestWorkspace))
  savedWorkspace = firstRequestWorkspace
  // The delayed request must re-check the current value after it obtains the gate.
  assert.throws(
    () => assertGoogleDriveAutomaticWorkspaceMatchesSaved(savedWorkspace, delayedRequestWorkspace),
    /already connected to a different Google Drive workspace/
  )
})
