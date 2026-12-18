import { useEffect, useState } from 'react';
import { Check, ExternalLink, GitPullRequest, LoaderCircle, RefreshCw, RotateCcw, Send } from 'lucide-react';
import { attentionLabels, classifyCatchUp, type Attention, type CatchUpAttention } from './catch-up-attention.ts';
import type { CatchUpItem, CatchUpPull, CatchUpRelations, CatchUpTicketPullLink } from './types.ts';

const sources = ['jira', 'github'] as const;
type Source = typeof sources[number];
const sourceName = { jira: 'Jira', github: 'GitHub' };
export const catchUpStorageKey = 'agent-village-catch-up-done';

export function restoreDone(): Record<string, string> {
  try { return JSON.parse(localStorage.getItem(catchUpStorageKey) ?? '{}') ?? {}; }
  catch { return {}; }
}

export function pullStatusLabel(pull: CatchUpPull) {
  const status = pull.status;
  if (!status) return 'Status unavailable';
  if (status.state === 'MERGED') return 'Merged';
  if (status.state === 'CLOSED') return 'Closed';
  if (status.isDraft) return 'Draft';
  if (status.reviewDecision === 'CHANGES_REQUESTED') return 'Changes requested';
  if (status.reviewDecision === 'APPROVED') return 'Approved';
  return 'Awaiting code review';
}

export function catchUpPullUrl(item?: CatchUpItem) {
  if (item?.source === 'github' && /\/pull\/\d+$/.test(item.contextUrl ?? '')) return item.contextUrl;
  const pulls = item?.relatedPulls ?? [];
  const open = pulls.filter(pull => pull.status?.state === 'OPEN');
  return open.length === 1 ? open[0].url : pulls.length === 1 ? pulls[0].url : undefined;
}

export function catchUpTask(item: CatchUpItem) {
  const feedback = item.body ? '\n\nFeedback from the source (quoted for context):\n' + item.body.split(/\r?\n/).map(line => `> ${line}`).join('\n') : '';
  const jira = item.jiraTicketUrl && item.jiraTicketUrl !== item.contextUrl ? `\nRelated Jira ticket: ${item.jiraTicketUrl}${item.jiraStatus ? ' (' + item.jiraStatus + ')' : ''}` : '';
  const related = item.relatedPulls?.length ? '\n\nRelated pull requests\n' + item.relatedPulls.map(pull => `- ${pull.url} (${pullStatusLabel(pull)})${pull.headRefName ? ' · branch ' + pull.headRefName : ''}`).join('\n') : '';
  return `Investigate and address this ${item.kind.toLowerCase()} on ${item.reference}. Verify the current source and repository state before making changes. Follow up on the underlying issue as appropriate.\n\n${item.title}\nSource: ${item.url}${item.contextUrl && item.contextUrl !== item.url ? '\nContext: ' + item.contextUrl : ''}${item.author ? '\nFrom: ' + item.author : ''}${jira}${related}${feedback}`.slice(0, 15_500);
}

type Props = {
  load: (source: Source, signal: AbortSignal) => Promise<CatchUpItem[]>;
  draft: (item: CatchUpItem) => void;
  loadRelations: (tickets: string[], pulls: string[], commentLinks: CatchUpTicketPullLink[], signal: AbortSignal) => Promise<CatchUpRelations>;
  done: Record<string, string>;
  setDone: React.Dispatch<React.SetStateAction<Record<string, string>>>;
};

export function CatchUp({ load, loadRelations, draft, done, setDone }: Props) {
  const [results, setResults] = useState<Partial<Record<Source, CatchUpItem[]>>>({});
  const [errors, setErrors] = useState<Partial<Record<Source, string>>>({});
  const [loading, setLoading] = useState<Source[]>([...sources]);
  const [revision, setRevision] = useState(0);
  const [source, setSource] = useState<Source | 'all'>('all');
  const [view, setView] = useState<Attention | 'all' | 'done'>('action');
  const showDone = view === 'done';
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState<string>();
  const [expandedPulls, setExpandedPulls] = useState<Set<string>>(new Set());
  const [relations, setRelations] = useState<CatchUpRelations>();
  const [relationLoading, setRelationLoading] = useState(false);
  const [relationError, setRelationError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    setLoading([...sources]);
    setErrors({});
    setRelations(undefined);
    setRelationLoading(false);
    setRelationError('');
    for (const channel of sources) {
      void load(channel, controller.signal).then(items => {
        if (!controller.signal.aborted) setResults(previous => ({ ...previous, [channel]: items }));
      }).catch((error: Error) => {
        if (!controller.signal.aborted) setErrors(previous => ({ ...previous, [channel]: error.message }));
      }).finally(() => {
        if (!controller.signal.aborted) setLoading(previous => previous.filter(value => value !== channel));
      });
    }
    return () => controller.abort();
  }, [load, revision]);

  const all = [...new Map(sources.flatMap(channel => results[channel] ?? []).map(item => [item.id, item])).values()];
  const ticketMap = new Map(all.filter(item => item.source === 'jira' && item.contextUrl).map(item => [item.contextUrl!, item]));
  const commentLinks = [...new Map(all.flatMap(item => item.source === 'jira' && item.contextUrl
    ? [...(item.body ?? '').matchAll(/https:\/\/github\.com\/[a-z\d-]+\/[a-z\d_.-]+\/pull\/[1-9]\d{0,9}(?!\d)/gi)].map(match => [item.contextUrl + match[0], { ticket: item.contextUrl!, pull: match[0] }] as const)
    : [])).values()];
  const lookup = JSON.stringify({ tickets: [...ticketMap.keys()].sort(), pulls: [...new Set(all.filter(item => item.source === 'github' && /\/pull\/\d+$/.test(item.contextUrl ?? '')).map(item => item.contextUrl!))].sort(), commentLinks });
  useEffect(() => {
    if (loading.length) return;
    const { tickets, pulls, commentLinks } = JSON.parse(lookup) as { tickets: string[]; pulls: string[]; commentLinks: CatchUpTicketPullLink[] };
    if (!tickets.length && !pulls.length) return;
    const controller = new AbortController();
    setRelationLoading(true);
    setRelationError('');
    void loadRelations(tickets, pulls, commentLinks, controller.signal).then(value => {
      if (!controller.signal.aborted) setRelations(value);
    }).catch((error: Error) => {
      if (!controller.signal.aborted) setRelationError(error.message);
    }).finally(() => {
      if (!controller.signal.aborted) setRelationLoading(false);
    });
    return () => controller.abort();
  }, [loadRelations, lookup, loading.length, revision]);

  const pullTickets = new Map<string, { ticket: string; rank: number }>();
  const matchRank = { run: 3, jiraComment: 2, titleOrBranch: 1, description: 0 };
  for (const [ticket, pulls] of Object.entries(relations?.pullsByTicket ?? {})) {
    for (const pull of pulls) {
      const key = pull.url.toLowerCase();
      const rank = matchRank[pull.matchedBy ?? 'description'];
      if ((pullTickets.get(key)?.rank ?? -1) < rank) pullTickets.set(key, { ticket, rank });
    }
  }
  function ticketFor(item: CatchUpItem) {
    if (item.source === 'jira') return item.contextUrl;
    return item.contextUrl ? pullTickets.get(item.contextUrl.toLowerCase())?.ticket : undefined;
  }
  const isDone = (item: CatchUpItem) => done[item.id] === item.updated;
  const lookupState = loading.length || relationLoading || (!relations && !relationError && (ticketMap.size || all.some(item => /\/pull\/\d+$/.test(item.contextUrl ?? ''))))
    ? 'loading' : relationError || relations?.errors.length ? 'incomplete' : 'ready';
  type Group = { key: string; ticket?: CatchUpItem; items: CatchUpItem[]; pulls: CatchUpPull[]; attention: CatchUpAttention };
  function groupItems(items: CatchUpItem[]): Group[] {
    const groups = new Map<string, Omit<Group, 'attention'>>();
    for (const item of [...items].sort((left, right) => Date.parse(right.updated) - Date.parse(left.updated))) {
      const ticketUrl = ticketFor(item);
      const pullUrl = /\/pull\/\d+$/.test(item.contextUrl ?? '') ? item.contextUrl : undefined;
      const key = ticketUrl ?? pullUrl ?? item.id;
      const directPull = pullUrl ? relations?.pullsByUrl?.[pullUrl.toLowerCase()] : undefined;
      const group = groups.get(key) ?? { key, ticket: ticketUrl ? ticketMap.get(ticketUrl) : undefined, items: [],
        pulls: ticketUrl ? relations?.pullsByTicket[ticketUrl] ?? [] : directPull ? [directPull] : [] };
      group.items.push(item);
      groups.set(key, group);
    }
    return [...groups.values()].map(group => ({ ...group, attention: classifyCatchUp(group.items, group.ticket, group.pulls, lookupState) }));
  }
  const pendingGroups = groupItems(all.filter(item => !isDone(item)));
  const doneGroups = groupItems(all.filter(isDone));
  const counts = { action: 0, waiting: 0, triage: 0 };
  for (const group of pendingGroups) counts[group.attention.kind]++;
  const searchText = search.trim().toLowerCase();
  const groups = (showDone ? doneGroups : pendingGroups).filter(group => showDone || view === 'all' || group.attention.kind === view)
    .filter(group => source === 'all' || group.items.some(item => item.source === source))
    .filter(group => !searchText || [group.ticket?.reference, group.ticket?.title, group.attention.reason,
      ...group.items.flatMap(item => [item.title, item.kind, item.reference, item.author, item.body]),
      ...group.pulls.flatMap(pull => [pull.title, pull.url, pullStatusLabel(pull)])].join(' ').toLowerCase().includes(searchText));

  function draftItem(item: CatchUpItem) {
    const ticketUrl = ticketFor(item);
    draft({ ...item, jiraTicketUrl: ticketUrl, jiraStatus: ticketUrl ? ticketMap.get(ticketUrl)?.jiraStatus : item.jiraStatus,
      relatedPulls: ticketUrl ? relations?.pullsByTicket[ticketUrl] : undefined });
  }

  function toggle(item: CatchUpItem) {
    setDone(previous => {
      const next = { ...previous };
      if (isDone(item)) delete next[item.id];
      else next[item.id] = item.updated;
      return next;
    });
  }

  function renderFeedback(item: CatchUpItem, grouped: boolean, attention: Attention) {
    return <li key={item.id}>
        <div className="catch-up-item-meta"><span className="catch-up-source" data-source={item.source}>{sourceName[item.source]}</span><span>{item.kind}</span><span className="muted">{item.reference}</span><time dateTime={item.updated}>{new Date(item.updated).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time></div>
        <div className="catch-up-item-main"><div><a className="catch-up-title" href={item.url} target="_blank" rel="noreferrer">{grouped && item.source === 'jira' ? item.kind : item.title} <ExternalLink size={14} /></a>
          {item.author && <p className="muted catch-up-author">{item.author}</p>}
          {item.body && <p className={expanded === item.id ? 'catch-up-body' : 'catch-up-body preview'}>{item.body}</p>}
          {item.body && item.body.length > 180 && <button className="text-button" onClick={() => setExpanded(value => value === item.id ? undefined : item.id)}>{expanded === item.id ? 'Show less' : 'Read more'}</button>}
        </div><div className="catch-up-actions">
          {!showDone && <button className={attention === 'action' ? 'primary' : 'secondary'} onClick={() => draftItem(item)}><Send size={15} /> Send to agent</button>}
          <button className="secondary" onClick={() => toggle(item)}>{showDone ? <RotateCcw size={15} /> : <Check size={15} />}{showDone ? 'Restore' : 'Mark done'}</button>
        </div></div>
      </li>;
  }

  return <>
    <div className="page-heading jira-heading"><div><h1>Catch up</h1><p>See what needs your input and what is waiting on others.</p></div>
      <button className="secondary" onClick={() => setRevision(value => value + 1)} disabled={!!loading.length || relationLoading}><RefreshCw size={16} className={loading.length || relationLoading ? 'spin' : undefined} /> Refresh</button>
    </div>
    <div className="catch-up-summary" aria-label="Work by next action">
      {(['action', 'waiting', 'triage'] as const).map(kind => <button className="panel catch-up-stat" data-attention={kind} key={kind}
        aria-pressed={view === kind} onClick={() => setView(kind)}><span>{attentionLabels[kind]}</span><strong>{counts[kind]}</strong></button>)}
    </div>
    {sources.map(channel => errors[channel] && <p key={channel} className="error" role="alert">{sourceName[channel]} · {errors[channel]}{results[channel] && ' Showing the previous results.'}</p>)}
    <section className="panel catch-up-panel" aria-label="Catch-up items">
      <div className="catch-up-filters"><div className="catch-up-tabs" aria-label="Queue status">
        <button className="secondary" aria-pressed={view === 'all'} onClick={() => setView('all')}>All open ({pendingGroups.length})</button>
        <button className="secondary" aria-pressed={showDone} onClick={() => setView('done')}>Done ({doneGroups.length})</button>
      </div><select aria-label="Filter source" value={source} onChange={event => setSource(event.target.value as Source | 'all')}><option value="all">All sources</option>{sources.map(channel => <option key={channel} value={channel}>{sourceName[channel]}</option>)}</select>
      <input type="search" aria-label="Search catch-up items" placeholder="Search feedback…" value={search} onChange={event => setSearch(event.target.value)} /></div>
      {!!loading.length && <p className="loading" role="status"><LoaderCircle size={17} className="spin" /> Loading {loading.map(channel => sourceName[channel]).join(' and ')}…</p>}
      {!groups.length && !loading.length && !relationLoading && <p className="catch-up-empty">{showDone ? 'No completed work matches these filters.' : view === 'action' ? 'No work currently identified as needing your action.' : 'No work matches these filters.'}</p>}
      {relationLoading && <p className="loading" role="status"><LoaderCircle size={17} className="spin" /> Finding related pull requests…</p>}
      {(relationError || relations?.errors.length) ? <p className="error" role="alert">Related PRs · {relationError || relations?.errors.join(' ')}</p> : null}
      <ul className="catch-up-list">{groups.map(group => {
        const { key, ticket, pulls, attention } = group;
        const badge = <div className="catch-up-next" data-attention={showDone ? 'done' : attention.kind}>
          <strong>{showDone ? 'Done' : attentionLabels[attention.kind]}</strong>{!showDone && <span>{attention.reason}</span>}</div>;
        if (!ticket) return <li key={key} className="catch-up-ticket-group">{badge}
          <ul className="catch-up-feedback">{group.items.filter(item => source === 'all' || item.source === source).map(item => renderFeedback(item, false, attention.kind))}</ul></li>;
        const current = pulls.filter(pull => !pull.status || pull.status.state === 'OPEN');
        const historic = pulls.filter(pull => pull.status && pull.status.state !== 'OPEN');
        const shownPulls = expandedPulls.has(key) ? pulls : [...current, ...historic.slice(0, 2)];
        return <li key={key} className="catch-up-ticket-group">
          <header className="catch-up-ticket-heading">
            <a href={key} target="_blank" rel="noreferrer"><strong>{ticket.reference}</strong> {ticket.title} <ExternalLink size={14} /></a>
            {ticket.jiraStatus && <span className="jira-status">{ticket.jiraStatus}</span>}
          </header>
          {badge}
          <section className="catch-up-related" aria-label={`Related pull requests for ${ticket.reference}`}>
            <h3><GitPullRequest size={16} /> Related pull requests {pulls.length > 0 && `(${pulls.length})`}</h3>
            {pulls.length > 0 ? <ul>{shownPulls.map(pull => <li key={pull.url}>
              <div><a href={pull.url} target="_blank" rel="noreferrer">{pull.url.replace('https://github.com/', '').replace('/pull/', ' #')} <ExternalLink size={13} /></a>
                {pull.title && <span>{pull.title}</span>}{pull.headRefName && <small className="muted">{pull.headRefName}</small>}
                {pull.matchedBy === 'description' && <small className="muted">Ticket referenced in PR description</small>}
                {pull.matchedBy === 'jiraComment' && <small className="muted">Linked in Jira feedback</small>}</div>
              <span className="catch-up-pr-status" data-status={pullStatusLabel(pull)}>{pullStatusLabel(pull)}</span>
            </li>)}</ul> : <p className="muted">{loading.length || relationLoading || !relations && !relationError ? 'Looking for PRs…' : relationError || relations?.errors.length ? 'PR lookup incomplete.' : 'No related pull requests found.'}</p>}
            {historic.length > 2 && <button className="text-button" type="button" aria-expanded={expandedPulls.has(key)} onClick={() => setExpandedPulls(previous => {
              const next = new Set(previous);
              if (next.has(key)) next.delete(key); else next.add(key);
              return next;
            })}>{expandedPulls.has(key) ? 'Show fewer past PRs' : `Show ${historic.length - 2} more past PRs`}</button>}
          </section>
          <ul className="catch-up-feedback">{group.items.filter(item => source === 'all' || item.source === source).map(item => renderFeedback(item, true, attention.kind))}</ul>
        </li>;
      })}</ul>
    </section>
    <p className="muted catch-up-note">Assigned Jira tickets, recent feedback and GitHub notifications are grouped by work. Check feedback includes uncertain cases where the next action cannot be determined. Related PRs are matched using linked runs, Jira feedback links and Jira keys in PR titles, descriptions and branches. Done items reappear when the source is updated.</p>
  </>;
}
