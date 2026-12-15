import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jiraIssueLink, loadJiraIssue } from './jira.ts';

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
  const { importJiraIssue, listJiraIssues } = await import('./jira.ts');
  const directory = await mkdtemp(join(tmpdir(), 'village-acli-'));
  const originalPath = providerEnv.PATH;
  try {
    await writeFile(join(directory, 'acli'), `#!/usr/bin/env node
const [product, command, action, ...args] = process.argv.slice(2);
if (product !== 'jira') process.exit(1);
const issue = { key: 'UI-123', fields: { summary: 'Update UI', status: { name: 'Open' },
  description: 'Description from Jira', customfield_55: 'Acceptance from Jira' } };
if (command === 'auth' && action === 'status') console.log('Site: team.atlassian.net');
else if (command === 'workitem' && action === 'search' && args.some(x => x.includes('assignee = currentUser()'))) {
  console.log(JSON.stringify([issue]));
} else if (command === 'workitem' && action === 'view' && args[0] === 'UI-123') {
  console.log(JSON.stringify(issue));
} else process.exit(1);
`, { mode: 0o700 });
    await writeFile(join(directory, 'jira.json'), JSON.stringify({ acceptanceField: 'customfield_55' }));
    providerEnv.PATH = [directory, originalPath].join(delimiter);
    assert.deepEqual(await listJiraIssues(directory, 'assigned'), [{
      ...ticket, title: 'Update UI', status: 'Open',
    }]);
    const draft = await importJiraIssue(directory, ticket);
    assert.match(draft.task, /Description from Jira/);
    assert.match(draft.task, /Acceptance from Jira/);
  } finally {
    providerEnv.PATH = originalPath;
    await rm(directory, { recursive: true, force: true });
  }
});
