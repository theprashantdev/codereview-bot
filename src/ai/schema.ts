import { z } from 'zod'

export const ReviewCategorySchema = z.enum([
  'security',
  'bug',
  'performance',
  'quality',
  'dependency',
  'other',
])

export const ReviewSeveritySchema = z.enum(['critical', 'warning', 'suggestion'])

export const ReviewIssueSchema = z
  .object({
    file: z.string().trim().min(1).max(300),
    startLine: z.number().int().min(1).max(1_000_000),
    endLine: z.number().int().min(1).max(1_000_000),
    category: ReviewCategorySchema,
    severity: ReviewSeveritySchema,
    description: z.string().trim().min(1).max(1000),
    impact: z.string().trim().min(1).max(600),
    suggestion: z.string().trim().min(1).max(800),
  })
  .strict()
  .refine((issue) => issue.endLine >= issue.startLine, {
    message: 'endLine must be greater than or equal to startLine',
    path: ['endLine'],
  })

export type ReviewIssue = z.infer<typeof ReviewIssueSchema>

export const ReviewAnalysisSchema = z
  .object({
    score: z.number().finite().min(0).max(10),
    summary: z.string().trim().min(1).max(2000),
    issues: z.array(ReviewIssueSchema).max(50),
  })
  .strict()

export type ReviewAnalysis = z.infer<typeof ReviewAnalysisSchema>

export const OpenRouterEnvelopeSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string().min(1).max(100_000),
        }),
      })
    )
    .min(1),
})
