import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { githubPullRequest, loadGitHubPullStatus, loadGitHubReview, listGitHubCatchUp } from './github-review.ts';
import { providerEnv } from './providers.ts';

test('recognizes canonical GitHub PR links and rejects other targets', () => {
  assert.deepEqual(githubPullRequest('https://github.com/owner/repo/pull/42/files#diff'), {
    owner: 'owner', repo: 'repo', number: '42', url: 'https://github.com/owner/repo/pull/42',
  });
  for (const url of ['https://github.com.evil.test/owner/repo/pull/42', 'https://github.com/owner/repo/issues/42',
    'https://user@github.com/owner/repo/pull/42', 'http://github.com/owner/repo/pull/42']) {
    assert.equal(githubPullRequest(url), null);
  }
});

test('loads status checks and unresolved review threads across GitHub pages', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'village-github-'));
  const originalPath = providerEnv.PATH;
  const pull = githubPullRequest('https://github.com/owner/repo/pull/42');
  assert.ok(pull);
  const summary = {
    title: 'Update UI', state: 'OPEN', isDraft: false, reviewDecision: 'CHANGES_REQUESTED',
    headRefName: 'change', baseRefName: 'main',
    statusCheckRollup: [
      { name: 'Tests', conclusion: 'FAILURE', detailsUrl: 'https://github.com/owner/repo/actions/runs/1' },
      { context: 'lint', state: 'SUCCESS', targetUrl: 'javascript:alert(1)' },
      { name: 'Build', conclusion: '', status: 'IN_PROGRESS' },
    ],
  };
  const thread = {
    id: 'open', isResolved: false, isOutdated: true, path: 'src/main.tsx', line: null, originalLine: 42,
    comments: { totalCount: 1, nodes: [{
      id: 'comment', body: 'Handle the empty state.', url: pull.url + '#discussion_r1', author: { login: 'reviewer' },
    }] },
  };
  const page = (nodes: object[]) => ({ data: { repository: { pullRequest: { reviewThreads: { nodes } } } } });
  try {
    await writeFile(join(directory, 'gh'), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('notifications?per_page=100')) console.log(JSON.stringify([[{ id: '99', reason: 'comment', updated_at: '2026-12-01T00:00:00Z', repository: { full_name: 'owner/repo' }, subject: { title: 'Update UI', type: 'PullRequest', url: 'https://api.github.com/repos/owner/repo/pulls/42', latest_comment_url: 'https://api.github.com/repos/owner/repo/issues/comments/7' } }]]));
else if (args.includes('repos/owner/repo/issues/comments/7')) console.log(JSON.stringify({ body: 'Fix the empty state', html_url: 'https://github.com/owner/repo/pull/42#issuecomment-7', user: { login: 'qa' } }));
else if (args[0] === 'search') console.log(JSON.stringify(args.includes('--review=changes_requested') ? [{ url: 'https://github.com/owner/repo/pull/42', title: 'Update UI', updatedAt: '2026-12-01T00:00:00Z' }] : []));
else if (args.join(' ') === ${JSON.stringify(`pr view ${pull.url} --json state,isDraft,reviewDecision`)}) {
  console.log(JSON.stringify({ state: 'OPEN', isDraft: true, reviewDecision: 'REVIEW_REQUIRED' }));
} else if (args[0] === 'pr' && args[2] === ${JSON.stringify(pull.url)}) console.log(${JSON.stringify(JSON.stringify(summary))});
else if (args.includes('--paginate') && args.includes('--slurp') && args.includes('number=42')) {
  console.log(${JSON.stringify(JSON.stringify([page([{ ...thread, id: 'resolved', isResolved: true }]), page([thread])]))});
} else process.exitCode = 1;
`, { mode: 0o700 });
    providerEnv.PATH = [directory, originalPath].join(delimiter);
    const items = await listGitHubCatchUp();
    assert.deepEqual(items.map(item => item.kind), ['GitHub comment', 'Changes requested']);
    assert.equal(items[0].body, 'Fix the empty state');
    assert.equal(items[0].contextUrl, pull.url);
    assert.deepEqual(await loadGitHubPullStatus(pull), { state: 'OPEN', isDraft: true, reviewDecision: 'REVIEW_REQUIRED' });
    const review = await loadGitHubReview(pull);
    assert.equal(review.reviewDecision, 'CHANGES_REQUESTED');
    assert.deepEqual(review.checks.map(check => check.category), ['failed', 'passed', 'pending']);
    assert.equal(review.checks[1].url, undefined);
    assert.deepEqual(review.threads.map(item => [item.id, item.line, item.comments[0].body]),
      [['open', 42, 'Handle the empty state.']]);
  } finally {
    providerEnv.PATH = originalPath;
    await rm(directory, { recursive: true, force: true });
  }
});
