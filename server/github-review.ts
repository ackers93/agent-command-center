import { z } from 'zod';
import { execute, providerEnv } from './providers.ts';
import type { GitHubCheck, GitHubPullStatus, GitHubReview } from '../src/types.ts';

const pullPath = /^\/([a-z\d-]+)\/([a-z\d_.-]+)\/pull\/([1-9]\d{0,9})(?:\/(?:files|checks|commits|conversation))?\/?$/i;

export function githubPullRequest(input: string) {
  try {
    const url = new URL(input);
    const match = pullPath.exec(url.pathname);
    if (url.origin !== 'https://github.com' || url.username || url.password || !match) return null;
    const [, owner, repo, number] = match;
    return { owner, repo, number, url: `https://github.com/${owner}/${repo}/pull/${number}` };
  } catch {
    return null;
  }
}

export class GitHubReviewError extends Error {}

async function gh(args: string[]) {
  try {
    const { stdout } = await execute('gh', args, {
      env: { ...providerEnv, GH_PROMPT_DISABLED: '1' },
      timeout: 20_000,
      maxBuffer: 8_000_000,
    });
    return JSON.parse(stdout) as unknown;
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
    const detail = failure.stderr ?? failure.message;
    if (failure.code === 'ENOENT') throw new GitHubReviewError('Install GitHub CLI (gh) on this Mac to load PR reviews.');
    if (/auth login|401|bad credentials|authentication|invalid token/i.test(detail)) {
      throw new GitHubReviewError('Sign in to GitHub CLI with gh auth login, then refresh this review.');
    }
    if (failure.killed) throw new GitHubReviewError('GitHub took too long to respond. Refresh to try again.');
    throw new GitHubReviewError('Could not load the PR from GitHub. Check the URL, your repository access, and the network connection.');
  }
}

const pullStatus = z.object({
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  isDraft: z.boolean(),
  reviewDecision: z.string(),
});

const summary = pullStatus.extend({
  title: z.string(),
  headRefName: z.string(),
  baseRefName: z.string(),
  statusCheckRollup: z.array(z.object({
    name: z.string().optional(), context: z.string().optional(), conclusion: z.string().optional(),
    status: z.string().optional(), state: z.string().optional(),
    detailsUrl: z.string().optional(), targetUrl: z.string().optional(),
    workflowName: z.string().optional(),
  })).nullable(),
});

export async function loadGitHubPullStatus(pull: NonNullable<ReturnType<typeof githubPullRequest>>): Promise<GitHubPullStatus> {
  const raw = await gh(['pr', 'view', pull.url, '--json', 'state,isDraft,reviewDecision']);
  const status = pullStatus.safeParse(raw);
  if (!status.success) throw new GitHubReviewError('GitHub returned an unexpected pull request status.');
  return status.data;
}

const threadPages = z.array(z.object({ data: z.object({ repository: z.object({
  pullRequest: z.object({ reviewThreads: z.object({ nodes: z.array(z.object({
    id: z.string(), isResolved: z.boolean(), isOutdated: z.boolean(),
    path: z.string(), line: z.number().nullable(), originalLine: z.number().nullable(),
    comments: z.object({ totalCount: z.number(), nodes: z.array(z.object({
      id: z.string(), body: z.string(), url: z.string(), author: z.object({ login: z.string() }).nullable(),
    })) }),
  })) }) }),
}) }) }));

const query = `query($owner: String!, $repo: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 50, after: $endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved isOutdated path line originalLine
          comments(first: 10) { totalCount nodes { id body url author { login } } }
        }
      }
    }
  }
}`;

const failures = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE']);
const passing = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

function webUrl(value: string | undefined) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch { /* An external check may omit its details URL. */ }
  return undefined;
}

export async function loadGitHubReview(pull: NonNullable<ReturnType<typeof githubPullRequest>>): Promise<GitHubReview> {
  const [rawSummary, rawThreads] = await Promise.all([
    gh(['pr', 'view', pull.url, '--json', 'title,state,isDraft,reviewDecision,headRefName,baseRefName,statusCheckRollup']),
    gh(['api', '--hostname', 'github.com', 'graphql', '--paginate', '--slurp',
      '-f', 'query=' + query, '-f', 'owner=' + pull.owner, '-f', 'repo=' + pull.repo, '-F', 'number=' + pull.number]),
  ]);
  const pr = summary.safeParse(rawSummary);
  const pages = threadPages.safeParse(rawThreads);
  if (!pr.success || !pages.success) throw new GitHubReviewError('GitHub returned an unexpected review response. Try updating gh and refreshing.');
  const checks = (pr.data.statusCheckRollup ?? []).map((item): GitHubCheck => {
    const state = item.conclusion || item.state || item.status || 'UNKNOWN';
    return {
      name: item.name || item.context || 'Unnamed check',
      workflow: item.workflowName || undefined,
      url: webUrl(item.detailsUrl || item.targetUrl),
      state,
      category: failures.has(state) ? 'failed' : passing.has(state) ? 'passed'
        : ['CANCELLED', 'CANCELED'].includes(state) ? 'cancelled' : 'pending',
    };
  });
  const threads = pages.data.flatMap(page => page.data.repository.pullRequest.reviewThreads.nodes)
    .filter(thread => !thread.isResolved)
    .map(thread => ({
      id: thread.id, path: thread.path, line: thread.line ?? thread.originalLine,
      outdated: thread.isOutdated, commentCount: thread.comments.totalCount,
      comments: thread.comments.nodes.map(comment => ({
        id: comment.id, body: comment.body, author: comment.author?.login ?? 'Unknown author',
        url: webUrl(comment.url) ?? pull.url,
      })),
    }));
  const { statusCheckRollup, ...details } = pr.data;
  return { ...details, url: pull.url, number: pull.number, checks, threads };
}
