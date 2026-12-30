import crypto from 'crypto'

export interface LogicalReviewIdentityInput {
  installationId: number
  owner: string
  repo: string
  pullNumber: number
  headSha: string
  baseSha?: string
  policyVersion: string
}

export interface LogicalReviewIdentity {
  logicalKey: string
  logicalHash: string
}

export function computeLogicalReviewKey(input: LogicalReviewIdentityInput): LogicalReviewIdentity {
  const owner = input.owner.toLowerCase()
  const repo = input.repo.toLowerCase()
  const headSha = input.headSha.toLowerCase()
  const baseSha = input.baseSha ? input.baseSha.toLowerCase() : 'none'
  const policyVersion = input.policyVersion.trim()

  const logicalKey = [
    `inst:${input.installationId}`,
    `repo:${owner}/${repo}`,
    `pr:${input.pullNumber}`,
    `head:${headSha}`,
    `base:${baseSha}`,
    `policy:${policyVersion}`,
  ].join('|')

  const logicalHash = crypto.createHash('sha256').update(logicalKey).digest('hex').slice(0, 16)
  return { logicalKey, logicalHash }
}
