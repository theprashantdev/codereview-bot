import 'dotenv/config'
import path from 'path'
import { createOpenRouterAnalyzer } from './ai/analyze'
import { loadConfig } from './config'
import { getInstallationOctokit } from './github/app'
import { OctokitGitHubProvider } from './github/client'
import { FileJobStore } from './queue/store'
import { ReviewWorker } from './queue/worker'
import { createApp } from './server'
import { createLogger } from './utils/logger'

async function main(): Promise<void> {
  const config = loadConfig(process.env)
  const logger = createLogger({
    level: config.logLevel,
    secrets: [
      config.githubPrivateKey,
      config.githubWebhookSecret,
      config.openrouterApiKey,
    ],
  })

  const store = new FileJobStore({
    filePath: path.join(config.dataDir, 'jobs.json'),
    maxQueueDepth: config.limits.maxQueueDepth,
    maxStoredJobs: config.limits.maxStoredJobs,
  })
  await store.init()

  const github = new OctokitGitHubProvider({
    timeoutMs: config.limits.githubTimeoutMs,
    maxDiffPages: config.limits.maxDiffPages,
    maxDiffFiles: config.limits.maxDiffFiles,
    maxReviewPages: config.limits.maxReviewPages,
    getOctokit: (installationId) =>
      getInstallationOctokit(installationId, {
        appId: config.githubAppId,
        privateKey: config.githubPrivateKey,
        webhookSecret: config.githubWebhookSecret,
        timeoutMs: config.limits.githubTimeoutMs,
      }),
  })

  const analyzer = createOpenRouterAnalyzer({
    apiKey: config.openrouterApiKey,
    model: config.openrouterModel,
    timeoutMs: config.limits.aiTimeoutMs,
    maxTokens: config.limits.aiMaxTokens,
    logger,
  })

  const worker = new ReviewWorker({
    store,
    github,
    analyzer,
    limits: config.limits,
    logger,
    botLogin: config.botLogin,
  })

  const app = createApp({
    webhookSecret: config.githubWebhookSecret,
    maxWebhookBodyBytes: config.limits.maxWebhookBodyBytes,
    maxAttempts: config.limits.maxAttempts,
    analysisPolicyVersion: config.analysisPolicyVersion,
    store,
    onJobAccepted: () => worker.wake(),
    logger,
  })

  await worker.start()

  const server = app.listen(config.port, () => {
    logger.info('CodeReview Bot listening', {
      port: config.port,
      model: config.openrouterModel,
      dataDir: config.dataDir,
    })
  })
  server.headersTimeout = 10_000
  server.requestTimeout = 15_000
  server.keepAliveTimeout = 5_000

  let shuttingDown = false
  const shutdown = async (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    logger.info('Shutting down gracefully', { signal })

    await new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
    await worker.stop(config.limits.shutdownTimeoutMs)
    logger.info('Shutdown complete')
    process.exit(0)
  }

  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
}

if (require.main === module) {
  main().catch((err) => {
    console.error(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'error',
        message: 'Fatal startup failure',
        error: err instanceof Error ? err.message : 'Unknown error',
      })
    )
    process.exit(1)
  })
}

export { createApp } from './server'
