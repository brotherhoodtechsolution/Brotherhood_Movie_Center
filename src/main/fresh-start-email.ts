import nodemailer from 'nodemailer'

export interface FreshStartSmtpConfig {
  senderEmail: string
  appPassword: string
}

export interface FreshStartMailTransport {
  verify(): Promise<unknown>
  sendMail(message: {
    from: string | { name: string; address: string }
    to: string
    subject: string
    text: string
  }): Promise<unknown>
  close(): void
}

export type FreshStartTransportFactory = (options: {
  host: string
  port: number
  secure: boolean
  auth: { user: string; pass: string }
  connectionTimeout: number
  greetingTimeout: number
  socketTimeout: number
  disableFileAccess: boolean
  disableUrlAccess: boolean
}) => FreshStartMailTransport

export function normalizeFreshStartSmtpConfig(input: FreshStartSmtpConfig): FreshStartSmtpConfig {
  const senderEmail = typeof input?.senderEmail === 'string' ? input.senderEmail.trim().toLowerCase() : ''
  const appPassword = typeof input?.appPassword === 'string' ? input.appPassword.replace(/\s/g, '') : ''
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(senderEmail)) {
    throw new Error('Enter a valid Gmail or Google Workspace sender address.')
  }
  if (appPassword.length < 16 || appPassword.length > 128) {
    throw new Error('Enter a valid Google App Password. Do not use your normal Gmail password.')
  }
  return { senderEmail, appPassword }
}

export function createFreshStartMailTransport(
  config: FreshStartSmtpConfig,
  factory: FreshStartTransportFactory = (options) => nodemailer.createTransport(options) as unknown as FreshStartMailTransport
): FreshStartMailTransport {
  const normalized = normalizeFreshStartSmtpConfig(config)
  return factory({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: { user: normalized.senderEmail, pass: normalized.appPassword },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    disableFileAccess: true,
    disableUrlAccess: true
  })
}

export async function verifyFreshStartSmtpConfig(
  config: FreshStartSmtpConfig,
  factory?: FreshStartTransportFactory
): Promise<void> {
  const transport = createFreshStartMailTransport(config, factory)
  try {
    await transport.verify()
  } finally {
    transport.close()
  }
}

export async function sendFreshStartVerificationEmail(
  config: FreshStartSmtpConfig,
  recipient: string,
  code: string,
  factory?: FreshStartTransportFactory
): Promise<void> {
  const normalized = normalizeFreshStartSmtpConfig(config)
  const destination = typeof recipient === 'string' ? recipient.trim().toLowerCase() : ''
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(destination)) {
    throw new Error('The administrator email address is invalid.')
  }
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) {
    throw new Error('The verification code is invalid.')
  }

  const transport = createFreshStartMailTransport(normalized, factory)
  try {
    await transport.sendMail({
      from: { name: 'Brotherhood Movie Center Security', address: normalized.senderEmail },
      to: destination,
      subject: 'Brotherhood Movie Center — Fresh Start verification',
      text: [
        'A request was made to clear the local Brotherhood Movie Center database.',
        '',
        'Your verification code is: ' + code,
        '',
        'This code expires in 10 minutes and can be used once.',
        'If you did not request this operation, ignore this email. No data has been changed.'
      ].join('\n')
    })
  } finally {
    transport.close()
  }
}
