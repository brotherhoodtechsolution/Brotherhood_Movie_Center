import type { LanHttpsServerOptions } from './sync-lan-https-server.ts'

export interface LanListenerHandle {
  address: string
  port: number
  close: () => Promise<void>
}

export type LanListenerStatus =
  | { state: 'stopped' }
  | { state: 'starting' }
  | { state: 'running'; address: string; port: number }
  | { state: 'stopping'; address: string; port: number }

export type LanListenerOptionsFactory = () => Promise<LanHttpsServerOptions>
export type LanListenerStarter = (options: LanHttpsServerOptions) => Promise<LanListenerHandle>

/**
 * Explicit, single-instance lifecycle for the LAN listener.
 * Nothing starts automatically: the application must call start() in response
 * to an authorized administrator action. A failed stop retains the handle so
 * the caller can retry rather than falsely reporting that the socket is closed.
 */
export function createLanListenerController(
  prepareOptions: LanListenerOptionsFactory,
  startServer: LanListenerStarter
): {
  start: () => Promise<{ address: string; port: number }>
  stop: () => Promise<void>
  status: () => LanListenerStatus
} {
  if (typeof prepareOptions !== 'function' || typeof startServer !== 'function') {
    throw new Error('LAN listener preparation and start functions are required.')
  }

  let state: LanListenerStatus = { state: 'stopped' }
  let handle: LanListenerHandle | undefined
  let operation: Promise<unknown> | undefined

  return {
    status: () => ({ ...state }),
    start: async () => {
      if (operation) throw new Error('A LAN listener lifecycle operation is already in progress.')
      if (handle || state.state === 'running') {
        throw new Error('The LAN listener is already running.')
      }

      state = { state: 'starting' }
      const current = (async () => {
        try {
          const options = await prepareOptions()
          const started = await startServer(options)
          if (!started || typeof started.close !== 'function' ||
              typeof started.address !== 'string' ||
              !Number.isInteger(started.port)) {
            throw new Error('LAN listener returned an invalid server handle.')
          }
          handle = started
          state = { state: 'running', address: started.address, port: started.port }
          return { address: started.address, port: started.port }
        } catch (error) {
          state = { state: 'stopped' }
          throw error
        }
      })()
      operation = current
      try {
        return await current
      } finally {
        if (operation === current) operation = undefined
      }
    },
    stop: async () => {
      if (operation) throw new Error('A LAN listener lifecycle operation is already in progress.')
      if (!handle) {
        state = { state: 'stopped' }
        return
      }

      const currentHandle = handle
      state = { state: 'stopping', address: currentHandle.address, port: currentHandle.port }
      const current = (async () => {
        try {
          await currentHandle.close()
          if (handle === currentHandle) handle = undefined
          state = { state: 'stopped' }
        } catch (error) {
          state = {
            state: 'running',
            address: currentHandle.address,
            port: currentHandle.port
          }
          throw error
        }
      })()
      operation = current
      try {
        await current
      } finally {
        if (operation === current) operation = undefined
      }
    }
  }
}
