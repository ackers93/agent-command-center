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

const notificationPages = z.array(z.array(z.object({
  id: z.string(), reason: z.string(), updated_at: z.string(),
  repository: z.object({ full_name: z.string().regex(/^[\w.-]+\/[\w.-]+$/) }),
  subject: z.object({ title: z.string(), type: z.string(), url: z.string().nullish(), latest_comment_url: z.string().nullish() }),
})));

function githubSubjectUrl(repository: string, apiUrl?: string | null) {
  if (!apiUrl) return `https://github.com/${repository}`;
  const prefix = `https://api.github.com/repos/${repository}/`;
  if (!apiUrl.startsWith(prefix)) return `https://github.com/${repository}`;
  const match = /^(pulls|issues|discussions)\/(\d+)$/.exec(apiUrl.slice(prefix.length));
  if (!match) return `https://github.com/${repository}`;
  return `https://github.com/${repository}/${match[1] === 'pulls' ? 'pull' : match[1]}/${match[2]}`;
}

export async function listGitHubCatchUp(): Promise<import('../src/types.ts').CatchUpItem[]> {
  const [rawNotifications, ...searches] = await Promise.all([
    gh(['api', '--hostname', 'github.com', 'notifications?per_page=100', '--paginate', '--slurp']),
    ...[['--author=@me', '--review=changes_requested'], ['--review-requested=@me'], ['--author=@me', '--checks=failure']].map(filters =>
      gh(['search', 'prs', '--state=open', '--limit=100', '--json', 'url,title,updatedAt', ...filters])),
  ]);
  const result = notificationPages.safeParse(rawNotifications);
  if (!result.success) throw new GitHubReviewError('GitHub returned an unexpected notifications response.');
  const notifications = result.data.flat();
  const items: import('../src/types.ts').CatchUpItem[] = [];
  for (let start = 0; start < notifications.length; start += 5) {
    items.push(...await Promise.all(notifications.slice(start, start + 5).map(async notification => {
      const { subject, repository, reason } = notification;
      const reference = repository.full_name;
      const contextUrl = githubSubjectUrl(reference, subject.url);
      const latest = subject.latest_comment_url;
      const prefix = `https://api.github.com/repos/${reference}/`;
      let detail: { body?: string | null; html_url?: string; user?: { login: string } | null } | undefined;
      if (latest?.startsWith(prefix) && /^(?:issues\/comments|pulls\/comments|pulls\/\d+\/reviews)\/\d+$/.test(latest.slice(prefix.length))) {
        const raw = await gh(['api', '--hostname', 'github.com', latest.slice('https://api.github.com/'.length)]).catch(() => null);
        detail = z.object({ body: z.string().nullish(), html_url: z.string().optional(), user: z.object({ login: z.string() }).nullish() }).safeParse(raw).data;
      }
      const labels: Record<string, string> = { review_requested: 'Review requested', comment: 'GitHub comment', ci_activity: 'CI activity', mention: 'Mention', team_mention: 'Team mention', assign: 'Assigned', author: 'Update on your work', state_change: 'Status changed' };
      return { id: `github:${notification.id}`, source: 'github' as const, kind: labels[reason] ?? reason.replaceAll('_', ' '),
        title: subject.title, reference, url: webUrl(detail?.html_url) ?? contextUrl, contextUrl,
        updated: notification.updated_at, body: detail?.body?.slice(0, 8000), author: detail?.user?.login };
    })));
  }
  const searchKinds = ['Changes requested', 'Review requested', 'Failed checks'];
  const pullList = z.array(z.object({ url: z.string(), title: z.string(), updatedAt: z.string() }));
  for (const [index, raw] of searches.entries()) {
    const parsed = pullList.safeParse(raw);
    if (!parsed.success) throw new GitHubReviewError('GitHub returned an unexpected PR search response.');
    for (const entry of parsed.data) {
      const pull = githubPullRequest(entry.url);
      if (!pull) continue;
      const kind = searchKinds[index];
      if (items.some(item => item.contextUrl === pull.url && item.kind === kind)) continue;
      items.push({ id: `github:${pull.url}:${kind}`, source: 'github', kind, title: entry.title,
        reference: `${pull.owner}/${pull.repo} #${pull.number}`, contextUrl: pull.url, url: pull.url, updated: entry.updatedAt });
    }
  }
  return items;
}
