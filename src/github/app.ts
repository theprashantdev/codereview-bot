import { App } from '@octokit/app'
import { Octokit } from '@octokit/rest'
import { ConfigurationError } from '../errors'

let cachedApp: App | null = null
let cachedAppKey = ''

export function getGitHubApp(options?: {
  appId?: string
  privateKey?: string
  webhookSecret?: string
  timeoutMs?: number
}): App {
  const appId = options?.appId ?? process.env.GITHUB_APP_ID
  const privateKeyRaw = options?.privateKey ?? process.env.GITHUB_PRIVATE_KEY
  const webhookSecret = options?.webhookSecret ?? process.env.GITHUB_WEBHOOK_SECRET
  const timeoutMs = options?.timeoutMs ?? 15_000

  if (!appId || !privateKeyRaw || !webhookSecret) {
    throw new ConfigurationError(
      'Missing required GitHub App env vars: GITHUB_APP_ID, GITHUB_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET'
    )
  }

  const cacheKey = `${appId}:${timeoutMs}`
  if (!cachedApp || cachedAppKey !== cacheKey) {
    cachedApp = new App({
      appId,
      privateKey: privateKeyRaw.replace(/\\n/g, '\n'),
      webhooks: {
        secret: webhookSecret,
      },
      Octokit: Octokit.defaults({
        request: { timeout: timeoutMs },
        throttle: undefined,
      }),
    })
    cachedAppKey = cacheKey
  }

  return cachedApp
}

export async function getInstallationOctokit(
  installationId: number,
  options?: {
    appId?: string
    privateKey?: string
    webhookSecret?: string
    timeoutMs?: number
  }
): Promise<Octokit> {
  const timeoutMs = options?.timeoutMs ?? 15_000
  const app = getGitHubApp(options)

  const auth = (await app.octokit.auth({
    type: 'installation',
    installationId,
  })) as { token: string }

  return new Octokit({
    auth: auth.token,
    request: {
      timeout: timeoutMs,
      retries: 0,
    },
  })
}

export function resetGitHubAppCache(): void {
  cachedApp = null
  cachedAppKey = ''
}
