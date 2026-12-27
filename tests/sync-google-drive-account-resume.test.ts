import assert from 'node:assert/strict'
import test from 'node:test'
import { resumeGoogleDriveAutomaticWorkspace } from '../src/main/database/sync-google-drive-account-resume.ts'

const workspaceId = '33333333-3333-4333-8333-333333333333'
const otherWorkspaceId = '44444444-4444-4444-8444-444444444444'
const googleSubject = 'google-account-subject-123'

function input(
  overrides: Partial<Parameters<typeof resumeGoogleDriveAutomaticWorkspace>[0]> = {}
): {
  value: Parameters<typeof resumeGoogleDriveAutomaticWorkspace>[0]
  discoveryCalls: () => number
  discoveredExpectedWorkspace: () => string | undefined
} {
  let discoveredExpectedWorkspace: string | undefined
  let discoveryCalls = 0
  const value: Parameters<typeof resumeGoogleDriveAutomaticWorkspace>[0] = {
    db: {} as never,
    safeStorage: {} as never,
    workspaceId,
    googleSubject,
    dependencies: {
      getAccessToken: async () => 'access-token-from-saved-account',
      fetchAccountSubject: async () => googleSubject,
      discoverWorkspace: async ({ expectedWorkspaceId }) => {
        discoveryCalls += 1
        discoveredExpectedWorkspace = expectedWorkspaceId
        return {
          fileId: 'drive_workspace_file_123456',
          workspaceId: expectedWorkspaceId,
          protocolVersion: 1
        }
      }
    },
    ...overrides
  }
  return {
    value,
    discoveryCalls: () => discoveryCalls,
    discoveredExpectedWorkspace: () => discoveredExpectedWorkspace
  }
}

test('resumes setup only after verifying the saved Google account and exact workspace', async () => {
  const fixture = input()
  const workspace = await resumeGoogleDriveAutomaticWorkspace(fixture.value)
  assert.equal(workspace.workspaceId, workspaceId)
  assert.equal(fixture.discoveryCalls(), 1)
  assert.equal(fixture.discoveredExpectedWorkspace(), workspaceId)
})

test('does not inspect or create a workspace when the signed-in Google account differs', async () => {
  const fixture = input({
    dependencies: {
      getAccessToken: async () => 'access-token-from-saved-account',
      fetchAccountSubject: async () => 'different-google-account',
      discoverWorkspace: async () => {
        throw new Error('workspace discovery must not run for another account')
      }
    }
  })
  await assert.rejects(
    resumeGoogleDriveAutomaticWorkspace(fixture.value),
    /already connected to a different Google account/
  )
  assert.equal(fixture.discoveryCalls(), 0)
})

test('does not accept a different workspace even if discovery returns one', async () => {
  const fixture = input({
    dependencies: {
      getAccessToken: async () => 'access-token-from-saved-account',
      fetchAccountSubject: async () => googleSubject,
      discoverWorkspace: async () => ({
        fileId: 'drive_workspace_file_987654',
        workspaceId: otherWorkspaceId,
        protocolVersion: 1
      })
    }
  })
  await assert.rejects(
    resumeGoogleDriveAutomaticWorkspace(fixture.value),
    /does not match this computer's saved workspace/
  )
})

test('refuses to resume when saved account identity is incomplete', async () => {
  const fixture = input({ googleSubject: '' })
  await assert.rejects(
    resumeGoogleDriveAutomaticWorkspace(fixture.value),
    /identity are incomplete/
  )
  assert.equal(fixture.discoveryCalls(), 0)
})
