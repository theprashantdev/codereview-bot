import { z } from 'zod'

export const SUPPORTED_PR_ACTIONS = ['opened', 'synchronize'] as const
export type SupportedPrAction = (typeof SUPPORTED_PR_ACTIONS)[number]

export const EventNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9._-]+$/, 'Invalid X-GitHub-Event header')

export const DeliveryIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/, 'Invalid X-GitHub-Delivery header')

export const ActionEnvelopeSchema = z
  .object({
    action: z.string().trim().min(1).max(64),
  })
  .passthrough()

export const PullRequestWebhookSchema = z.object({
  action: z.enum(SUPPORTED_PR_ACTIONS),
  pull_request: z.object({
    number: z.number().int().positive(),
    state: z.string().trim().min(1).max(32).optional(),
    draft: z.boolean().optional(),
    head: z.object({
      sha: z
        .string()
        .regex(/^[0-9a-f]{40}$/i, 'pull_request.head.sha must be a 40-char hex git SHA')
        .transform((sha) => sha.toLowerCase()),
    }),
    base: z
      .object({
        sha: z
          .string()
          .regex(/^[0-9a-f]{40}$/i, 'pull_request.base.sha must be a 40-char hex git SHA')
          .transform((sha) => sha.toLowerCase()),
      })
      .optional(),
  }),
  repository: z.object({
    name: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[A-Za-z0-9._-]+$/, 'Invalid repository.name'),
    owner: z.object({
      login: z
        .string()
        .min(1)
        .max(39)
        .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/, 'Invalid repository.owner.login'),
    }),
  }),
  installation: z.object({
    id: z.number().int().positive(),
  }),
})

export type ValidatedPullRequestWebhook = z.infer<typeof PullRequestWebhookSchema>

export function extractSingleHeader(value: string | string[] | undefined): string | null {
  if (typeof value !== 'string') return null
  return value
}

export function isSupportedPrAction(action: string): action is SupportedPrAction {
  return (SUPPORTED_PR_ACTIONS as readonly string[]).includes(action)
}
