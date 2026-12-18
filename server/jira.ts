import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { execute, providerEnv } from './providers.ts';
import type { JiraAssignedTicket, JiraIssueDraft, JiraTicketSummary } from '../src/types.ts';

const siteHost = /^[a-z\d](?:[a-z\d-]*[a-z\d])?\.atlassian\.net$/i;
const issueKey = /^[A-Z][A-Z\d_]{0,49}-[1-9]\d{0,14}$/i;

export function jiraIssueLink(input: string) {
  try {
    const url = new URL(input);
    if (url.protocol !== 'https:' || !siteHost.test(url.hostname) || url.port || url.username || url.password) return null;
    const browse = /^\/browse\/([^/]+)\/?$/.exec(url.pathname);
    const candidate = browse?.[1] ?? (/^\/jira\/(?:software|core|servicedesk)\//.test(url.pathname)
      ? url.searchParams.get('selectedIssue') : null);
    if (!candidate || !issueKey.test(candidate)) return null;
    return { key: candidate.toUpperCase(), url: `${url.origin}/browse/${candidate.toUpperCase()}` };
  } catch {
    return null;
  }
}

export class JiraIntakeError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const settingsSchema = z.object({
  site: z.string().regex(siteHost),
  email: z.email(),
  cloudId: z.uuid().optional(),
  acceptanceField: z.string().regex(/^customfield_\d+$/).optional(),
});
type Settings = z.infer<typeof settingsSchema> & { token: string };

async function localConfig(data: string) {
  let local: unknown;
  try { local = JSON.parse(await readFile(join(data, 'jira.json'), 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new JiraIntakeError(409, 'Check the JSON configuration in the runner data directory’s jira.json.');
    }
  }
  return {
    ...(typeof local === 'object' && local ? local : {}),
    ...(process.env.VILLAGE_JIRA_SITE ? { site: process.env.VILLAGE_JIRA_SITE } : {}),
    ...(process.env.VILLAGE_JIRA_EMAIL ? { email: process.env.VILLAGE_JIRA_EMAIL } : {}),
    ...(process.env.VILLAGE_JIRA_CLOUD_ID ? { cloudId: process.env.VILLAGE_JIRA_CLOUD_ID } : {}),
  };
}

async function jiraSettings(configInput: Awaited<ReturnType<typeof localConfig>>, hostname?: string): Promise<Settings> {
  const config = settingsSchema.safeParse(configInput);
  if (!config.success) throw new JiraIntakeError(409, 'Configure the Jira Cloud site and account email in the runner data directory’s jira.json.');
  if (hostname && config.data.site.toLowerCase() !== hostname) {
    throw new JiraIntakeError(400, 'This ticket belongs to a different Jira site than the configured account.');
  }
  let token = process.env.VILLAGE_JIRA_TOKEN?.trim();
  if (!token && process.platform === 'darwin') {
    try {
      const result = await execute('/usr/bin/security', ['find-generic-password', '-s',
        `Agent Village Jira ${config.data.site.toLowerCase()}`, '-a', config.data.email, '-w'],
        { env: providerEnv, timeout: 10_000, maxBuffer: 16_000 });
      token = result.stdout.trim();
    } catch { /* Report the setup requirement without exposing the Keychain response. */ }
  }
  if (!token) throw new JiraIntakeError(409, 'Add the Jira API token to macOS Keychain or set VILLAGE_JIRA_TOKEN for the runner.');
  return { ...config.data, token };
}

const issueSchema = z.object({
  key: z.string().regex(issueKey),
  fields: z.object({ summary: z.string(), description: z.unknown().optional() }).catchall(z.unknown()),
  names: z.record(z.string(), z.string()).nullish(),
});
const projectField = z.object({ key: z.string(), name: z.string() });
const ticketReadTimeout = 90_000;

type AdfNode = { type?: string; text?: string; attrs?: Record<string, unknown>; content?: unknown[] };

function jiraText(input: unknown, depth = 0): string {
  if (typeof input === 'string') return input;
  if (depth >= 45 || !input || typeof input !== 'object') return '';
  if (Array.isArray(input)) return input.map(node => jiraText(node, depth + 1)).filter(Boolean).join('\n');
  const node = input as AdfNode;
  if (typeof node.text === 'string') return node.text;
  if (node.type === 'hardBreak') return '\n';
  if (node.type === 'mention') return String(node.attrs?.text ?? '@mention');
  if (node.type === 'emoji') return String(node.attrs?.text ?? node.attrs?.shortName ?? '');
  if (node.type === 'inlineCard') return typeof node.attrs?.url === 'string' ? node.attrs.url : '';
  if (node.type === 'status') return typeof node.attrs?.text === 'string' ? node.attrs.text : '';
  const children = Array.isArray(node.content) ? node.content : [];
  const texts = children.map(child => jiraText(child, depth + 1));
  switch (node.type) {
    case 'bulletList': return texts.map(text => '- ' + text.replaceAll('\n', '\n  ')).join('\n');
    case 'orderedList': return texts.map((text, i) => `${i + 1}. ${text.replaceAll('\n', '\n   ')}`).join('\n');
    case 'taskItem': return (node.attrs?.state === 'DONE' ? '- [x] ' : '- [ ] ') + texts.join('');
    case 'tableRow': return texts.join(' | ');
    case 'paragraph':
    case 'heading':
    case 'codeBlock': return texts.join('');
    default: return texts.join('\n');
  }
}

const excerpt = (text: string, max: number) => text.length > max ? text.slice(0, max) + '\n[Excerpt. See Jira for the full text.]' : text;

type Ticket = NonNullable<ReturnType<typeof jiraIssueLink>>;

function jiraEndpoint(settings: Settings, path: string) {
  const base = settings.cloudId ? `https://api.atlassian.com/ex/jira/${settings.cloudId}` : `https://${settings.site}`;
  return new URL(`${base}/rest/api/3/${path}`);
}

async function jiraRequest(endpoint: URL, settings: Settings, request: typeof fetch, timeout = 15_000): Promise<unknown> {
  let response;
  try {
    response = await request(endpoint, {
      headers: { Accept: 'application/json', Authorization: 'Basic ' + Buffer.from(`${settings.email}:${settings.token}`).toString('base64') },
      redirect: 'error', signal: AbortSignal.timeout(timeout),
    });
  } catch {
    throw new JiraIntakeError(502, 'Could not reach Jira. Check the network connection and try again.');
  }
  if (response.status === 401 || response.status === 403) {
    throw new JiraIntakeError(502, 'Jira rejected the configured credentials. Check the API token, account permissions, and Cloud ID.');
  }
  if (response.status === 404) throw new JiraIntakeError(404, 'Jira could not find this ticket or the account lacks access.');
  if (response.status === 429) throw new JiraIntakeError(429, 'Jira is rate limiting requests. Try again shortly.');
  if (!response.ok) throw new JiraIntakeError(502, 'Jira could not complete the request. Try again shortly.');
  return response.json().catch(() => null);
}

function checkSite(site: string, ticket: Ticket) {
  if (new URL(ticket.url).hostname !== site.toLowerCase()) {
    throw new JiraIntakeError(400, 'This ticket belongs to a different Jira site than the connected account.');
  }
}

export async function loadJiraIssue(ticket: Ticket, settings: Settings, request: typeof fetch = fetch): Promise<JiraIssueDraft> {
  checkSite(settings.site, ticket);
  const endpoint = jiraEndpoint(settings, 'issue/' + ticket.key);
  endpoint.searchParams.set('fields', settings.acceptanceField
    ? `summary,description,${settings.acceptanceField}` : '*all,-comment,-attachment,-worklog');
  endpoint.searchParams.set('expand', 'names');
  return issueDraft(await jiraRequest(endpoint, settings, request, ticketReadTimeout), new URL(ticket.url).origin, settings.acceptanceField);
}

function issueDraft(raw: unknown, origin: string, acceptanceField?: string): JiraIssueDraft {
  const issue = issueSchema.safeParse(raw);
  if (!issue.success) throw new JiraIntakeError(502, 'Jira returned an unexpected issue response.');
  const { key, fields, names } = issue.data;
  const canonical = key.toUpperCase();
  const title = fields.summary.trim();
  const criteriaFields = acceptanceField ? [acceptanceField]
    : Object.entries(names ?? {}).filter(([field, name]) => field.startsWith('customfield_') &&
      /^acceptance criteria(?:\s*\(.*\))?$/i.test(name.trim())).map(([field]) => field);
  const criteria = criteriaFields.map(field => jiraText(fields[field]).trim()).filter(Boolean).join('\n\n');
  const description = jiraText(fields.description).trim();
  const url = `${origin}/browse/${canonical}`;
  const task = [
    `${canonical} — ${excerpt(title, 400)}\n${url}`,
    description && `Description\n${excerpt(description, criteria ? 10_000 : 13_000)}`,
    criteria && `Acceptance criteria\n${excerpt(criteria, 4_000)}`,
  ].filter(Boolean).join('\n\n');
  return { key: canonical, url, title, task, description: description ? excerpt(description, 13_000) : undefined,
    acceptanceCriteria: criteria ? excerpt(criteria, 4_000) : undefined,
    project: projectField.safeParse(fields.project).data,
    updated: typeof fields.updated === 'string' ? fields.updated : undefined,
    dueDate: typeof fields.duedate === 'string' ? fields.duedate : undefined };
}

const ticketList = z.array(z.object({
  key: z.string().regex(issueKey),
  fields: z.object({ summary: z.string(), status: z.object({ name: z.string() }).nullish() }),
}));

function ticketSummaries(raw: unknown, site: string): JiraTicketSummary[] {
  const parsed = ticketList.safeParse(raw);
  if (!parsed.success) throw new JiraIntakeError(502, 'Jira returned an unexpected ticket list.');
  return parsed.data.map(({ key, fields }) => ({
    key: key.toUpperCase(), title: fields.summary, status: fields.status?.name,
    url: `https://${site}/browse/${key.toUpperCase()}`,
  }));
}

async function acli(args: string[], extended = false) {
  return execute('acli', ['jira', ...args], {
    env: providerEnv, timeout: extended ? ticketReadTimeout : 15_000, maxBuffer: extended ? 32_000_000 : 4_000_000,
  });
}

async function acliSite() {
  try {
    const { stdout } = await acli(['auth', 'status']);
    const sites = new Set(stdout.match(/(?<![a-z\d.-])[a-z\d][a-z\d-]*\.atlassian\.net(?![a-z\d.-])/gi)?.map(site => site.toLowerCase()));
    return sites.size === 1 ? [...sites][0] : undefined;
  } catch { return undefined; }
}

async function acliJson(args: string[], extended = false): Promise<unknown> {
  try { return JSON.parse((await acli(['workitem', ...args, '--json'], extended)).stdout); }
  catch (error) {
    const failure = error as { stderr?: string; killed?: boolean };
    if (failure.killed) throw new JiraIntakeError(502, 'Atlassian CLI timed out. Try again shortly.');
    if (/not found|does not exist|doesn.t exist/i.test(failure.stderr ?? '')) {
      throw new JiraIntakeError(404, 'Jira could not find this ticket or the account lacks access.');
    }
    throw new JiraIntakeError(502, 'Atlassian CLI could not complete the Jira request. Check acli jira auth status.');
  }
}

async function configuredJira(data: string, ticket?: Ticket) {
  const config = await localConfig(data);
  const site = await acliSite();
  const hostname = ticket ? new URL(ticket.url).hostname : undefined;
  if (site && (!hostname || site === hostname)) {
    const acceptanceField = settingsSchema.shape.acceptanceField.safeParse(
      (config as { acceptanceField?: unknown }).acceptanceField,
    );
    return { site, acceptanceField: acceptanceField.success ? acceptanceField.data : undefined };
  }
  try {
    const settings = await jiraSettings(config, hostname);
    return { site: settings.site.toLowerCase(), settings };
  } catch (error) {
    if (site && ticket) checkSite(site, ticket);
    if (!(error instanceof JiraIntakeError) || error.status !== 409) throw error;
    throw new JiraIntakeError(409, 'Sign in with Atlassian CLI using acli jira auth login --web, or configure a Jira API token for the runner.');
  }
}

const pendingIssueReads = new Map<string, Promise<JiraIssueDraft>>();

export function importJiraIssue(data: string, ticket: Ticket): Promise<JiraIssueDraft> {
  const key = JSON.stringify([data, ticket.url]);
  const pending = pendingIssueReads.get(key);
  if (pending) return pending;
  const read = readJiraIssue(data, ticket).finally(() => pendingIssueReads.delete(key));
  pendingIssueReads.set(key, read);
  return read;
}

async function readJiraIssue(data: string, ticket: Ticket): Promise<JiraIssueDraft> {
  const connection = await configuredJira(data, ticket);
  if (connection.settings) return loadJiraIssue(ticket, connection.settings);
  const fields = connection.acceptanceField
    ? `summary,description,${connection.acceptanceField}` : '*all,-comment,-attachment,-worklog';
  const result = await acliJson(['view', ticket.key, '--fields', fields], true);
  return issueDraft(result, `https://${connection.site}`, connection.acceptanceField);
}

export async function listJiraIssues(data: string, scope: 'assigned' | 'recent'): Promise<JiraTicketSummary[]> {
  const connection = await configuredJira(data);
  const jql = scope === 'assigned' ? 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC'
    : 'updated >= -14d ORDER BY updated DESC';
  if (!connection.settings) {
    const value = await acliJson(['search', '--jql', jql, '--fields', 'key,summary,status', '--limit', '20']);
    return ticketSummaries(value, connection.site);
  }
  const endpoint = jiraEndpoint(connection.settings, 'search/jql');
  endpoint.search = new URLSearchParams({ jql, fields: 'summary,status', maxResults: '20' }).toString();
  const result = z.object({ issues: z.unknown() }).safeParse(await jiraRequest(endpoint, connection.settings, fetch));
  return ticketSummaries(result.success ? result.data.issues : null, connection.site);
}

const assignedJql = 'assignee = currentUser() ORDER BY updated DESC, key ASC';
const assignedFields = 'summary,status,priority,issuetype,project,updated,duedate';
const namedField = z.object({ name: z.string() }).nullish();
const assignedTicketList = z.array(z.object({
  key: z.string().regex(issueKey),
  fields: z.object({
    summary: z.string(),
    status: z.object({ name: z.string(), statusCategory: z.object({ key: z.string() }).nullish() }).nullish(),
    priority: namedField,
    issuetype: namedField,
    project: projectField.nullish(),
    updated: z.string().nullish(),
    duedate: z.string().nullish(),
  }),
}));

function assignedTickets(raw: unknown, site: string): JiraAssignedTicket[] {
  const parsed = assignedTicketList.safeParse(raw);
  if (!parsed.success) throw new JiraIntakeError(502, 'Jira returned an unexpected assigned ticket list.');
  return parsed.data.map(({ key, fields }) => {
    const canonical = key.toUpperCase();
    const category = fields.status?.statusCategory?.key;
    return {
      key: canonical, url: `https://${site.toLowerCase()}/browse/${canonical}`, title: fields.summary,
      status: fields.status?.name,
      statusCategory: category === 'new' || category === 'indeterminate' || category === 'done' ? category : undefined,
      priority: fields.priority?.name, issueType: fields.issuetype?.name, project: fields.project ?? undefined,
      updated: fields.updated ?? undefined, dueDate: fields.duedate ?? undefined,
    };
  });
}

export async function loadAssignedJiraIssues(settings: Settings, request: typeof fetch = fetch): Promise<JiraAssignedTicket[]> {
  const endpoint = jiraEndpoint(settings, 'search/jql');
  endpoint.search = new URLSearchParams({ jql: assignedJql, fields: assignedFields, maxResults: '100' }).toString();
  const pageSchema = z.object({ issues: z.unknown(), nextPageToken: z.string().min(1).optional(), isLast: z.boolean().optional() });
  const seenTokens = new Set<string>();
  const tickets = new Map<string, JiraAssignedTicket>();
  for (;;) {
    const page = pageSchema.safeParse(await jiraRequest(endpoint, settings, request));
    if (!page.success) throw new JiraIntakeError(502, 'Jira returned an unexpected search page.');
    for (const ticket of assignedTickets(page.data.issues, settings.site)) {
      if (!tickets.has(ticket.key)) tickets.set(ticket.key, ticket);
    }
    const { nextPageToken, isLast } = page.data;
    if (isLast || (!nextPageToken && isLast !== false)) return [...tickets.values()];
    if (!nextPageToken || seenTokens.has(nextPageToken)) {
      throw new JiraIntakeError(502, 'Jira did not return the next page of assigned tickets. Try again shortly.');
    }
    seenTokens.add(nextPageToken);
    endpoint.searchParams.set('nextPageToken', nextPageToken);
  }
}

export async function listAssignedJiraIssues(data: string): Promise<JiraAssignedTicket[]> {
  const connection = await configuredJira(data);
  if (connection.settings) return loadAssignedJiraIssues(connection.settings);
  const raw = await acliJson(['search', '--jql', assignedJql, '--fields', 'key,summary,status,priority,issuetype', '--paginate'], true);
  return assignedTickets(raw, connection.site);
}

const catchUpJql = 'assignee = currentUser() AND (updated >= -30d OR statusCategory != Done) ORDER BY updated DESC';
const catchUpFields = 'summary,status,updated,assignee,comment,labels';
const catchUpIssues = z.array(z.object({
  key: z.string().regex(issueKey),
  fields: z.object({ summary: z.string(), status: z.object({ name: z.string(), statusCategory: z.object({ key: z.string() }).nullish() }).nullish(), updated: z.string().nullish(),
    assignee: z.object({ accountId: z.string().optional() }).nullish(), labels: z.array(z.string()).nullish(),
    comment: z.object({ comments: z.array(z.object({ id: z.string(), body: z.unknown(), created: z.string(), updated: z.string().optional(),
      author: z.object({ accountId: z.string().optional(), displayName: z.string().optional() }).nullish() })) }).nullish(),
  }),
}));

function jiraCatchUpItems(raw: unknown, site: string): import('../src/types.ts').CatchUpItem[] {
  const result = catchUpIssues.safeParse(raw);
  if (!result.success) throw new JiraIntakeError(502, 'Jira returned unexpected catch-up data.');
  const items: import('../src/types.ts').CatchUpItem[] = [];
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  for (const { key, fields } of result.data) {
    const url = `https://${site}/browse/${key}`;
    const common = { source: 'jira' as const, title: fields.summary, reference: key, contextUrl: url, jiraStatus: fields.status?.name, jiraStatusCategory: fields.status?.statusCategory?.key };
    const status = fields.status?.name ?? '';
    const qaFailed = fields.labels?.some(label => /^qa[-_ ]?failed$/i.test(label));
    const returned = qaFailed || /\b(?:qa|test(?:ing)?)\s*[-_ ]*fail(?:ed|ure)?\b|\bfailed\s*[-_ ]*(?:qa|test(?:ing)?)\b|\b(?:returned|reopened|rejected)\b/i.test(status);
    if (returned && fields.updated) {
      items.push({ ...common, id: `jira:${site}:${key}:status`, kind: qaFailed ? 'QA failed' : status, url, updated: fields.updated, body: `Current Jira status: ${status}${qaFailed ? " · qa-failed label" : ""}` });
    } else if (fields.updated && fields.status && (fields.status.statusCategory?.key ?? (/^(?:done|closed|resolved|completed)$/i.test(status) ? 'done' : 'unknown')) !== 'done') {
      items.push({ ...common, id: `jira:${site}:${key}:status`, kind: 'Ticket status', url, updated: fields.updated });
    }
    for (const comment of fields.comment?.comments ?? []) {
      const updated = comment.updated ?? comment.created;
      if (Date.parse(updated) < cutoff || (fields.assignee?.accountId && fields.assignee.accountId === comment.author?.accountId)) continue;
      items.push({ ...common, id: `jira:${site}:${key}:comment:${comment.id}`, kind: 'Jira comment', url: `${url}?focusedCommentId=${encodeURIComponent(comment.id)}`,
        updated, author: comment.author?.displayName, body: excerpt(jiraText(comment.body), 8000) });
    }
  }
  return items;
}

export async function listJiraCatchUp(data: string): Promise<import('../src/types.ts').CatchUpItem[]> {
  const connection = await configuredJira(data);
  if (!connection.settings) {
    // ACLI's search command restricts updated and comment fields, but view supports both.
    const raw = await acliJson(['search', '--jql', catchUpJql, '--fields', 'key,summary,status,assignee,labels', '--paginate'], true);
    const tickets = ticketList.safeParse(raw);
    if (!tickets.success) throw new JiraIntakeError(502, 'Jira returned an unexpected catch-up ticket list.');
    const items: import('../src/types.ts').CatchUpItem[] = [];
    for (let start = 0; start < tickets.data.length; start += 6) {
      const details = await Promise.all(tickets.data.slice(start, start + 6).map(ticket =>
        acliJson(['view', ticket.key, '--fields', catchUpFields], true)));
      items.push(...jiraCatchUpItems(details, connection.site));
    }
    return items;
  }
  const endpoint = jiraEndpoint(connection.settings, 'search/jql');
  endpoint.search = new URLSearchParams({ jql: catchUpJql, fields: catchUpFields, maxResults: '100' }).toString();
  const items: import('../src/types.ts').CatchUpItem[] = [];
  const seen = new Set<string>();
  for (;;) {
    const raw = await jiraRequest(endpoint, connection.settings, fetch);
    const page = z.object({ issues: z.unknown(), nextPageToken: z.string().optional(), isLast: z.boolean().optional() }).parse(raw);
    items.push(...jiraCatchUpItems(page.issues, connection.site));
    if (page.isLast || (!page.nextPageToken && page.isLast !== false)) return items;
    if (!page.nextPageToken || seen.has(page.nextPageToken)) throw new JiraIntakeError(502, 'Jira did not return the next catch-up page.');
    seen.add(page.nextPageToken);
    endpoint.searchParams.set('nextPageToken', page.nextPageToken);
  }
}
