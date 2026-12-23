import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
function assertTrustedRenderer(event: IpcMainInvokeEvent): void {
 const frame = event.senderFrame
 const window = BrowserWindow.fromWebContents(event.sender)
 if (!frame || !window || frame !== event.sender.mainFrame) throw new Error('Untrusted application window')
 let url: URL
 try { url = new URL(frame.url) } catch { throw new Error('Untrusted application origin') }
 const packaged = url.protocol === 'file:'
 const development = url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
 if (!packaged && !development) throw new Error('Untrusted application origin')
}
export function registerSecureIpcHandler(channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void {
 ipcMain.removeHandler(channel)
 ipcMain.handle(channel, (event, ...args) => { assertTrustedRenderer(event); return listener(event, ...args) })
}
