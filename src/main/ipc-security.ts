import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function assertTrustedRenderer(event: IpcMainInvokeEvent): void {
  const frame = event.senderFrame
  const window = BrowserWindow.fromWebContents(event.sender)
  if (!frame || !window || frame !== event.sender.mainFrame) {
    throw new Error('Untrusted application window')
  }

  let url: URL
  try {
    url = new URL(frame.url)
  } catch {
    throw new Error('Untrusted application origin')
  }

  if (url.protocol === 'file:') {
    const expectedRendererPath = resolve(__dirname, '../renderer/index.html')
    let actualRendererPath: string
    try {
      actualRendererPath = resolve(fileURLToPath(url))
    } catch {
      throw new Error('Untrusted application origin')
    }
    if (actualRendererPath !== expectedRendererPath) {
      throw new Error('Untrusted application origin')
    }
    return
  }

  const configuredDevUrl = process.env['ELECTRON_RENDERER_URL']
  if (configuredDevUrl) {
    try {
      const expected = new URL(configuredDevUrl)
      const isLocalHttp = expected.protocol === 'http:' &&
        (expected.hostname === 'localhost' || expected.hostname === '127.0.0.1')
      if (isLocalHttp && url.origin === expected.origin) return
    } catch {
      // An invalid development URL must not broaden the trusted-origin policy.
    }
  }

  throw new Error('Untrusted application origin')
}

export function registerSecureIpcHandler(
  channel: string,
  listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
): void {
  ipcMain.removeHandler(channel)
  ipcMain.handle(channel, (event, ...args) => {
    assertTrustedRenderer(event)
    return listener(event, ...args)
  })
}
