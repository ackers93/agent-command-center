import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ArrowDownRight, ChevronDown, ExternalLink, GitPullRequest, LoaderCircle, RefreshCw } from 'lucide-react';
import { names } from './types.ts';
import type { GitHubPullStatus, JiraAssignedTicket, JiraIssueDraft, Run } from './types.ts';

type Api = <T>(path: string, body?: unknown, method?: string, signal?: AbortSignal) => Promise<T>;
const pageSize = 50;
const dates = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const pullStates = { OPEN: 'Open', MERGED: 'Merged', CLOSED: 'Closed' };
const reviewDecisions: Record<string, string> = { APPROVED: 'Approved', CHANGES_REQUESTED: 'Changes requested', REVIEW_REQUIRED: 'Review required' };
type PullStatuses = Partial<Record<string, GitHubPullStatus | null>>;

function formatDate(value: string) {
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00` : value);
  return Number.isNaN(date.getTime()) ? value : dates.format(date);
}

function TicketRuns({ ticket, runs, pullStatuses, openRun, runStatus }: {
  ticket: string; runs: Run[]; pullStatuses: PullStatuses; openRun: (run: Run) => void; runStatus: (run: Run) => ReactNode;
}) {
  return <div className="jira-ticket-runs">
    <ul aria-label={`Runs for ${ticket}`}>{runs.map(run => {
      const pull = run.githubPullRequest;
      const status = pull ? pullStatuses[pull.toLowerCase()] : undefined;
      const decision = status?.state === 'OPEN' && !status.isDraft ? reviewDecisions[status.reviewDecision] : undefined;
      return <li key={run.id} className="jira-ticket-run">
        <button className="jira-run-link" type="button" onClick={() => openRun(run)}>
          <span>{names[run.agent]}</span> {run.title}
        </button>
        <span className="jira-run-status">{runStatus(run)}{run.archivedAt && <span className="muted">Archived</span>}</span>
        {pull && <div className="jira-run-pull">
          <a href={pull} target="_blank" rel="noreferrer"><GitPullRequest size={15} /> PR #{pull.split('/').at(-1)}</a>
          <span className="jira-status" data-category={status?.state === 'MERGED' ? 'done' : undefined}>
            {status ? status.state === 'OPEN' && status.isDraft ? 'Draft' : pullStates[status.state]
              : status === null ? 'Status unavailable' : 'Checking status…'}
          </span>
          {decision && <span className="muted">{decision}</span>}
        </div>}
      </li>;
    })}</ul>
  </div>;
}

function TicketDetails({ api, ticket, cache, startRun }: {
  api: Api; ticket: JiraAssignedTicket; cache: Map<string, JiraIssueDraft>; startRun?: (ticket: JiraIssueDraft) => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const [details, setDetails] = useState(() => cache.get(ticket.url));
  const [error, setError] = useState('');
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (cache.has(ticket.url)) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => setSlow(true), 8_000);
    api<JiraIssueDraft>('/jira/issue', { url: ticket.url }, undefined, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      cache.set(ticket.url, value);
      setDetails(value);
    }, (failure: Error) => {
      if (!controller.signal.aborted) setError(failure.message);
    }).finally(() => window.clearTimeout(timer));
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [api, cache, ticket.url, attempt]);

  if (error) return <div className="error" role="alert">{error} <button className="secondary" type="button" onClick={() => {
    setError(''); setSlow(false); setAttempt(value => value + 1);
  }}>Retry</button></div>;
  if (!details) return <p className="loading" role="status"><LoaderCircle className="spin" size={16} />
    {slow ? 'Still waiting for Jira to return the ticket details…' : 'Loading ticket details…'}</p>;
  return <div className="jira-ticket-details">
    {((details.project && !ticket.project) || (details.updated && !ticket.updated) || (details.dueDate && !ticket.dueDate)) &&
      <dl className="jira-ticket-meta">
        {details.project && !ticket.project && <div><dt>Project</dt><dd>{details.project.name}</dd></div>}
        {details.updated && !ticket.updated && <div><dt>Updated</dt><dd><time dateTime={details.updated}>{formatDate(details.updated)}</time></dd></div>}
        {details.dueDate && !ticket.dueDate && <div><dt>Due</dt><dd><time dateTime={details.dueDate}>{formatDate(details.dueDate)}</time></dd></div>}
      </dl>}
    {details.description && <section><h3>Description</h3><p>{details.description}</p></section>}
    {details.acceptanceCriteria && <section><h3>Acceptance criteria</h3><p>{details.acceptanceCriteria}</p></section>}
    {!details.description && !details.acceptanceCriteria && <p>No description or acceptance criteria in Jira.</p>}
    <button className="primary jira-start-run" type="button" disabled={!startRun} onClick={() => startRun?.(details)}>
      <ArrowDownRight size={17} /> Start a run
    </button>
  </div>;
}

export function JiraAssigned({ api, runs, startRun, openRun, runStatus }: {
  api: Api; runs?: Run[]; startRun?: (ticket: JiraIssueDraft) => void; openRun: (run: Run) => void; runStatus: (run: Run) => ReactNode;
}) {
  const [tickets, setTickets] = useState<JiraAssignedTicket[]>();
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const [project, setProject] = useState('');
  const [expanded, setExpanded] = useState<string>();
  const [limit, setLimit] = useState(pageSize);
  const [pullStatuses, setPullStatuses] = useState<PullStatuses>({});
  const detailsCache = useRef(new Map<string, JiraIssueDraft>());
  useEffect(() => {
    const controller = new AbortController();
    api<JiraAssignedTicket[]>('/jira/issues?scope=all-assigned', undefined, undefined, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setTickets(value);
      setStatus(current => value.some(ticket => ticket.status === current) ? current : '');
      setProject(current => value.some(ticket => (ticket.project?.key ?? ticket.key.split('-')[0]) === current) ? current : '');
      setLoading(false);
    }, (failure: Error) => {
      if (controller.signal.aborted) return;
      setError(failure.message);
      setLoading(false);
    });
    return () => controller.abort();
  }, [api, attempt]);

  const statuses = new Set<string>();
  const projects = new Map<string, string>();
  const counts = { new: 0, indeterminate: 0, done: 0 };
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const filtered = (tickets ?? []).filter(ticket => {
    const key = ticket.project?.key ?? ticket.key.split('-')[0];
    projects.set(key, ticket.project?.name ?? projects.get(key) ?? key);
    if (ticket.status) statuses.add(ticket.status);
    if (ticket.statusCategory) counts[ticket.statusCategory]++;
    const text = [ticket.key, ticket.title, ticket.status, ticket.issueType, ticket.priority, ticket.project?.name].join(' ').toLowerCase();
    return (!status || ticket.status === status) && (!project || key === project) && terms.every(term => text.includes(term));
  });
  const visible = filtered.slice(0, limit);
  const runsByTicket = new Map<string, Run[]>();
  for (const run of runs ?? []) {
    if (!run.jiraIssue) continue;
    const key = run.jiraIssue.url.toLowerCase();
    const linked = runsByTicket.get(key);
    if (linked) linked.push(run);
    else runsByTicket.set(key, [run]);
  }
  const pulls = new Map<string, string>();
  for (const ticket of visible) {
    const linked = runsByTicket.get(ticket.url.toLowerCase());
    linked?.sort((left, right) => right.updated - left.updated);
    for (const run of linked ?? []) {
      const pull = run.githubPullRequest?.toLowerCase();
      if (pull && !pulls.has(pull)) pulls.set(pull, run.id);
    }
  }
  const visiblePulls = JSON.stringify([...pulls].sort(([left], [right]) => left.localeCompare(right)));

  useEffect(() => {
    const requests = JSON.parse(visiblePulls) as [string, string][];
    if (!requests.length) return;
    const controller = new AbortController();
    async function loadStatuses() {
      for (let start = 0; start < requests.length && !controller.signal.aborted; start += 4) {
        await Promise.all(requests.slice(start, start + 4).map(async ([url, id]) => {
          const result = await api<GitHubPullStatus & { url: string }>(`/runs/${id}/github-status`, undefined, undefined, controller.signal).catch(() => null);
          if (!controller.signal.aborted && (!result || result.url.toLowerCase() === url)) {
            setPullStatuses(previous => ({ ...previous, [url]: result }));
          }
        }));
      }
    }
    void loadStatuses();
    return () => controller.abort();
  }, [api, visiblePulls, attempt]);

  function refresh() {
    detailsCache.current = new Map();
    setLoading(true);
    setError('');
    setAttempt(value => value + 1);
  }

  return <>
    <div className="page-heading jira-heading">
      <div><h1>Assigned to me</h1><p>Jira tickets across your connected site, including completed work.</p></div>
      <button className="secondary" type="button" onClick={refresh} disabled={loading}>
        <RefreshCw size={16} className={loading ? 'spin' : undefined} /> Refresh
      </button>
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    {loading && !tickets && <p className="loading" role="status"><LoaderCircle className="spin" size={18} /> Loading assigned Jira tickets…</p>}
    {tickets && <>
      <dl className="jira-stats" aria-label="Jira status totals">
        <div className="panel"><dt>Total assigned</dt><dd>{tickets.length}</dd></div>
        <div className="panel"><dt>To do</dt><dd>{counts.new}</dd></div>
        <div className="panel"><dt>In progress</dt><dd>{counts.indeterminate}</dd></div>
        <div className="panel"><dt>Done</dt><dd>{counts.done}</dd></div>
      </dl>
      <section className="panel jira-tickets" aria-label="Assigned Jira tickets" aria-busy={loading}>
        <div className="jira-filters">
          <label>Search<input type="search" value={query} onChange={event => { setQuery(event.target.value); setLimit(pageSize); }} /></label>
          <label>Status<select value={status} onChange={event => { setStatus(event.target.value); setLimit(pageSize); }}>
            <option value="">All statuses</option>{[...statuses].sort().map(value => <option key={value}>{value}</option>)}
          </select></label>
          <label>Project<select value={project} onChange={event => { setProject(event.target.value); setLimit(pageSize); }}>
            <option value="">All projects</option>{[...projects].sort((left, right) => left[1].localeCompare(right[1])).map(([key, name]) =>
              <option key={key} value={key}>{name === key ? key : `${name} (${key})`}</option>)}
          </select></label>
        </div>
        <p className="jira-result-count" role="status">{filtered.length === tickets.length ? `${tickets.length} assigned` : `${filtered.length} of ${tickets.length} matched`}</p>
        {!filtered.length && <p className="jira-empty">{tickets.length ? 'No tickets match these filters.' : 'No Jira tickets are assigned to your account.'}</p>}
        <ul className="jira-list">{visible.map(ticket => {
          const linked = runsByTicket.get(ticket.url.toLowerCase());
          return <li key={ticket.key}>
            <div className="jira-ticket">
              <button type="button" className="jira-ticket-toggle" aria-expanded={expanded === ticket.key}
                onClick={() => setExpanded(current => current === ticket.key ? undefined : ticket.key)}>
                <ChevronDown size={16} aria-hidden="true" />
                <span><strong>{ticket.key}</strong> {ticket.title}</span>
              </button>
              <a href={ticket.url} target="_blank" rel="noreferrer" aria-label={`Open ${ticket.key} in Jira`} title="Open in Jira"><ExternalLink size={16} /></a>
              <dl className="jira-ticket-meta">
                <div><dt>Status</dt><dd className="jira-status" data-category={ticket.statusCategory}>{ticket.status ?? 'Unknown'}</dd></div>
                {ticket.priority && <div><dt>Priority</dt><dd>{ticket.priority}</dd></div>}
                {ticket.issueType && <div><dt>Type</dt><dd>{ticket.issueType}</dd></div>}
                <div><dt>Project</dt><dd>{ticket.project?.name ?? ticket.key.split('-')[0]}</dd></div>
                {ticket.updated && <div><dt>Updated</dt><dd><time dateTime={ticket.updated}>{formatDate(ticket.updated)}</time></dd></div>}
                {ticket.dueDate && <div><dt>Due</dt><dd><time dateTime={ticket.dueDate}>{formatDate(ticket.dueDate)}</time></dd></div>}
              </dl>
            </div>
            {linked && <TicketRuns ticket={ticket.key} runs={linked} pullStatuses={pullStatuses} openRun={openRun} runStatus={runStatus} />}
            {expanded === ticket.key && <TicketDetails key={`${ticket.url}:${attempt}`} api={api} ticket={ticket}
              cache={detailsCache.current} startRun={startRun} />}
          </li>;
        })}</ul>
        {filtered.length > limit && <button className="secondary jira-more" type="button" onClick={() => setLimit(value => value + pageSize)}>Show more tickets</button>}
      </section>
    </>}
  </>;
}
