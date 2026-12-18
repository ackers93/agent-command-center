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
    ...[['--author=@me', '--review=changes_requested'], ['--review-requested=@me'], ['--author=@me', '--checks=failure'], ['--author=@me']].map(filters =>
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
  const searchKinds = ['Changes requested', 'Review requested', 'Failed checks', 'Open pull request'];
  const searchActions = ['changes', 'review', 'checks', undefined] as const;
  const pullList = z.array(z.object({ url: z.string(), title: z.string(), updatedAt: z.string() }));
  for (const [index, raw] of searches.entries()) {
    const parsed = pullList.safeParse(raw);
    if (!parsed.success) throw new GitHubReviewError('GitHub returned an unexpected PR search response.');
    for (const entry of parsed.data) {
      const pull = githubPullRequest(entry.url);
      if (!pull) continue;
      const kind = searchKinds[index];
      const existing = items.find(item => item.contextUrl === pull.url && (item.kind === kind || !searchActions[index]));
      if (existing) { if (searchActions[index]) existing.currentAction = searchActions[index]; continue; }
      items.push({ id: `github:${pull.url}:${kind}`, source: 'github', kind, title: entry.title, currentAction: searchActions[index],
        reference: `${pull.owner}/${pull.repo} #${pull.number}`, contextUrl: pull.url, url: pull.url, updated: entry.updatedAt });
    }
  }
  return items;
}

const relationPullFields = 'url title body headRefName createdAt updatedAt state isDraft reviewDecision author { login } autoMergeRequest { enabledAt } commits(last: 1) { nodes { commit { committedDate statusCheckRollup { state } } } }';
const relationPull = z.object({
  url: z.string(), title: z.string(), body: z.string(), headRefName: z.string(), updatedAt: z.string(),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']), isDraft: z.boolean(), reviewDecision: z.string().nullable(),
  createdAt: z.string().optional(), author: z.object({ login: z.string() }).nullish(), autoMergeRequest: z.object({ enabledAt: z.string() }).nullish(),
  commits: z.object({ nodes: z.array(z.object({ commit: z.object({ committedDate: z.string(), statusCheckRollup: z.object({ state: z.string() }).nullish() }) })) }).optional(),
});
type RelationPull = z.infer<typeof relationPull>;
type JiraRelationTicket = { key: string; url: string };

function ticketKeyMatches(text: string, ticket: JiraRelationTicket) {
  // Keys are validated by jiraIssueLink before reaching this function.
  return new RegExp(`(?:^|[^a-z0-9_])${ticket.key}(?![a-z0-9_])`, 'i').test(text);
}

async function relationQuery(query: string) {
  const raw = await gh(['api', '--hostname', 'github.com', 'graphql', '-f', 'query=' + query]);
  const parsed = z.object({ data: z.record(z.string(), z.unknown()) }).safeParse(raw);
  if (!parsed.success) throw new GitHubReviewError('GitHub returned unexpected related PR data.');
  return parsed.data.data;
}

export async function loadCatchUpRelations(tickets: JiraRelationTicket[], urls: string[], runs: Pick<import('../src/types.ts').Run, 'jiraIssue' | 'githubPullRequest'>[], commentLinks: import('../src/types.ts').CatchUpTicketPullLink[] = []): Promise<import('../src/types.ts').CatchUpRelations> {
  const errors = new Set<string>();
  const pullsByUrl: Record<string, import('../src/types.ts').CatchUpPull> = {};
  let login: string | undefined;
  const byTicket = new Map(tickets.map(ticket => [ticket.url, new Map<string, import('../src/types.ts').CatchUpPull>()]));
  const linked = new Map<string, Map<string, 'run' | 'jiraComment'>>();
  const candidates = new Set(urls);
  function link(ticketUrl: string | undefined, pullUrl: string | undefined, matchedBy: 'run' | 'jiraComment') {
    const ticket = tickets.find(item => item.url.toLowerCase() === ticketUrl?.toLowerCase());
    const pull = pullUrl && githubPullRequest(pullUrl);
    if (!ticket || !pull) return;
    const key = pull.url.toLowerCase();
    const match = linked.get(key) ?? new Map<string, 'run' | 'jiraComment'>();
    if (!match.has(ticket.url) || matchedBy === 'run') {
      match.set(ticket.url, matchedBy);
      byTicket.get(ticket.url)!.set(key, { url: pull.url, matchedBy });
    }
    linked.set(key, match);
    candidates.add(pull.url);
  }
  for (const run of runs) link(run.jiraIssue?.url, run.githubPullRequest, 'run');
  for (const reference of commentLinks) link(reference.ticket, reference.pull, 'jiraComment');

  function add(pull: RelationPull, searchTicket?: JiraRelationTicket) {
    const canonical = githubPullRequest(pull.url);
    if (!canonical) return;
    const key = canonical.url.toLowerCase();
    const commit = pull.commits?.nodes.at(-1)?.commit;
    const details = { url: canonical.url, title: pull.title, headRefName: pull.headRefName, updated: pull.updatedAt,
      createdAt: pull.createdAt, lastCommitAt: commit?.committedDate, checkState: commit?.statusCheckRollup?.state,
      viewerIsAuthor: login && pull.author ? pull.author.login.toLowerCase() === login.toLowerCase() : undefined,
      autoMerge: pull.autoMergeRequest === undefined ? undefined : !!pull.autoMergeRequest,
      status: { state: pull.state, isDraft: pull.isDraft, reviewDecision: pull.reviewDecision ?? '' } };
    pullsByUrl[key] = details;
    for (const ticket of tickets) {
      const matchedBy = linked.get(key)?.get(ticket.url) ?? (ticketKeyMatches(`${pull.title}\n${pull.headRefName}`, ticket) ? 'titleOrBranch'
        : ticketKeyMatches(pull.body, ticket) ? 'description' : undefined);
      if (!matchedBy) continue;
      if (searchTicket && ticket.url !== searchTicket.url && !linked.get(key)?.has(ticket.url)) continue;
      byTicket.get(ticket.url)!.set(key, { ...details, matchedBy });
    }
  }

  // Recent authored PRs include branch names, which GitHub's issue search does not index.
  try {
    const raw = await relationQuery(`query { viewer { login pullRequests(first: 100, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { ${relationPullFields} } } } }`);
    const viewer = z.object({ login: z.string(), pullRequests: z.object({ nodes: z.array(relationPull) }) }).parse(raw.viewer);
    login = viewer.login;
    viewer.pullRequests.nodes.forEach(pull => add(pull));
  } catch { errors.add('Could not check your recent authored pull requests.'); }

  const direct = [...new Map([...candidates].flatMap(url => {
    const pull = githubPullRequest(url);
    return pull ? [[pull.url.toLowerCase(), pull] as const] : [];
  })).values()];
  for (let start = 0; start < direct.length; start += 15) {
    const batch = direct.slice(start, start + 15);
    try {
      const query = batch.map((pull, index) => `p${index}: repository(owner: ${JSON.stringify(pull.owner)}, name: ${JSON.stringify(pull.repo)}) { pullRequest(number: ${pull.number}) { ${relationPullFields} } }`).join('\n');
      const result = await relationQuery(`query { ${query} }`);
      for (const value of Object.values(result)) {
        const parsed = z.object({ pullRequest: relationPull }).safeParse(value);
        if (parsed.success) add(parsed.data.pullRequest);
      }
    } catch { errors.add('Some linked GitHub pull request statuses could not be loaded.'); }
  }

  // Search active and historic PRs involving this account by exact Jira key.
  if (login) for (let start = 0; start < tickets.length; start += 5) {
    const batch = tickets.slice(start, start + 5);
    try {
      const query = batch.map((ticket, index) => `t${index}: search(type: ISSUE, first: 30, query: ${JSON.stringify(`is:pr involves:${login} "${ticket.key}" in:title,body sort:updated-desc`)}) { nodes { ... on PullRequest { ${relationPullFields} } } }`).join('\n');
      const result = await relationQuery(`query { ${query} }`);
      for (const [index, ticket] of batch.entries()) {
        const parsed = z.object({ nodes: z.array(relationPull) }).safeParse(result[`t${index}`]);
        if (!parsed.success) { errors.add('Some Jira ticket PR searches could not be completed.'); continue; }
        parsed.data.nodes.forEach(pull => add(pull, ticket));
      }
    } catch { errors.add('Some Jira ticket PR searches could not be completed.'); }
  }

  const rank = { run: 3, jiraComment: 2, titleOrBranch: 1, description: 0 };
  const pullsByTicket = Object.fromEntries([...byTicket].map(([url, pulls]) => [url,
    [...pulls.values()].sort((left, right) => Number(right.status?.state === 'OPEN') - Number(left.status?.state === 'OPEN') || rank[right.matchedBy ?? 'description'] - rank[left.matchedBy ?? 'description'] || (right.updated ?? '').localeCompare(left.updated ?? ''))]));
  return { pullsByTicket, pullsByUrl, errors: [...errors] };
}
