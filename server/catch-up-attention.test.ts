import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyCatchUp } from '../src/catch-up-attention.ts';
import type { CatchUpItem, CatchUpPull } from '../src/types.ts';

const ticket: CatchUpItem = { id: 'ticket', source: 'jira', kind: 'Ticket status', title: 'Fix issue', reference: 'QA-42', url: 'https://team.atlassian.net/browse/QA-42', updated: '2026-12-01T10:00:00Z', jiraStatus: 'In Progress' };
const pull: CatchUpPull = { url: 'https://github.com/owner/repo/pull/42', matchedBy: 'titleOrBranch', viewerIsAuthor: true,
  createdAt: '2026-12-02T10:00:00Z', lastCommitAt: '2026-12-02T11:00:00Z', status: { state: 'OPEN', isDraft: false, reviewDecision: 'REVIEW_REQUIRED' } };
const github = (fields: Partial<CatchUpItem>): CatchUpItem => ({ ...ticket, id: 'github', source: 'github', contextUrl: pull.url, kind: 'GitHub comment', ...fields });
const classify = (items: CatchUpItem[], context = ticket, pulls = [pull]) => classifyCatchUp(items, context, pulls, 'ready').kind;

test('waiting for review does not hide work explicitly returned to the user', () => {
  assert.equal(classify([ticket]), 'waiting');
  assert.equal(classify([ticket], ticket, []), 'action');
  assert.equal(classify([github({ currentAction: 'review' })]), 'action');
  assert.equal(classify([github({ currentAction: 'checks' })]), 'action');
  assert.equal(classify([ticket], ticket, [{ ...pull, status: { ...pull.status!, reviewDecision: 'CHANGES_REQUESTED' } }]), 'action');
  assert.equal(classify([ticket], ticket, [{ ...pull, checkState: 'FAILURE' }]), 'action');
});

test('a newer ready PR can address returned QA work, but fresh feedback needs triage', () => {
  const qaFailed = { ...ticket, kind: 'QA Failed', jiraStatus: 'QA Failed' };
  assert.equal(classify([qaFailed], qaFailed), 'waiting');
  assert.equal(classify([{ ...qaFailed, updated: '2026-12-03T10:00:00Z' }], qaFailed), 'action');
  assert.equal(classify([ticket, { ...ticket, kind: 'Jira comment', updated: '2026-12-03T10:00:00Z' }]), 'triage');
  assert.equal(classify([ticket, { ...ticket, kind: 'Jira comment', updated: '2026-12-01T10:00:00Z' }]), 'waiting');
});

test('Jira workflow states and uncertain or unrelated PRs are classified conservatively', () => {
  assert.equal(classify([ticket], { ...ticket, jiraStatus: 'In Review' }, []), 'waiting');
  assert.equal(classify([ticket], { ...ticket, jiraStatus: 'QA Test' }, []), 'waiting');
  assert.equal(classify([ticket], { ...ticket, jiraStatus: 'Done', jiraStatusCategory: 'done' }, []), 'triage');
  assert.equal(classify([ticket], ticket, [{ ...pull, matchedBy: 'description' }]), 'action');
  assert.equal(classifyCatchUp([ticket], ticket, [], 'incomplete').kind, 'triage');
  assert.equal(classifyCatchUp([github({ kind: 'Open pull request' })], undefined, [pull], 'ready').kind, 'waiting');
  assert.equal(classifyCatchUp([github({ kind: 'Open pull request' })], undefined, [{ ...pull, status: { ...pull.status!, reviewDecision: 'APPROVED' }, autoMerge: false, checkState: 'SUCCESS' }], 'ready').kind, 'action');
});
