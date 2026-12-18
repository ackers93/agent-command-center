import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jiraIssueLink, loadAssignedJiraIssues, loadJiraIssue } from './jira.ts';

const settings = { site: 'team.atlassian.net', email: 'jira@example.com', token: 'fixture-token' };
const ticket = { key: 'UI-123', url: 'https://team.atlassian.net/browse/UI-123' };
const text = (value: string) => ({ type: 'text', text: value });
const paragraph = (value: string) => ({ type: 'paragraph', content: [text(value)] });

test('canonicalizes Jira browse and board links', () => {
  assert.deepEqual(jiraIssueLink('https://team.atlassian.net/browse/ui-123?x=y'), ticket);
  assert.deepEqual(jiraIssueLink('https://team.atlassian.net/jira/software/projects/UI/boards/5?selectedIssue=UI-123'), ticket);
  for (const url of ['https://team.atlassian.net.evil.test/browse/UI-123', 'http://team.atlassian.net/browse/UI-123',
    'https://user@team.atlassian.net/browse/UI-123', 'https://localhost/browse/UI-123',
    'https://team.atlassian.net/rest/api/3/issue/UI-123?selectedIssue=UI-123']) {
    assert.equal(jiraIssueLink(url), null);
  }
});

test('imports description and named acceptance criteria as an editable task', async () => {
  const draft = await loadJiraIssue(ticket, settings, async (endpoint, options) => {
    const url = new URL(String(endpoint));
    assert.equal(url.pathname, '/rest/api/3/issue/UI-123');
    assert.equal(url.origin, 'https://team.atlassian.net');
    assert.equal(url.searchParams.get('expand'), 'names');
    assert.equal(options?.redirect, 'error');
    assert.equal(new Headers(options?.headers).get('Authorization'),
      'Basic ' + Buffer.from(settings.email + ':' + settings.token).toString('base64'));
    return Response.json({
      key: 'UI-456', names: { customfield_101: 'Acceptance Criteria', customfield_102: 'Unrelated field' },
      fields: {
        summary: 'Load the project dashboard',
        description: { type: 'doc', content: [paragraph('Open a project.'), {
          type: 'bulletList', content: [{ type: 'listItem', content: [paragraph('Show the issue key.')] }],
        }] },
        customfield_101: { type: 'doc', content: [paragraph('The link opens Jira.')] },
        customfield_102: 'Do not import',
      },
    });
  });
  assert.equal(draft.key, 'UI-456');
  assert.equal(draft.url, 'https://team.atlassian.net/browse/UI-456');
  assert.match(draft.task, /Description\nOpen a project\.\n- Show the issue key\./);
  assert.match(draft.task, /Acceptance criteria\nThe link opens Jira\./);
  assert.doesNotMatch(draft.task, /Do not import/);
  assert.equal(draft.description, 'Open a project.\n- Show the issue key.');
  assert.equal(draft.acceptanceCriteria, 'The link opens Jira.');
});

test('accepts Jira ticket responses with null field names and an omitted description', async () => {
  const draft = await loadJiraIssue(ticket, settings, async () => Response.json({
    key: ticket.key, names: null, fields: { summary: 'Check rendering' },
  }));
  assert.equal(draft.title, 'Check rendering');
  assert.equal(draft.description, undefined);
  assert.equal(draft.acceptanceCriteria, undefined);
});

test('loads all assigned Jira pages, including done tickets, and normalizes their metadata', async () => {
  const cursors: (string | null)[] = [];
  const tickets = await loadAssignedJiraIssues(settings, async endpoint => {
    const url = new URL(String(endpoint));
    assert.equal(url.pathname, '/rest/api/3/search/jql');
    assert.equal(url.searchParams.get('jql'), 'assignee = currentUser() ORDER BY updated DESC, key ASC');
    assert.match(url.searchParams.get('fields') ?? '', /priority,issuetype,project,updated,duedate/);
    const cursor = url.searchParams.get('nextPageToken');
    cursors.push(cursor);
    return Response.json(cursor ? { isLast: true, issues: [{ key: 'UI-124', fields: { summary: 'Done', status: null } }] }
      : { isLast: false, nextPageToken: 'next cursor', issues: [{ key: 'UI-123', fields: {
        summary: 'Completed work', status: { name: 'Shipped', statusCategory: { key: 'done' } }, priority: { name: 'High' },
        issuetype: { name: 'Bug' }, project: { key: 'UI', name: 'Interface' }, updated: '2026-12-10T12:00:00.000+0000', duedate: '2026-12-16',
      } }] });
  });
  assert.deepEqual(cursors, [null, 'next cursor']);
  assert.deepEqual(tickets[0], { ...ticket, title: 'Completed work', status: 'Shipped', statusCategory: 'done',
    priority: 'High', issueType: 'Bug', project: { key: 'UI', name: 'Interface' },
    updated: '2026-12-10T12:00:00.000+0000', dueDate: '2026-12-16' });
  assert.equal(tickets[1].status, undefined);
  await assert.rejects(loadAssignedJiraIssues(settings, async () => Response.json({
    isLast: false, nextPageToken: 'repeated', issues: [],
  })), /next page of assigned tickets/);
});

test('uses the scoped gateway and configured field, and protects site credentials', async () => {
  const cloudId = '35273b54-3f06-40d2-880f-dd28cf8daafa';
  const draft = await loadJiraIssue(ticket, { ...settings, cloudId, acceptanceField: 'customfield_55' }, async endpoint => {
    const url = new URL(String(endpoint));
    assert.equal(url.origin, 'https://api.atlassian.com');
    assert.equal(url.pathname, `/ex/jira/${cloudId}/rest/api/3/issue/UI-123`);
    assert.equal(url.searchParams.get('fields'), 'summary,description,customfield_55');
    return Response.json({ key: ticket.key, fields: { summary: 'Fix it', description: null, customfield_55: 'It works.' } });
  });
  assert.match(draft.task, /Acceptance criteria\nIt works\./);
  await assert.rejects(loadJiraIssue(ticket, { ...settings, site: 'other.atlassian.net' }, async () => {
    assert.fail('credentials must stay on the configured site');
  }), /different Jira site/);
  await assert.rejects(loadJiraIssue(ticket, settings, async () => new Response('fixture', { status: 403 })),
    /rejected the configured credentials/);
});

test('browses and imports tickets using the active Atlassian CLI site', async () => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { delimiter, join } = await import('node:path');
  const { providerEnv } = await import('./providers.ts');
  const { importJiraIssue, listAssignedJiraIssues, listJiraIssues, listJiraCatchUp } = await import('./jira.ts');
  const directory = await mkdtemp(join(tmpdir(), 'village-acli-'));
  const originalPath = providerEnv.PATH;
  try {
    await writeFile(join(directory, 'acli'), `#!/usr/bin/env node
const [product, command, action, ...args] = process.argv.slice(2);
if (product !== 'jira') process.exit(1);
const issue = { key: 'UI-123', fields: { summary: 'Update UI', status: { name: 'Open' },
  description: 'Description from Jira', customfield_55: 'Acceptance from Jira' } };
if (command === 'auth' && action === 'status') console.log('Site: team.atlassian.net');
else if (command === 'workitem' && action === 'search' && args.some(x => x.includes('updated >= -30d'))) {
  console.log(JSON.stringify([issue]));
} else if (command === 'workitem' && action === 'view' && args.includes('summary,status,updated,assignee,comment,labels')) {
  const now = new Date().toISOString();
  console.log(JSON.stringify({ ...issue, fields: { ...issue.fields, status: { name: 'QA Failed' }, updated: now, assignee: { accountId: 'me' }, comment: { comments: [
    { id: '1', body: 'Fix the empty state', created: now, author: { accountId: 'qa', displayName: 'QA' } },
    { id: '2', body: 'My update', created: now, author: { accountId: 'me' } },
    { id: '3', body: 'Old comment', created: '2020-01-01T00:00:00Z' },
  ] } } }));
} else if (command === 'workitem' && action === 'search' && args.includes('--paginate')) {
  if (args.includes('--limit') || args[args.indexOf('--jql') + 1] !== 'assignee = currentUser() ORDER BY updated DESC, key ASC'
      || args[args.indexOf('--fields') + 1] !== 'key,summary,status,priority,issuetype') process.exit(1);
  console.log(JSON.stringify([issue, { key: 'UI-124', fields: { summary: 'Completed', status: { name: 'Done', statusCategory: { key: 'done' } } } }]));
} else if (command === 'workitem' && action === 'search' && args.some(x => x.includes('assignee = currentUser()'))) {
  console.log(JSON.stringify([issue]));
} else if (command === 'workitem' && action === 'view' && args[0] === 'UI-123') {
  console.log(JSON.stringify({ ...issue, names: null }));
} else process.exit(1);
`, { mode: 0o700 });
    await writeFile(join(directory, 'jira.json'), JSON.stringify({ acceptanceField: 'customfield_55' }));
    providerEnv.PATH = [directory, originalPath].join(delimiter);
    assert.deepEqual(await listJiraIssues(directory, 'assigned'), [{
      ...ticket, title: 'Update UI', status: 'Open',
    }]);
    const assigned = await listAssignedJiraIssues(directory);
    assert.deepEqual(assigned.map(({ key, statusCategory }) => [key, statusCategory]), [['UI-123', undefined], ['UI-124', 'done']]);
    const catchUp = await listJiraCatchUp(directory);
    assert.deepEqual(catchUp.map(item => [item.kind, item.body]), [['QA Failed', 'Current Jira status: QA Failed'], ['Jira comment', 'Fix the empty state']]);
    assert.match(catchUp[1].url, /focusedCommentId=1$/);
    const pending = importJiraIssue(directory, ticket);
    assert.equal(importJiraIssue(directory, ticket), pending);
    const draft = await pending;
    assert.match(draft.task, /Description from Jira/);
    assert.match(draft.task, /Acceptance from Jira/);
  } finally {
    providerEnv.PATH = originalPath;
    await rm(directory, { recursive: true, force: true });
  }
});
