import { PermanentError, TransientError } from '../src/errors'
import { OctokitGitHubProvider } from '../src/github/client'

const TARGET = { installationId: 1, owner: 'acme', repo: 'app', pullNumber: 7 }
const BASE_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const SHA = '1234567890abcdef1234567890abcdef12345678'
const SHA_CHANGED = '9999999999999999999999999999999999999999'

describe('OctokitGitHubProvider', () => {
  it('uses immutable compareCommitsWithBasehead for revision-consistent snapshots', async () => {
    const compareCommitsWithBasehead = jest.fn().mockResolvedValue({
      data: {
        base_commit: { sha: BASE_SHA },
        total_commits: 1,
        commits: [{ sha: SHA }],
        files: [
          { filename: 'src/a.ts', status: 'modified', additions: 2, deletions: 1, patch: '+ok' },
          { filename: 'assets/logo.png', status: 'added', additions: 0, deletions: 0, patch: undefined },
        ],
      },
    })

    const provider = new OctokitGitHubProvider({
      getOctokit: async () => ({ rest: { repos: { compareCommitsWithBasehead } } }) as any,
    })

    const result = await provider.compareRevisions(TARGET, BASE_SHA, SHA)
    expect(compareCommitsWithBasehead).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: 'acme',
        repo: 'app',
        basehead: `${BASE_SHA}...${SHA}`,
      })
    )
    expect(result.snapshotVerified).toBe(true)
    expect(result.truncated).toBe(false)
    expect(result.missingPatchFiles).toEqual(['assets/logo.png'])
  })

  it('marks compareRevisions unverified when GitHub 300-file cap is reached', async () => {
    const files = Array.from({ length: 300 }, (_, i) => ({
      filename: `f-${i}.ts`,
      status: 'modified',
      additions: 1,
      deletions: 0,
      patch: '+1',
    }))
    const compareCommitsWithBasehead = jest.fn().mockResolvedValue({
      data: {
        base_commit: { sha: BASE_SHA },
        total_commits: 1,
        commits: [{ sha: SHA }],
        files,
      },
    })

    const provider = new OctokitGitHubProvider({
      getOctokit: async () => ({ rest: { repos: { compareCommitsWithBasehead } } }) as any,
    })

    const result = await provider.compareRevisions(TARGET, BASE_SHA, SHA)
    expect(result.truncated).toBe(true)
    expect(result.snapshotVerified).toBe(false)
  })

  it('fails closed with REVISION_UNAVAILABLE on 404/422 compare responses', async () => {
    const compareCommitsWithBasehead = jest
      .fn()
      .mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }))
    const provider = new OctokitGitHubProvider({
      getOctokit: async () => ({ rest: { repos: { compareCommitsWithBasehead } } }) as any,
    })

    await expect(provider.compareRevisions(TARGET, BASE_SHA, SHA)).rejects.toMatchObject({
      code: 'REVISION_UNAVAILABLE',
    })
  })

  it('paginates PR files across multiple pages up to maxDiffPages', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      filename: `file-${i}.ts`,
      status: 'modified',
      additions: 1,
      deletions: 0,
      patch: '+1',
    }))
    const page2 = [
      { filename: 'file-100.ts', status: 'added', additions: 2, deletions: 0, patch: '+2' },
    ]
    const listFiles = jest
      .fn()
      .mockResolvedValueOnce({ data: page1 })
      .mockResolvedValueOnce({ data: page2 })

    const provider = new OctokitGitHubProvider({
      maxDiffPages: 3,
      maxDiffFiles: 250,
      getOctokit: async () => ({ rest: { pulls: { listFiles } } }) as any,
    })

    const result = await provider.listPullRequestFiles(TARGET)
    expect(result.files).toHaveLength(101)
    expect(result.pagesFetched).toBe(2)
    expect(result.truncated).toBe(false)
    expect(listFiles).toHaveBeenNthCalledWith(1, expect.objectContaining({ page: 1, per_page: 100 }))
    expect(listFiles).toHaveBeenNthCalledWith(2, expect.objectContaining({ page: 2, per_page: 100 }))
  })

  it('detects revision changes during multi-page listPullRequestFiles retrieval', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      filename: `file-${i}.ts`,
      status: 'modified',
      additions: 1,
      deletions: 0,
      patch: '+1',
    }))
    const get = jest
      .fn()
      .mockResolvedValueOnce({ data: { head: { sha: SHA }, base: { sha: BASE_SHA } } })
      .mockResolvedValueOnce({ data: { head: { sha: SHA_CHANGED }, base: { sha: BASE_SHA } } })
    const listFiles = jest.fn().mockResolvedValueOnce({ data: page1 })

    const provider = new OctokitGitHubProvider({
      maxDiffPages: 3,
      getOctokit: async () => ({ rest: { pulls: { get, listFiles } } }) as any,
    })

    const result = await provider.listPullRequestFiles(TARGET, undefined, {
      expectedHeadSha: SHA,
      expectedBaseSha: BASE_SHA,
    })
    expect(result.revisionConsistent).toBe(false)
    expect(result.observedHeadSha).toBe(SHA_CHANGED)
    expect(result.files).toEqual([])
    expect(listFiles).toHaveBeenCalledTimes(1)
  })

  it('stops paginating and marks truncated when maxDiffPages is reached', async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      filename: `f-${i}.ts`,
      status: 'modified',
      additions: 1,
      deletions: 0,
      patch: '+1',
    }))
    const listFiles = jest.fn().mockResolvedValue({ data: fullPage })

    const provider = new OctokitGitHubProvider({
      maxDiffPages: 2,
      maxDiffFiles: 500,
      getOctokit: async () => ({ rest: { pulls: { listFiles } } }) as any,
    })

    const result = await provider.listPullRequestFiles(TARGET)
    expect(result.files).toHaveLength(200)
    expect(result.pagesFetched).toBe(2)
    expect(result.truncated).toBe(true)
  })

  it('reports incomplete=false on listPullRequestReviews when page cap is reached', async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      body: 'review',
      commit_id: SHA,
      user: { login: 'someone' },
    }))
    const listReviews = jest.fn().mockResolvedValue({ data: fullPage })

    const provider = new OctokitGitHubProvider({
      maxReviewPages: 2,
      getOctokit: async () => ({ rest: { pulls: { listReviews } } }) as any,
    })

    const result = await provider.listPullRequestReviews(TARGET)
    expect(result.reviews).toHaveLength(200)
    expect(result.pagesFetched).toBe(2)
    expect(result.complete).toBe(false)
  })

  it('classifies GitHub 403 rate limit as TransientError and 403 forbidden as PermanentError', async () => {
    const rateLimited = Object.assign(new Error('You have exceeded a secondary rate limit'), {
      status: 403,
      response: {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0', 'retry-after': '12' },
      },
    })
    const forbidden = Object.assign(new Error('Resource not accessible by integration'), {
      status: 403,
      response: { status: 403, headers: { 'x-ratelimit-remaining': '4999' } },
    })

    const rateProvider = new OctokitGitHubProvider({
      getOctokit: async () =>
        ({ rest: { pulls: { get: jest.fn().mockRejectedValue(rateLimited) } } }) as any,
    })
    const permProvider = new OctokitGitHubProvider({
      getOctokit: async () =>
        ({ rest: { pulls: { get: jest.fn().mockRejectedValue(forbidden) } } }) as any,
    })

    await expect(rateProvider.getPullRequest(TARGET)).rejects.toBeInstanceOf(TransientError)
    await expect(permProvider.getPullRequest(TARGET)).rejects.toBeInstanceOf(PermanentError)
  })

  it('pins createReview to commit_id and rejects non-COMMENT review events', async () => {
    const createReview = jest.fn().mockResolvedValue({ data: { id: 99 } })
    const provider = new OctokitGitHubProvider({
      getOctokit: async () => ({ rest: { pulls: { createReview } } }) as any,
    })

    await provider.createPullRequestReview(TARGET, {
      commitId: SHA,
      body: 'Review body',
      event: 'COMMENT',
    })

    expect(createReview).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: 'acme',
        repo: 'app',
        pull_number: 7,
        commit_id: SHA,
        body: 'Review body',
        event: 'COMMENT',
      })
    )

    await expect(
      provider.createPullRequestReview(TARGET, {
        commitId: SHA,
        body: 'Bad',
        event: 'REQUEST_CHANGES' as unknown as 'COMMENT',
      })
    ).rejects.toBeInstanceOf(PermanentError)
    expect(createReview).toHaveBeenCalledTimes(1)
  })
})
