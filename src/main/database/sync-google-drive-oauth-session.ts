import { createServer, type Server } from 'node:http'
import { createGoogleDriveOAuthRequest, parseGoogleDriveOAuthCallback, parseGoogleDrivePickerCallback, exchangeGoogleDriveAuthorizationCode, fetchGoogleAccountSubject, type GoogleDriveOAuthTokens } from './sync-google-drive-oauth.ts'

const CALLBACK_PATH = '/oauth2callback'
const AUTHORIZATION_TIMEOUT_MS = 3 * 60 * 1000

export interface GoogleDrivePickerAuthorization {
  folderId: string
  tokens: GoogleDriveOAuthTokens
}

export type OpenExternalUrl = (url: string) => Promise<void>

export interface GoogleDriveAccountAuthorization {
  tokens: GoogleDriveOAuthTokens
  googleSubject: string
}

/**
 * Authorizes the Google account for the app's private appDataFolder without
 * invoking Drive Picker or asking the user to select a folder.
 */
export async function authorizeGoogleDriveAccount(
  openExternal: OpenExternalUrl,
  fetcher: typeof fetch = fetch
): Promise<GoogleDriveAccountAuthorization> {
  let server: Server | undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
  let settled = false

  try {
    server = createServer()
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error)
      server!.once('error', onError)
      server!.listen(0, '127.0.0.1', () => {
        server!.removeListener('error', onError)
        resolve()
      })
    })

    const address = server.address()
    if (!address || typeof address === 'string' || !address.port) {
      throw new Error('Could not reserve a local Google authorization callback port.')
    }
    const redirectUri = 'http://127.0.0.1:' + address.port + CALLBACK_PATH
    const request = createGoogleDriveOAuthRequest(redirectUri, undefined, { picker: false })
    const resultPromise = new Promise<GoogleDriveAccountAuthorization>((resolve, reject) => {
      const finish = (error?: Error, value?: GoogleDriveAccountAuthorization): void => {
        if (settled) return
        settled = true
        if (timeout) clearTimeout(timeout)
        if (error) reject(error)
        else if (value) resolve(value)
        else reject(new Error('Google Drive authorization ended without a result.'))
      }

      timeout = setTimeout(() => finish(new Error('Google Drive authorization timed out. Please try again.')), AUTHORIZATION_TIMEOUT_MS)
      server!.on('request', (incoming, response) => {
        if (incoming.method !== 'GET' || incoming.headers.host !== '127.0.0.1:' + address.port ||
            typeof incoming.url !== 'string' || incoming.url.length > 16_384) {
          response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
          response.end('Invalid local authorization callback.')
          return
        }
        let callbackUrl: URL
        try {
          callbackUrl = new URL(incoming.url, redirectUri)
        } catch {
          response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
          response.end('Invalid local authorization callback.')
          return
        }
        if (callbackUrl.pathname !== CALLBACK_PATH) {
          response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
          response.end('Not found.')
          return
        }
        try {
          const callback = parseGoogleDriveOAuthCallback(callbackUrl.toString(), redirectUri, request.state)
          response.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'"
          })
          response.end('<!doctype html><html><head><meta charset="utf-8"><title>Brotherhood Movie Center</title></head><body><p>Google account authorization received. Finish connecting in Brotherhood Movie Center.</p></body></html>')
          void exchangeGoogleDriveAuthorizationCode({
            authorizationCode: callback.authorizationCode,
            redirectUri,
            codeVerifier: request.codeVerifier
          }, fetcher).then(async (tokens) => {
            if (!tokens.refreshToken) throw new Error('Google did not return a refresh token. Reconnect and approve offline access.')
            const googleSubject = await fetchGoogleAccountSubject(tokens.accessToken, fetcher)
            finish(undefined, { tokens, googleSubject })
          }).catch((error: unknown) => {
            finish(error instanceof Error ? error : new Error('Google Drive token exchange failed.'))
          })
        } catch (error) {
          response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
          response.end('Google Drive authorization could not be validated. Return to the app and try again.')
          finish(error instanceof Error ? error : new Error('Google Drive authorization callback was invalid.'))
        }
      })
    })
    void resultPromise.catch(() => undefined)

    await openExternal(request.authorizationUrl)
    return await resultPromise
  } finally {
    if (timeout) clearTimeout(timeout)
    if (server?.listening) {
      await new Promise<void>((resolve) => server!.close(() => resolve()))
    }
  }
}

/**
 * Opens Google's desktop one-pick folder flow in the system browser and receives
 * the authorization result on an ephemeral IPv4 loopback listener.
 */
export async function authorizeGoogleDriveFolder(
  openExternal: OpenExternalUrl,
  fetcher: typeof fetch = fetch
): Promise<GoogleDrivePickerAuthorization> {
  let server: Server | undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
  let settled = false

  try {
    server = createServer()
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error)
      server!.once('error', onError)
      server!.listen(0, '127.0.0.1', () => {
        server!.removeListener('error', onError)
        resolve()
      })
    })

    const address = server.address()
    if (!address || typeof address === 'string' || !address.port) {
      throw new Error('Could not reserve a local Google authorization callback port.')
    }
    const redirectUri = 'http://127.0.0.1:' + address.port + CALLBACK_PATH
    const request = createGoogleDriveOAuthRequest(redirectUri)
    const authorizationUrl = new URL(request.authorizationUrl)
    authorizationUrl.searchParams.set('mimetypes', 'application/vnd.google-apps.folder')

    const resultPromise = new Promise<GoogleDrivePickerAuthorization>((resolve, reject) => {
      // A callback can reject before openExternal resolves; attach a rejection
      // observer immediately while preserving the rejection for the eventual await.

      const finish = (error?: Error, value?: GoogleDrivePickerAuthorization): void => {
        if (settled) return
        settled = true
        if (timeout) clearTimeout(timeout)
        if (error) reject(error)
        else if (value) resolve(value)
        else reject(new Error('Google Drive authorization ended without a result.'))
      }

      timeout = setTimeout(() => finish(new Error('Google Drive authorization timed out. Please try again.')), AUTHORIZATION_TIMEOUT_MS)
      server!.on('request', (incoming, response) => {
        if (incoming.method !== 'GET' || incoming.headers.host !== '127.0.0.1:' + address.port ||
            typeof incoming.url !== 'string' || incoming.url.length > 16_384) {
          response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
          response.end('Invalid local authorization callback.')
          return
        }
        let callbackUrl: URL
        try {
          callbackUrl = new URL(incoming.url, redirectUri)
        } catch {
          response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
          response.end('Invalid local authorization callback.')
          return
        }
        if (callbackUrl.pathname !== CALLBACK_PATH) {
          response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
          response.end('Not found.')
          return
        }
        try {
          const callback = parseGoogleDrivePickerCallback(callbackUrl.toString(), redirectUri, request.state)
          response.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'"
          })
          response.end('<!doctype html><html><head><meta charset="utf-8"><title>Brotherhood Movie Center</title></head><body><p>Google authorization received. Finish connecting in Brotherhood Movie Center.</p></body></html>')
          void exchangeGoogleDriveAuthorizationCode({
            authorizationCode: callback.authorizationCode,
            redirectUri,
            codeVerifier: request.codeVerifier
          }, fetcher).then((tokens) => {
            if (!tokens.refreshToken) throw new Error('Google did not return a refresh token. Reconnect and approve offline access.')
            finish(undefined, { folderId: callback.pickedFileIds[0], tokens })
          }).catch((error: unknown) => {
            finish(error instanceof Error ? error : new Error('Google Drive token exchange failed.'))
          })
        } catch (error) {
          response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
          response.end('Google Drive authorization could not be validated. Return to the app and try again.')
          finish(error instanceof Error ? error : new Error('Google Drive authorization callback was invalid.'))
        }
      })
    })
    void resultPromise.catch(() => undefined)

    await openExternal(authorizationUrl.toString())
    return await resultPromise
  } finally {
    if (timeout) clearTimeout(timeout)
    if (server?.listening) {
      await new Promise<void>((resolve) => server!.close(() => resolve()))
    }
  }
}
