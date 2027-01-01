import assert from 'node:assert/strict'
import test from 'node:test'
import { inspectGoogleDriveWorkspaceReset } from '../src/main/database/sync-google-drive-workspace-reset-coordinator.ts'

const token = 'google_access_token_value_long_enough_for_validation'
const workspaceId = '33333333-3333-4333-8333-333333333333'
const deviceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const db = {} as never

test('reports no reset when the immutable Drive reset registry is empty', async () => {
  let requests = 0
  const result = await inspectGoogleDriveWorkspaceReset({
    db, accessToken: token, workspaceId, activeDeviceIds: [deviceId],
    fetcher: async () => {
      requests += 1
      return new Response(JSON.stringify({ files: [] }), { status: 200 })
    }
  })
  assert.deepEqual(result, { status: 'no-reset', generation: 0 })
  assert.equal(requests, 1)
})

test('rejects an empty active-device registry before reading Drive', async () => {
  let requests = 0
  await assert.rejects(
    inspectGoogleDriveWorkspaceReset({
      db, accessToken: token, workspaceId, activeDeviceIds: [],
      fetcher: async () => {
        requests += 1
        return new Response(JSON.stringify({ files: [] }), { status: 200 })
      }
    }),
    /invalid or duplicate reset device registry/
  )
  assert.equal(requests, 0)
})
